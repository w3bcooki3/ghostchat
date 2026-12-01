// End-to-end tests: real Chromium instances talking over real WebRTC through a
// local signaling server (the real Worker code, relay/signal.js). Run: npm run test:e2e
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SIG = 9311, WEB = 8391;
const BASE = `http://127.0.0.1:${WEB}/`;
const procs = [];
function run(cmd, args, env) {
  const p = spawn(cmd, args, { cwd: root, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  procs.push(p);
  return new Promise((res) => { p.stdout.on('data', (d) => { if (/on|serving/.test(String(d))) res(); }); setTimeout(res, 3000); });
}
// Signaling: the real Worker code by default; GC_SIGNAL=peer runs the reference PeerJS server.
const PEER = process.env.GC_SIGNAL === 'peer';
// GC_SIGNAL=external: something is already listening on the signaling port, such as the real
// Worker under `npx wrangler dev --port 9311` in relay/.
if (process.env.GC_SIGNAL !== 'external') await run('node', [PEER ? 'tests/peerserver.cjs' : 'tests/signal-shim.mjs'], { PORT: SIG });
await run('node', ['tests/serve.mjs'], { PORT: WEB, TEST_SIGNAL_PORT: SIG, TEST_SIGNAL_PATH: PEER ? '/gc' : '/s/', TEST_DEAD_MS: 6000 });

const browser = await chromium.launch({ args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] });
const problems = [];
let passed = 0, failed = 0;
const results = [];

async function page(name, viewport = { width: 1024, height: 800 }) {
  const ctx = await browser.newContext({ viewport, acceptDownloads: true });
  await ctx.route(/google\.com/, (r) => r.fulfill({ body: '<title>elsewhere</title>', contentType: 'text/html' }));
  const p = await ctx.newPage();
  p.on('pageerror', (e) => problems.push(`${name}: page error: ${e.message}`));
  p.on('console', (m) => {
    const t = m.text();
    if (m.type() === 'error' && !/Failed to load resource/.test(t)) problems.push(`${name}: console error: ${t}`);
    if (/Content.Security.Policy/i.test(t)) problems.push(`${name}: CSP violation: ${t}`);
  });
  await p.goto(BASE);
  return p;
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
async function test(name, fn) {
  const t0 = Date.now();
  try { await fn(); passed++; results.push(`  ✓ ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)`); }
  catch (e) { failed++; results.push(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`); }
  console.log(results[results.length - 1]);
}

/** Sets the display name through the "Your ghost" sheet, from whichever screen is showing. */
async function setName(p, name) {
  await p.locator('.screen.is-on .me-chip').click();
  await p.fill('#nameInput', name);
  await p.click('#meDone');
  await p.waitForSelector('#meSheet', { state: 'hidden' });
}
async function host(p, name = 'Alice') {
  await setName(p, name);
  await p.click('#createBtn');
  await p.waitForFunction(() => document.querySelector('#steps [data-step="signal"]').classList.contains('is-done'), null, { timeout: 15000 });
  return (await p.textContent('#codeGroups')).trim();
}
async function join(p, code, name = 'Bob') {
  await setName(p, name);
  await p.click('#openJoinBtn');
  await p.fill('#code1', code);           // a whole code typed or pasted into the first box spreads across all four
  await p.click('#joinBtn');
}
async function pair(nameA = 'Alice', nameB = 'Bob', vpB) {
  const A = await page(nameA), B = await page(nameB, vpB);
  const code = await host(A, nameA);
  await join(B, code, nameB);
  await A.waitForSelector('#chat.is-on', { timeout: 20000 });
  await B.waitForSelector('#chat.is-on', { timeout: 20000 });
  return { A, B, code };
}
const current = (p) => p.evaluate(() => window.__ghost.session.inviteCode);
async function say(p, text) { await p.fill('#input', text); await p.press('#input', 'Enter'); }
const lastThem = (p) => p.locator('.msg.them .bubble span:not(.quote)').last();
const sha = (buf) => createHash('sha256').update(buf).digest('hex');
// The app's CSP forbids fetch() of blob: URLs, so read the received Blob via the test hook.
async function blobHash(p, name) {
  return p.evaluate(async (n) => {
    const buf = await window.__ghost.files[n].arrayBuffer();
    const h = await crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }, name);
}

// ───────────────────────────── scenarios ─────────────────────────────
let S;
await test('before anyone joins, a wrong secret for the right room is refused', async () => {
  const H = await page('Waiting host'), X = await page('Guesser');
  const code = await host(H, 'Waiting host');
  await join(X, code.slice(0, 6) + 'AAAAA-AAAAA-AAAAA', 'Guesser');
  await X.waitForSelector('#connectError:not([hidden])', { timeout: 20000 });
  assert(/didn.t accept this code/.test(await X.textContent('#connectErrorText')), await X.textContent('#connectErrorText'));
  assert(await H.locator('#chat.is-on').count() === 0, 'host stays in the waiting room');
  await H.context().close(); await X.context().close();
});

await test('connects, both safety numbers match, names exchanged', async () => {
  S = await pair();
  const [a, b] = [await S.A.getAttribute('#safetyNumber', 'data-value'), await S.B.getAttribute('#safetyNumber', 'data-value')];
  assert(a && a === b, `safety numbers differ: ${a} vs ${b}`);
  assert(/^(\d{5} ){11}\d{5}$/.test(a), 'safety number format');
  await S.A.waitForFunction(() => document.getElementById('peerName').textContent === 'Bob');
  await S.B.waitForFunction(() => document.getElementById('peerName').textContent === 'Alice');
});

await test('messages flow both ways with delivered → read receipts', async () => {
  await say(S.A, 'first message');
  await S.B.waitForSelector('.msg.them');
  assert((await lastThem(S.B).textContent()) === 'first message', 'B text');
  await S.A.waitForFunction(() => document.querySelector('.msg.me .status')?.textContent === 'Read', null, { timeout: 5000 });
  await say(S.B, 'reply from bob');
  await S.A.waitForFunction(() => document.querySelector('.msg.them .bubble')?.textContent.includes('reply from bob'));
});

await test('200 rapid messages arrive complete and in order', async () => {
  await S.A.evaluate(async () => {
    const s = window.__ghost.session;
    for (let i = 0; i < 200; i++) s.send({ t: 'msg', mid: crypto.getRandomValues(new Uint8Array(8)).reduce((a, b) => a + b.toString(16).padStart(2, '0'), ''), text: 'burst ' + i });
  });
  await S.B.waitForFunction(() => [...document.querySelectorAll('.msg.them .bubble')].filter((b) => b.textContent.startsWith('burst')).length === 200, null, { timeout: 20000 });
  const texts = await S.B.$$eval('.msg.them .bubble', (els) => els.map((e) => e.textContent).filter((t) => t.startsWith('burst')));
  assert(texts.every((t, i) => t === 'burst ' + i), 'order broken');
});

await test('maximum-length message (8000 chars, multi-byte) is delivered intact', async () => {
  const big = '👻ж'.repeat(2665) + 'end!'; // 7999 UTF-16 units, ~16 KB UTF-8
  await S.A.evaluate((t) => { const i = document.getElementById('input'); i.value = t; i.dispatchEvent(new Event('input')); }, big);
  await S.A.click('#sendBtn');
  await S.B.waitForFunction((n) => document.querySelector('.msg.them:last-child .bubble span')?.textContent.length === n, big.length, { timeout: 8000 });
});

await test('peer-supplied HTML/script is rendered inert', async () => {
  await S.A.evaluate(() => {
    window.__ghost.session.send({ t: 'msg', mid: 'aaaaaaaaaaaaaaaa', text: '<img src=x onerror="window.__pwned=1">' });
    window.__ghost.session.send({ t: 'profile', name: '<b onmouseover=alert(1)>‮evil', avatar: '<script>' });
    window.__ghost.session.send({ t: 'msg', mid: 'aaaaaaaaaaaaaaab', text: 'click javascript:alert(1) or https://ok.example/x' });
  });
  await S.B.waitForFunction(() => document.querySelector('.msg.them:last-child .bubble')?.textContent.includes('ok.example'));
  const r = await S.B.evaluate(() => ({
    pwned: window.__pwned, imgs: document.querySelectorAll('.bubble img').length,
    name: document.getElementById('peerName').textContent, avatar: document.getElementById('peerAvatar').textContent,
    links: [...document.querySelectorAll('.bubble a')].map((a) => a.href),
  }));
  assert(r.pwned === undefined && r.imgs === 0, 'HTML executed or parsed');
  assert(r.name === 'Alice', 'a later profile can\'t rename the peer (or inject a name): ' + JSON.stringify(r.name));
  assert(r.avatar !== '<script>', 'avatar not taken from the peer as-is');
  assert(r.links.every((h) => h.startsWith('https:') || h.startsWith('http:')), 'non-http link created: ' + r.links);
});

await test('5 MB file transfers byte-for-byte', async () => {
  const buf = randomBytes(5 * 1024 * 1024);
  await S.A.setInputFiles('#fileInput', { name: 'payload.bin', mimeType: 'application/octet-stream', buffer: buf });
  await S.B.waitForSelector('.file-sub a[download]', { timeout: 30000 });
  const got = await blobHash(S.B, 'payload.bin');
  assert(got === sha(buf), 'hash mismatch');
  const dl = await S.B.getAttribute('.file-sub a[download]', 'download');
  assert(dl === 'payload.bin', 'name ' + dl);
});

await test('received images are never opened automatically; only sniffed raster types can be viewed; SVG and spoofed MIME cannot', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  await S.A.setInputFiles('#fileInput', { name: 'dot.png', mimeType: 'image/png', buffer: png });
  await S.B.waitForSelector('.msg.them .media-view', { timeout: 10000 });
  assert(await S.B.$$eval('.msg.them img', (els) => els.length) === 0, 'an image was decoded before the person chose to view it');
  await S.B.click('.msg.them .media-view');
  await S.B.waitForSelector('#viewer:not([hidden]) #viewerImg[src^="blob:"]', { timeout: 5000 });
  await S.B.click('#viewerClose');
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="parent.__pwned=2"><script>parent.__pwned=3</script></svg>');
  await S.A.setInputFiles('#fileInput', { name: 'evil.svg', mimeType: 'image/svg+xml', buffer: svg });
  await S.B.waitForFunction(() => [...document.querySelectorAll('.file-sub a[download]')].some((a) => a.download === 'evil.svg'), null, { timeout: 10000 });
  const html = Buffer.from('<script>parent.__pwned=4</script>');
  await S.A.setInputFiles('#fileInput', { name: 'photo.jpg', mimeType: 'image/jpeg', buffer: html });
  await S.B.waitForFunction(() => [...document.querySelectorAll('.file-sub a[download]')].some((a) => a.download === 'photo.jpg'), null, { timeout: 10000 });
  const t = await S.B.evaluate(async () => {
    const a = [...document.querySelectorAll('.file-sub a[download]')].find((x) => x.download === 'evil.svg');
    const safe = [...document.querySelectorAll('.file-sub a[download]')].find((x) => x.download === 'photo.jpg');
    let fetchBlocked = false;
    try { await fetch(safe.href); } catch { fetchBlocked = true; }
    return { pwned: window.__pwned, fetchBlocked, viewable: document.querySelectorAll('.msg.them .media-view').length, svgRisky: !!a.closest('.file-card.is-risky'), svgHref: a.getAttribute('href') };
  });
  assert(t.pwned === undefined, 'script ran');
  assert(!t.svgHref, 'a risky file has no address until the person confirms');
  assert(t.fetchBlocked, 'CSP should block fetch of blob URLs');
  assert(t.viewable === 1, 'only the PNG should be viewable, got ' + t.viewable);
  assert(t.svgRisky, 'SVG should be flagged as able to run code');
});

await test('reply, reactions and unsend sync between peers', async () => {
  await say(S.A, 'react to me');
  await S.B.waitForFunction(() => document.querySelector('.msg.them:last-child .bubble')?.textContent === 'react to me');
  await S.B.locator('.msg.them').last().locator('.bubble').dblclick();
  await S.A.waitForFunction(() => document.querySelector('.msg.me:last-child .react')?.textContent.includes('❤️'), null, { timeout: 5000 });
  await S.B.locator('.msg.them').last().locator('.bubble').click({ button: 'right' });
  await S.B.click('[data-act="reply"]');
  await say(S.B, 'this is a reply');
  await S.A.waitForFunction(() => document.querySelector('.msg.them:last-child .quote')?.textContent.includes('react to me'), null, { timeout: 5000 });
  await say(S.A, 'oops, take that back');
  await S.B.waitForFunction(() => document.querySelector('.msg.them:last-child .bubble')?.textContent === 'oops, take that back');
  await S.A.locator('.msg.me').last().locator('.bubble').click({ button: 'right' });
  await S.A.click('[data-act="unsend"]');
  await S.B.waitForFunction(() => ![...document.querySelectorAll('.msg.them .bubble')].some((b) => b.textContent === 'oops, take that back'), null, { timeout: 5000 });
  assert(await S.B.locator('.sys', { hasText: 'unsent a message' }).count() === 1, 'unsend notice');
});

await test('edit a message: both screens update and show it was edited', async () => {
  await say(S.A, 'meet at nine');
  await S.B.waitForFunction(() => document.querySelector('.msg.them:last-child .bubble')?.textContent === 'meet at nine');
  await S.A.locator('.msg.me').last().locator('.bubble').click({ button: 'right' });
  await S.A.click('[data-act="edit"]');
  assert(await S.A.isVisible('#editBar'), 'edit bar shown');
  assert(await S.A.inputValue('#input') === 'meet at nine', 'composer holds the text');
  await S.A.fill('#input', 'meet at ten');
  await S.A.press('#input', 'Enter');
  await S.B.waitForFunction(() => document.querySelector('.msg.them:last-child .bubble span')?.textContent === 'meet at ten', null, { timeout: 5000 });
  assert(await S.B.locator('.msg.them').last().locator('.edited').count() === 1, 'receiver sees "edited"');
  assert(await S.A.locator('.msg.me').last().locator('.edited').count() === 1, 'sender sees "edited"');
  assert(await S.A.isHidden('#editBar'), 'edit bar closes');
  // ArrowUp on an empty composer edits the last message; Escape cancels.
  await S.A.focus('#input'); await S.A.press('#input', 'ArrowUp');
  assert(await S.A.isVisible('#editBar'), 'ArrowUp starts editing');
  await S.A.press('#input', 'Escape');
  assert(await S.A.isHidden('#editBar') && await S.A.inputValue('#input') === '', 'Escape cancels editing');
});

await test('peer cannot edit messages it did not author, files, or messages that do not exist', async () => {
  await say(S.B, 'only bob writes this');
  await S.A.waitForFunction(() => document.querySelector('.msg.them:last-child .bubble')?.textContent === 'only bob writes this');
  const bobsId = await S.B.evaluate(() => document.querySelector('.msg.me:last-child').dataset.id);
  await S.A.evaluate((id) => {
    const s = window.__ghost.session;
    s.send({ t: 'edit', target: id, text: 'forged by alice' });
    s.send({ t: 'edit', target: 'ffffffffffffffff', text: 'nothing here' });
    s.send({ t: 'edit', target: id, text: '' });
    s.send({ t: 'edit', target: { x: 1 }, text: 'bad target' });
  }, bobsId);
  await S.A.waitForTimeout(600);
  const t = await S.B.evaluate(() => document.querySelector('.msg.me:last-child .bubble span').textContent);
  assert(t === 'only bob writes this', 'forged edit was ignored: ' + t);
  assert(await S.B.locator('.edited', { hasText: 'edited' }).count() <= 1, 'no edited label added by forgeries');
});

await test('peer cannot unsend or react to messages it did not author or that do not exist', async () => {
  await say(S.B, 'bob owns this');
  await S.A.waitForFunction(() => document.querySelector('.msg.them:last-child .bubble')?.textContent === 'bob owns this');
  const myId = await S.B.evaluate(() => document.querySelector('.msg.me:last-child').dataset.id);
  // A (the peer) tries to delete a message B wrote... from B's own view it's B's message: A sends unsend for it.
  await S.A.evaluate((id) => window.__ghost.session.send({ t: 'unsend', target: id }), myId);
  await S.A.evaluate(() => window.__ghost.session.send({ t: 'react', target: 'ffffffffffffffff', emoji: '🔥' }));
  await S.B.waitForTimeout(800);
  assert(await S.B.locator(`.msg[data-id="${myId}"]`).count() === 1, 'peer deleted a message it did not write');
});

await test('typing indicator appears and clears', async () => {
  await S.B.type('#input', 'typing…', { delay: 30 });
  await S.A.waitForSelector('#typing:not([hidden])', { timeout: 5000 });
  await S.B.fill('#input', '');
  await S.B.waitForTimeout(3800);
  await S.A.waitForSelector('#typing[hidden]', { state: 'attached', timeout: 5000 });
});

await test('a third browser with the right room but wrong secret is refused; chat continues', async () => {
  const M = await page('Mallory');
  const wrong = (await current(S.A)).slice(0, 6) + 'AAAAA-AAAAA-AAAAA';
  await join(M, wrong, 'Mallory');
  await M.waitForSelector('#connectError:not([hidden])', { timeout: 20000 });
  const msg = await M.textContent('#connectErrorText');
  assert(/didn.t accept this code/.test(msg), 'refused for the wrong code: ' + msg);
  await S.A.waitForSelector('.sys.is-warn >> text=couldn\'t prove it had the room code', { timeout: 5000 });
  await say(S.A, 'still private');
  await S.B.waitForFunction(() => document.querySelector('.msg.them:last-child .bubble')?.textContent === 'still private', null, { timeout: 5000 });
  assert(await M.locator('#chat.is-on').count() === 0, 'mallory reached the chat');
  await M.context().close();
});

await test('dropped link resumes automatically, proves continuity, delivers queued messages', async () => {
  const before = await S.A.getAttribute('#safetyNumber', 'data-value');
  await S.A.click('#panelBtn'); await S.A.click('#pane-root [data-go="sn"]'); await S.A.click('#markVerified'); await S.A.click('#panelClose');
  await S.B.evaluate(() => window.__ghost.session.active.conn.peerConnection.close());
  await S.A.waitForSelector('#banner:not([hidden])', { timeout: 15000 });
  await say(S.A, 'sent while offline');
  const st = await S.A.textContent('.msg.me:last-child .status');
  await S.B.waitForFunction(() => document.querySelector('.msg.them:last-child .bubble')?.textContent === 'sent while offline', null, { timeout: 30000 });
  await S.A.waitForSelector('#banner[hidden]', { state: 'attached', timeout: 10000 });
  const [a, b] = [await S.A.getAttribute('#safetyNumber', 'data-value'), await S.B.getAttribute('#safetyNumber', 'data-value')];
  assert(a === b && a === before, 'a proven resume keeps the original safety number');
  assert(await S.A.locator('#verifyChip.is-verified').count() === 1, 'verification survives a proven resume');
  await S.A.waitForSelector('.sys.is-good >> text=proved it\'s the same one', { timeout: 5000 });
  assert(st === 'Queued' || st === 'Sent', 'status while offline was ' + st);
  assert(await S.B.locator('.msg.them .bubble', { hasText: 'sent while offline' }).count() === 1, 'duplicate delivery');
});

await test('a newcomer with the full, correct code waits for the host; Deny turns them away', async () => {
  const M = await page('Leaker');
  await join(M, await current(S.A), 'Leaker');
  await M.waitForFunction(() => /Waiting to be let in/.test(document.getElementById('connectTitle').textContent), null, { timeout: 20000 });
  assert(/Waiting for Alice to let you in/.test(await M.textContent('#peerStepText')), 'joiner told who decides: ' + await M.textContent('#peerStepText'));
  await S.A.waitForSelector('.knock-card >> text=Leaker wants to join', { timeout: 10000 });
  assert(await S.B.locator('.knock-card').count() === 0, 'only the host is asked');
  await S.A.click('.knock-card >> text=Deny');
  await M.waitForSelector('#connectError:not([hidden])', { timeout: 10000 });
  assert(/didn.t let you in/.test(await M.textContent('#connectErrorText')), await M.textContent('#connectErrorText'));
  await S.A.waitForSelector('.sys >> text=You turned Leaker away', { timeout: 5000 });
  await say(S.A, 'still just us');
  await S.B.waitForFunction(() => document.querySelector('.msg.them:last-child .bubble')?.textContent === 'still just us', null, { timeout: 5000 });
  assert(await M.locator('#chat.is-on').count() === 0, 'denied joiner reached the chat');
  await M.context().close();
});

await test('constant-rate mode: syncs to the peer and every frame on the wire is identical in size', async () => {
  await S.A.click('#panelBtn'); await S.A.click('label:has(#optShape)'); await S.A.click('#panelClose');
  await S.B.waitForSelector('.sys.is-good >> text=constant-rate traffic', { timeout: 5000 });
  assert(await S.B.isChecked('#optShape'), 'peer toggle follows');
  await S.A.waitForTimeout(600);
  const stats = async (p) => p.evaluate(async () => {
    const r = await window.__ghost.session.active.conn.peerConnection.getStats();
    let out = null; r.forEach((x) => { if (x.type === 'data-channel') out = { b: x.bytesSent, m: x.messagesSent }; });
    return out;
  });
  const s0 = await stats(S.A);
  await say(S.A, 'hidden in the stream');
  const long = 'ж'.repeat(3000) + ' long message split into fragments';   // ~6 KB of UTF-8: used to leak as a 16 KB frame
  await S.A.evaluate((t) => { const i = document.getElementById('input'); i.value = t; i.dispatchEvent(new Event('input')); }, long);
  await S.A.click('#sendBtn');
  await S.A.waitForTimeout(3000);
  const s1 = await stats(S.A);
  const msgs = s1.m - s0.m, bytes = s1.b - s0.b;
  assert(msgs >= 10 && msgs <= 14, 'about 4 frames per second, got ' + msgs + ' in 3s');
  assert(bytes === msgs * 4130, `all frames 4130 bytes (4096 padded + 34 overhead): ${bytes} / ${msgs}`);
  await S.B.waitForFunction(() => document.querySelector('.msg.them:last-child .bubble')?.textContent.endsWith('split into fragments'), null, { timeout: 5000 });
  assert(await S.B.locator('.msg.them .bubble', { hasText: 'hidden in the stream' }).count() === 1, 'short message delivered');
  // The peer can't switch off protection A chose: a forged "off" changes nothing.
  assert(await S.B.isChecked('#optShape'), 'B: shows it on');
  await S.B.evaluate(() => window.__ghost.session.send({ t: 'shape', on: false }));
  await S.A.waitForTimeout(800);
  assert(await S.A.evaluate(() => window.__ghost.session.shaping) === true, 'A still shaping after the peer said off');
  assert(await S.A.isChecked('#optShape'), 'A: toggle still on');
  // B adds its own request; A withdrawing then leaves it on, because B still wants it.
  await S.B.click('#panelBtn'); await S.B.click('label:has(#optShape)'); await S.B.click('#panelClose');
  await S.A.waitForTimeout(500);
  await S.A.click('#panelBtn'); await S.A.click('label:has(#optShape)'); await S.A.click('#panelClose');
  await S.A.waitForSelector('.sys >> text=It stays on here because', { timeout: 5000 }).catch(() => {});
  await S.B.waitForSelector('.sys >> text=It stays on here because you turned it on', { timeout: 5000 });
  assert(await S.A.evaluate(() => window.__ghost.session.shaping) === true, 'A still shaping: B wants it');
  // Once B withdraws too, it's off for both.
  await S.B.click('#panelBtn'); await S.B.click('label:has(#optShape)'); await S.B.click('#panelClose');
  await S.A.waitForSelector('.sys >> text=turned off constant-rate traffic.', { timeout: 5000 });
  await S.A.waitForFunction(() => window.__ghost.session.shaping === false, null, { timeout: 3000 });
  assert(await S.B.evaluate(() => window.__ghost.session.shaping) === false, 'B stopped shaping');
  assert(!(await S.B.isChecked('#optShape')) && !(await S.A.isChecked('#optShape')), 'toggles off');
});

await test('disappearing messages: your timer is yours; your messages vanish on both sides, theirs follow their own', async () => {
  await S.A.click('#panelBtn'); await S.A.click('#pane-root [data-go="timer"]');
  await S.A.click('#timerOptions button[data-secs="10"]');
  await S.A.click('#panelClose');
  await S.B.waitForSelector('.sys >> text=/messages disappear 10 s after you read them/', { timeout: 5000 });
  assert(await S.B.isHidden('#timerBadge'), 'B is told, but B\'s own timer stays off');
  await say(S.B, 'stays put');
  await S.A.waitForFunction(() => [...document.querySelectorAll('.msg.them .bubble')].some((b) => b.textContent === 'stays put'));
  await say(S.A, 'self-destructing');
  await S.B.waitForFunction(() => document.querySelector('.msg.them:last-child .bubble')?.textContent === 'self-destructing');
  await S.B.waitForFunction(() => /⏱ \d/.test(document.querySelector('.msg.them:last-child .burn')?.textContent || ''), null, { timeout: 3000 });
  await S.B.waitForFunction(() => ![...document.querySelectorAll('.bubble')].some((b) => b.textContent === 'self-destructing'), null, { timeout: 15000 });
  await S.A.waitForFunction(() => ![...document.querySelectorAll('.bubble')].some((b) => b.textContent === 'self-destructing'), null, { timeout: 15000 });
  assert(await S.A.evaluate(() => [...document.querySelectorAll('.msg.them .bubble')].some((b) => b.textContent === 'stays put')), 'B\'s message had no timer, so it stays');
  await S.A.click('#panelBtn'); await S.A.click('#pane-root [data-go="timer"]'); await S.A.click('#timerOptions button[data-secs="0"]'); await S.A.click('#panelClose');
  await S.B.waitForSelector('.sys >> text=/messages no longer disappear/', { timeout: 5000 });
});

await test('ending the session notifies the peer and wipes local state', async () => {
  await S.A.click('#panelBtn');
  await S.A.click('#endBtn');
  await S.A.click('#dialogOk');
  await S.A.waitForSelector('#home.is-on');
  assert(await S.A.locator('.msg').count() === 0, 'messages not wiped');
  const left = await S.A.evaluate(() => document.body.innerHTML.includes('Bob'));
  assert(!left, 'the other person\'s name is left in the page after ending');
  await S.B.waitForSelector('.sys.is-bad >> text=ended the session', { timeout: 10000 });
  assert(await S.B.isDisabled('#input'), 'composer should be disabled');
  await S.A.context().close(); await S.B.context().close();
});

await test('navigating away and pressing Back does not bring the conversation back', async () => {
  const { A, B } = await pair('Ann', 'Ben');
  await say(A, 'back-cache secret');
  await B.waitForFunction(() => document.querySelector('.msg.them:last-child .bubble')?.textContent === 'back-cache secret', null, { timeout: 8000 });
  await A.goto('https://www.google.com/');
  await B.waitForSelector('.sys >> text=/ left|ended the session/', { timeout: 10000 });
  await A.goBack();
  await A.waitForSelector('#home.is-on', { timeout: 10000 });
  assert(await A.locator('.msg').count() === 0, 'transcript restored from the back/forward cache');
  assert(!(await A.content()).includes('back-cache secret'), 'message text still in the page');
  await A.context().close(); await B.context().close();
});

await test('joining a room that does not exist explains what happened', async () => {
  const P = await page('Lonely');
  await join(P, 'ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ', 'Lonely');
  await P.waitForSelector('#connectError:not([hidden])', { timeout: 20000 });
  assert(/This room isn.t open/.test(await P.textContent('#connectErrorText')), 'message');
  await P.context().close();
});

await test('join screen: code boxes split pasted codes, warn about look-alikes, explain incomplete codes', async () => {
  const P = await page('Typo');
  await P.click('#openJoinBtn');
  assert(await P.locator('#joinScreen.is-on').count() === 1, 'join screen opens');
  await P.fill('#code1', 'ABCDE-FGHIO');
  assert(/0, 1, I or O/.test(await P.textContent('#codeHelp')), await P.textContent('#codeHelp'));
  await P.fill('#code1', 'https://example.org/ghost/#tzqfm-eqzpl-3jmhc-465qy');
  const boxes = await P.$$eval('.code-box', (b) => b.map((x) => x.value));
  assert(boxes.join('-') === 'TZQFM-EQZPL-3JMHC-465QY', 'invite link split into boxes: ' + boxes);
  await P.fill('#code4', ''); await P.fill('#code3', '3JM');
  await P.click('#joinBtn');
  assert(/13 of 20 characters/.test(await P.textContent('#codeHelp')), await P.textContent('#codeHelp'));
  // typing moves forward; backspace on an empty box moves back
  await P.fill('#code1', ''); await P.fill('#code2', ''); await P.fill('#code3', '');
  await P.click('#code1'); await P.keyboard.type('abcde');
  assert(await P.evaluate(() => document.activeElement.id) === 'code2', 'auto-advance to the next box');
  await P.keyboard.press('Backspace');
  assert(await P.evaluate(() => document.activeElement.id) === 'code1', 'backspace returns to the previous box');
  // back returns home (also via the browser/phone back button)
  await P.goBack();
  await P.waitForSelector('#home.is-on');
  await P.context().close();
});

await test('invite link fragment is consumed and removed from the address bar', async () => {
  const P = await page('Invitee', { width: 390, height: 844 });
  await P.goto(BASE + '?x#abcde-fghjk-mnpqr-stuvw');
  await P.reload();
  await P.goto(BASE + '#ABCDE-FGHJK-MNPQR-STUVW');
  assert(!P.url().includes('#'), 'fragment still present: ' + P.url());
  await P.waitForSelector('#joinScreen.is-on');
  const boxes = await P.$$eval('.code-box', (b) => b.map((x) => x.value).join('-'));
  assert(boxes === 'ABCDE-FGHJK-MNPQR-STUVW', 'code not prefilled: ' + boxes);
  assert(/invited/.test(await P.textContent('#joinTitle')), 'invite heading');
  // The app moves focus a moment after the screen appears (50 ms), so wait for it rather than race it.
  assert(await P.waitForFunction(() => document.activeElement?.id === 'joinName', null, { timeout: 2000 }).then(() => true, () => false), 'invited without a name yet: the name field is ready to type in');
  await P.context().close();
});

await test('one-time note: written on a desktop, opened once on a phone, file byte-exact; a second open is told', async () => {
  const S = await page('Sender', { width: 1280, height: 800 });
  await S.goto(BASE);
  await S.click('#dropBtn');
  await S.waitForSelector('#dropScreen.is-on');
  assert(await S.evaluate(() => document.activeElement.id) === 'dropText' || await S.waitForFunction(() => document.activeElement?.id === 'dropText', null, { timeout: 2000 }).then(() => true, () => false), 'the note field is ready to type in');
  await S.fill('#dropText', 'The door code is 4417.\nPlan: https://example.org/plan');
  const file = Buffer.from(Array.from({ length: 200000 }, (_, i) => (i * 7 + 3) & 255));
  await S.setInputFiles('#dropFile', { name: 'plan.pdf', mimeType: 'application/pdf', buffer: file });
  assert(await S.waitForFunction(() => /plan\.pdf/.test(document.getElementById('dropFileInfo').textContent), null, { timeout: 3000 }).then(() => true, () => false), 'attachment listed');
  await S.click('#dropTtl [data-ttl="3600"]');
  await S.click('#dropCreate');
  await S.waitForSelector('#dropDone:not([hidden])', { timeout: 10000 });
  const link = (await S.textContent('#dropLink')).trim();
  assert(/#drop-[A-Za-z0-9_-]{43}$/.test(link), 'link carries the key in the fragment: ' + link.replace(/#.*/, '#…'));
  assert(await S.inputValue('#dropText') === '', 'the draft is cleared once sealed');

  const R = await page('Recipient', { width: 390, height: 844 });
  const requests = [];
  R.on('request', (r) => requests.push(r.url()));
  await R.goto(link);
  await R.waitForSelector('#dropOpen.is-on');
  assert(!R.url().includes('#'), 'the key leaves the address bar at once');
  assert(!requests.some((u) => u.includes('/d/')), 'nothing is fetched (or burned) until the person chooses to open it');
  await R.click('#dropReveal');
  await R.waitForSelector('#dropShown:not([hidden])', { timeout: 10000 });
  assert(requests.every((u) => !u.includes('#') && !/drop-/.test(u)), 'the key is never sent anywhere');
  assert(await R.textContent('#dropBody') === 'The door code is 4417.\nPlan: https://example.org/plan', 'text arrives intact');
  assert(await R.locator('#dropBody a').count() === 1, 'links are clickable (through the usual check)');
  const [dl] = await Promise.all([R.waitForEvent('download'), R.click('#dropFileCard a')]);
  assert(sha(fs.readFileSync(await dl.path())) === sha(file) && dl.suggestedFilename() === 'plan.pdf', 'file byte-exact');
  await R.click('#dropForget');
  await R.waitForSelector('#home.is-on');
  assert(await R.textContent('#dropBody') === '', 'cleared from the screen');

  const T = await page('Third', { width: 390, height: 844 });
  await T.goto(link);
  await T.click('#dropReveal');
  await T.waitForSelector('#dropOpenErr:not([hidden])', { timeout: 10000 });
  assert(/already been opened/.test(await T.textContent('#dropOpenErr')), 'a second open is told it was already opened');
  assert(await T.isHidden('#dropReveal'), 'and can\'t retry');

  // The sender can delete a note unread.
  await S.click('#dropAnother');
  await S.fill('#dropText', 'never mind');
  await S.click('#dropCreate');
  await S.waitForSelector('#dropDone:not([hidden])', { timeout: 10000 });
  const link2 = (await S.textContent('#dropLink')).trim();
  await S.click('#dropDelete'); await S.click('#dialogOk');
  await S.waitForSelector('#dropCompose:not([hidden])');
  await T.goto(link2); await T.click('#dropReveal');
  await T.waitForSelector('#dropOpenErr:not([hidden])', { timeout: 10000 });
  assert(/deleted/.test(await T.textContent('#dropOpenErr')), 'a deleted note says so');
  for (const p of [S, R, T]) await p.context().close();
});

await test('one-time note with a passphrase: a wrong guess keeps it, the right one opens it; the sender\'s check link sees it opened', async () => {
  const S = await page('Sender', { width: 1280, height: 800 });
  await S.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(BASE).origin });
  await S.goto(BASE);
  await S.click('#dropBtn');
  await S.fill('#dropText', 'Safe: 31-4-15');
  await S.click('label:has(#dropPassOn)');
  await S.fill('#dropPass', 'river stone');
  await S.click('#dropCreate');
  await S.waitForSelector('#dropDone:not([hidden])', { timeout: 15000 });
  const link = (await S.textContent('#dropLink')).trim();
  assert(/#drop-p-/.test(link) && !link.includes('river'), 'the link marks a passphrase and doesn\'t contain it');
  assert(await S.inputValue('#dropPass') === '', 'the passphrase field is cleared');
  await S.click('#dropCheckCopy');
  const check = await S.evaluate(() => navigator.clipboard.readText());
  assert(/#drop-s-[A-Za-z0-9_-]{64}$/.test(check), 'check link copied');

  const C = await page('Checker', { width: 390, height: 844 });
  await C.goto(check);
  await C.waitForFunction(() => /Not opened yet/.test(document.getElementById('dropCheckState').textContent), null, { timeout: 10000 });

  const R = await page('Recipient', { width: 390, height: 844 });
  await R.goto(link);
  await R.waitForSelector('#dropOpenPassRow:not([hidden])');
  await R.fill('#dropOpenPass', 'river stones');
  await R.press('#dropOpenPass', 'Enter');
  await R.waitForFunction(() => /4 tries left/.test(document.getElementById('dropOpenErr').textContent), null, { timeout: 15000 });
  assert(await R.isVisible('#dropReveal'), 'can try again');
  await R.fill('#dropOpenPass', 'river stone');
  await R.press('#dropOpenPass', 'Enter');
  await R.waitForSelector('#dropShown:not([hidden])', { timeout: 15000 });
  assert(await R.textContent('#dropBody') === 'Safe: 31-4-15', 'opened with the right passphrase');

  await C.click('#dropCheckAgain');
  await C.waitForFunction(() => /^Opened at /.test(document.getElementById('dropCheckState').textContent), null, { timeout: 10000 });
  assert(await C.isHidden('#dropCheckDelete'), 'nothing left to delete');
  for (const p of [S, C, R]) await p.context().close();
});

await test('panic wipe destroys the page and leaves', async () => {
  const s = await pair('P1', 'P2');
  await say(s.A, 'secret');
  await s.B.waitForSelector('.msg.them');
  await s.A.keyboard.press('Escape'); await s.A.keyboard.press('Escape'); await s.A.keyboard.press('Escape');
  await s.A.waitForURL(/google/, { timeout: 5000 });
  await s.B.waitForSelector('#banner:not([hidden])', { timeout: 15000 });
  await s.A.context().close(); await s.B.context().close();
});

await test('wide screen: docked panel collapses, one verify control at a time, invite opens a new room', async () => {
  const s = await pair('W1', 'W2', { width: 1400, height: 860 });
  const B = s.B;
  assert(await B.isVisible('#panel'), 'panel docked open');
  assert(await B.isHidden('#verifyChip'), 'header chip hidden while the panel shows verification');
  await B.click('#panelClose');
  assert(await B.isHidden('#panel'), 'panel collapses');
  assert(await B.isVisible('#verifyChip') && await B.isVisible('#panelBtn'), 'chip and expand button appear');
  await B.waitForTimeout(450);
  const pr = await B.evaluate(() => getComputedStyle(document.getElementById('chat')).paddingRight);
  assert(pr === '0px', 'conversation takes the panel\'s space: ' + pr);
  await B.click('#panelBtn');
  assert(await B.isVisible('#panel') && await B.isHidden('#verifyChip'), 'panel expands again');
  assert(await B.isHidden('#qaInvite'), 'members can\'t invite by default');
  await s.A.click('#panelBtn');
  await s.A.click('#qaInvite');
  await s.A.waitForSelector('#inviteSheet:not([hidden])');
  const inv = (await s.A.textContent('#invCode')).trim();
  assert(inv === await current(s.A) && inv !== s.code, 'invite shares the room\'s current code, not the used one');
  assert(s.A.context().pages().length === 1, 'no new tab');
  await s.A.click('#inviteSheet [data-close-sheet]');
  await s.A.context().close(); await s.B.context().close();
});

await test('chat layout: room rail, details tabs, timer menu, message layouts', async () => {
  const s = await pair('Rhea', 'Sol', { width: 1400, height: 860 });
  const { A, B } = s;
  // Wide: the room rail is always there, with the code, people and connection.
  assert(await B.isVisible('#rail') && await B.isHidden('#railBtn'), 'rail docked on wide screens');
  assert(await B.isHidden('.room-code'), 'members who can\'t invite don\'t see a code');
  assert((await A.textContent('#railCode')).replace(/\s/g, '') === (await current(A)).replace(/-/g, ''), 'the host\'s rail shows the current code');
  assert(await current(A) !== s.code, 'the code used to join was retired');
  assert(/2 of 6/.test(await B.textContent('#peoplesTitle')), 'people count in the rail');
  assert(await B.isHidden('#railInvite') && await B.isVisible('#railInviteNote'), 'members see why they can\'t invite');
  assert(await A.isVisible('#railInvite'), 'the host can invite from the rail');
  assert(/Encrypted for Rhea only/.test(await B.textContent('#encFor')), 'composer says who it is encrypted for: ' + await B.textContent('#encFor'));
  // Details: one list with each setting's value; rows open pages; Details, Escape or ← go back.
  assert(await B.isVisible('#pane-root') && await B.isHidden('#pane-safety'), 'the list first');
  assert(await B.isVisible('#optShape + .toggle-ui') && await B.isVisible('#endBtn'), 'toggles and room actions are on the list');
  assert(/\d\/4/.test(await B.textContent('#protScore')), 'protection score on the list');
  await B.click('#pane-root [data-go="prot"]');
  assert(await B.isVisible('#pane-prot') && await B.isHidden('#pane-root'), 'a row opens its page');
  assert(await B.locator('#protList .pp-check').count() === 4, 'four protection checks');
  await B.keyboard.press('Escape');
  assert(await B.isVisible('#pane-root') && await B.isVisible('#panel'), 'Escape goes back to the list, panel stays open');
  await B.click('#pane-root [data-go="sn"]');
  await B.click('#snCompare');
  assert(/Group 1 of 12/.test(await B.textContent('#snStepOf')), 'compare together goes group by group');
  for (let i = 0; i < 12; i++) await B.click('#snStepNext');
  assert(await B.locator('#verifyChip.is-verified').count() === 1, 'all twelve matching marks it verified');
  await B.click('#pane-safety [data-pback]');
  assert(/Verified/.test(await B.textContent('#pSnVal')), 'the list shows the new value');
  await B.click('#pane-root [data-go="enc"]'); await B.click('#railLook');
  assert(await B.isVisible('#pane-look'), 'appearance button opens the theme page');
  // Message layout: lines shows names (yours too) and avatars; bubbles hides your own name.
  await say(A, 'layout check');
  await B.waitForSelector('.msg.them >> text=layout check');
  await say(B, 'and back');
  await B.click('[data-ly="lines"]');
  assert(await B.evaluate(() => document.documentElement.dataset.layout) === 'lines', 'lines layout applied');
  assert(await B.locator('.msg.me .msg-who').first().isVisible(), 'lines: your own name shows');
  assert(await B.locator('.msg.them .msg-av').first().isVisible(), 'lines: avatars show');
  await B.click('[data-ly="bubbles"]');
  assert(!(await B.locator('.msg.me .msg-who').first().isVisible()), 'bubbles: your own name hidden');
  // The wire can be hidden.
  await B.click('label:has(#optWire)');
  assert(await B.isHidden('.ether'), 'wire hidden');
  await B.click('label:has(#optWire)');
  // The timer menu in the composer sets YOUR timer; the panel follows, and the other person is only told.
  await B.click('#timerBtn');
  await B.click('#timerMenu [data-secs="30"]');
  await A.waitForSelector('.sys >> text=/messages disappear 30 s after you read them/', { timeout: 5000 });
  assert((await B.textContent('#railTimer')) === '30 s' && (await B.textContent('#timerBadge')) === '30 s', 'timer shown in rail and composer');
  assert((await A.textContent('#railTimer')) === 'Off', 'the other person\'s timer is unchanged');
  assert(await B.getAttribute('#timerOptions [data-secs="30"]', 'aria-checked') === 'true', 'panel segment follows');
  await B.click('#timerBtn'); await B.keyboard.press('Escape');
  assert(await B.isHidden('#timerMenu'), 'Escape closes the timer menu');
  await B.click('#timerBtn'); await B.click('#timerMenu [data-secs="0"]');
  // The rail's wipe works like the header's: a mouse click wipes at once.
  await B.click('#railWipe');
  await B.waitForURL(/google/, { timeout: 5000 });
  await A.waitForSelector('#banner:not([hidden])', { timeout: 15000 });
  await A.context().close(); await B.context().close();
});

await test('phone: the room rail opens as a sheet and closes with Escape', async () => {
  const s = await pair('Pia', 'Quin', { width: 390, height: 844 });
  const B = s.B;
  assert(await B.isVisible('#railBtn'), 'menu button on phones');
  const r0 = await B.locator('#rail').boundingBox();
  assert(!r0 || r0.x + r0.width <= 1, 'rail off screen at first');
  await B.click('#railBtn');
  await B.waitForTimeout(400);
  const r1 = await B.locator('#rail').boundingBox();
  assert(r1 && r1.x >= 0 && r1.width > 250, 'rail slides in');
  assert(await B.isVisible('#railScrim'), 'scrim behind it');
  await B.keyboard.press('Escape');
  await B.waitForTimeout(400);
  assert(await B.isHidden('#railScrim') && await B.getAttribute('#railBtn', 'aria-expanded') === 'false', 'Escape closes the rail');
  // The rail's theme button opens details on the Theme tab as a bottom sheet.
  await B.click('#railBtn'); await B.waitForTimeout(350);
  await B.click('#railLook'); await B.waitForTimeout(450);
  assert(await B.isVisible('#pane-look') && await B.isHidden('#railScrim'), 'theme tab in the sheet, rail closed');
  await B.click('#panelClose');
  if (await B.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw new Error('page scrolls sideways');
  await s.A.context().close(); await B.context().close();
});

await test('a hostile peer can\'t pose as you, rename itself later, flood notices, or slip a script past the file warning', async () => {
  const { A, B } = await pair('Ada', 'Bea');
  // Bea's real name arrived when the pair connected; a later "profile" is ignored, and "You" is never accepted.
  await B.evaluate(() => window.__ghost.session.send({ t: 'profile', name: 'You', avatar: '👻' }));
  await A.waitForTimeout(600);
  const names = await A.evaluate(() => [...window.__ghost.people.values()].map((p) => p.name));
  assert(names.length === 1 && names[0] === 'Bea', 'name frozen after the first profile: ' + names.join(','));
  // A flood of room actions posts only a handful of notices.
  const before = await A.locator('.sys').count();
  await B.evaluate(() => { for (let i = 0; i < 300; i++) window.__ghost.session.send({ t: 'unsend-all' }); });
  await A.waitForTimeout(2500);
  const added = (await A.locator('.sys').count()) - before;
  assert(added > 0 && added <= 12, 'notices limited per person: ' + added);
  // A script whose name ends in a dot is still flagged, and Save has no address until confirmed.
  await B.setInputFiles('#fileInput', { name: 'invoice.pdf.bat.', mimeType: 'text/plain', buffer: Buffer.from('powershell -c iwr evil') });
  await A.waitForSelector('.file-card.is-received', { timeout: 15000 });
  assert(await A.locator('.file-card.is-risky').count() === 1, 'flagged as able to run code');
  assert(!(await A.locator('.file-card.is-risky .file-act', { hasText: 'Save' }).getAttribute('href')), 'no download address before confirming');
  // A link that hides its real site behind an @ is called out.
  await say(B, 'login here https://www.paypal.com@evil.example/login');
  await A.waitForSelector('.msg.them a >> text=evil.example');
  await A.click('.msg.them a >> text=evil.example');
  await A.waitForSelector('#dialog:not([hidden])');
  assert(/goes to evil\.example/.test(await A.textContent('#dialogBody')) && /@ sign/.test(await A.textContent('#dialogBody')), await A.textContent('#dialogBody'));
  await A.click('#dialogCancel');
  await A.context().close(); await B.context().close();
});

await test('replies to photos resolve on both screens, quotes jump to the original, an ended chat locks the composer', async () => {
  const { A, B } = await pair('Rae', 'Sam');
  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000' + '1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
  await say(B, 'first message');
  await A.waitForSelector('.msg.them >> text=first message');
  await B.setInputFiles('#fileInput', { name: 'gate.png', mimeType: 'image/png', buffer: png });
  await A.waitForSelector('.msg.them .file-card.is-received', { timeout: 15000 });
  await A.locator('.msg.them .file-card').last().click({ button: 'right' });
  await A.click('#msgMenu [data-act="reply"]');
  assert(/Photo · gate\.png/.test(await A.textContent('#replyText')), 'reply bar names the photo: ' + await A.textContent('#replyText'));
  await say(A, 'which gate?');
  await B.waitForSelector('.msg.them >> text=which gate?');
  const q = await B.textContent('.msg.them .quote');
  assert(/Photo · gate\.png/.test(q) && !/no longer here/.test(q), 'the photo reply resolves on the sender\'s screen: ' + q);
  // Clicking a quote brings the original into view and highlights it.
  await B.click('.msg.them .quote');
  await B.waitForSelector('.msg.me.flash', { timeout: 2000 });
  // The verify button is an action while there's someone to verify.
  assert(/Verify identity/.test(await A.textContent('#verifyChip')), await A.textContent('#verifyChip'));
  await A.click('#panelBtn'); await A.click('#endBtn'); await A.click('#dialogOk');
  await B.waitForSelector('#chat.composer-locked', { timeout: 10000 });
  assert(await B.isDisabled('#input') && await B.isDisabled('#attachBtn') && await B.isDisabled('#timerBtn'), 'everything in the composer is disabled');
  assert(/ended/.test(await B.getAttribute('#input', 'placeholder')), 'the message box says why');
  assert(await B.isHidden('#verifyChip'), 'nothing to verify once the chat has ended');
  await A.context().close(); await B.context().close();
});

await test('info pages: follow the app\'s theme through the link, then carry it on', async () => {
  const P = await page('Pages');
  await P.click('#themeBtn'); await P.click('#themeSheet [data-t="haven"]'); await P.click('#themeSheet [data-close-sheet]');
  await P.click('.home-links a[href^="guide"]');
  await P.waitForURL(/guide\.html$/);
  assert(await P.evaluate(() => document.documentElement.dataset.theme) === 'haven', 'guide opened in Haven');
  assert(!(await P.evaluate(() => location.hash)), 'the fragment was removed');
  await P.click('.pt-btn'); await P.click('.pt-grid [data-t="vault"]');
  assert(await P.evaluate(() => document.documentElement.dataset.theme) === 'vault', 'picker on the page works');
  await P.click('.nav a[href^="index"]');
  await P.waitForSelector('html.booted #home.is-on');
  assert(await P.evaluate(() => document.documentElement.dataset.theme) === 'vault', 'back in the app with the theme picked on the page');
  assert(await P.locator('#joinScreen.is-on').count() === 0, 'a theme in the link is never taken for an invite');
  await P.context().close();
});

await test('refuses to run inside a frame (click-jacking guard)', async () => {
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  await p.goto(BASE + 'manifest.webmanifest');
  await p.setContent(`<iframe src="${BASE}" width="800" height="600"></iframe>`);
  const f = await (await p.waitForSelector('iframe')).contentFrame();
  await f.waitForLoadState();
  await f.waitForFunction(() => document.body && /opened directly/.test(document.body.textContent), null, { timeout: 5000 });
  assert(await f.locator('#createBtn').count() === 0, 'UI rendered inside frame');
  await ctx.close();
});

await test('security page: observer lens updates the sample view, no CSP problems', async () => {
  const P = await page('Security');
  await P.click('.trust-link');
  await P.waitForSelector('#observers .obs');
  assert(await P.textContent('#viewWho') === 'Introduction server', 'default observer');
  const scrambled = await P.textContent('.mock-bubble.them');
  assert(!scrambled.includes('north entrance'), 'server should see ciphertext');
  await P.click('.obs[data-id="peer"]');
  assert((await P.textContent('.mock-bubble.them')).includes('north entrance'), 'peer should see plaintext');
  assert(P.url().endsWith('#peer'), 'hash deep link');
  await P.click('.obs[data-id="relay"]');
  assert((await P.textContent('[data-f="size"] dd')).includes('64 KB'), 'relay sees padded sizes only');
  assert(await P.locator('#matrix tbody tr').count() === 9, 'matrix rows');
  await P.context().close();
});

await test('guide and legal pages: linked from home, interactive flowchart works, no CSP problems', async () => {
  const P = await page('Guide');
  await P.click('.home-links a[href="guide.html"]');
  await P.waitForSelector('#flow');
  assert(await P.locator('#flow .n.is-lit').count() >= 8, 'a path is lit by default');
  await P.click('[data-scen="wrong"]');
  assert(await P.locator('#flow [data-n="n11"].is-lit').count() === 1, 'wrong code lights "Refused"');
  assert(await P.locator('#flow [data-n="n10"].is-lit').count() === 0, 'and not the chat');
  assert((await P.textContent('#scenNote')).includes('proof'), 'scenario note updates');
  await P.click('.nav a[href="legal.html"]');
  await P.waitForSelector('#privacy');
  assert(await P.locator('.legal-nav a').count() === 8, 'legal contents');
  await P.click('.nav a[href="security.html"]');
  await P.waitForSelector('#observers .obs');
  await P.context().close();
});

await test('someone who reloaded asks to join again; the host lets them in with a new safety number', async () => {
  const s = await pair('Host', 'Guest');
  const sn0 = await s.A.getAttribute('#safetyNumber', 'data-value');
  await s.B.context().close();                                  // guest "reloads": its keys are gone
  await s.A.waitForSelector('#banner:not([hidden])', { timeout: 15000 });
  const G = await page('Guest again');
  await join(G, await current(s.A), 'Guest');
  await s.A.waitForSelector('.knock-card >> text=/Guest.* wants to join/', { timeout: 20000 });
  await s.A.click('.knock-card >> text=Let in');
  await G.waitForSelector('#chat.is-on', { timeout: 30000 });
  await s.A.waitForSelector('.sys.is-good >> text=/Guest.* joined/', { timeout: 10000 });
  await s.A.waitForSelector('#banner', { state: 'hidden', timeout: 10000 });
  const sn1 = await G.getAttribute('#safetyNumber', 'data-value');
  const hostHas = await s.A.evaluate(() => [...window.__ghost.people.values()].filter((p) => p.ready).map((p) => p.sn));
  assert(sn1 !== sn0 && hostHas.includes(sn1), 'fresh, matching safety number');
  assert(await s.A.locator('#verifyChip.is-verified').count() === 0, 'must be verified again');
  await say(G, 'back again');
  await s.A.waitForFunction(() => document.querySelector('.msg.them:last-child .bubble')?.textContent === 'back again', null, { timeout: 8000 });
  await s.A.context().close(); await G.context().close();
});

// ───────────────────────────── groups ─────────────────────────────
const nameSn = (p) => p.evaluate(() => Object.fromEntries([...window.__ghost.people.values()].filter((x) => !x.gone).map((x) => [x.name, x.sn])));
async function trio() {
  const s = await pair('Ann', 'Ben');
  const C = await page('Cat');
  await join(C, await current(s.A), 'Cat');
  await s.A.waitForSelector('.knock-card >> text=Cat wants to join', { timeout: 20000 });
  await s.A.click('.knock-card >> text=Let in');
  await C.waitForSelector('#chat.is-on', { timeout: 30000 });
  for (const p of [s.A, s.B, C]) await p.waitForFunction(() => window.__ghost.session.readyIds().length === 2, null, { timeout: 30000 });
  for (const p of [s.A, s.B, C]) await p.waitForFunction(() => [...window.__ghost.people.values()].every((x) => x.name), null, { timeout: 10000 });
  return { ...s, C };
}
let G3;
await test('groups: the host lets a third person in; every pair has its own end-to-end keys', async () => {
  G3 = await trio();
  const { A, B, C } = G3;
  await say(C, 'hi all');
  for (const p of [A, B]) await p.waitForFunction(() => document.querySelector('.msg.them:last-child .bubble')?.textContent === 'hi all', null, { timeout: 8000 });
  assert(await A.textContent('.msg.them .msg-name .msg-who >> nth=-1') === 'Cat', 'sender named');
  await say(B, 'hello from ben');
  for (const p of [A, C]) await p.waitForFunction(() => document.querySelector('.msg.them:last-child .bubble')?.textContent === 'hello from ben', null, { timeout: 8000 });
  assert(await A.textContent('#peerName') === 'Ben & Cat', 'header names the group: ' + await A.textContent('#peerName'));
  const [a, b, c] = [await nameSn(A), await nameSn(B), await nameSn(C)];
  assert(b.Cat && b.Cat === c.Ben, 'Ben and Cat share their own safety number');
  assert(a.Cat === c.Ann && a.Ben === b.Ann, 'each pair matches');
  assert(new Set([a.Ben, a.Cat, b.Cat]).size === 3, 'and every pair\'s number is different');
  await say(A, 'to both');
  await A.waitForFunction(() => document.querySelector('.msg.me:last-child .status')?.textContent === 'Read', null, { timeout: 8000 });
  await B.click('#panelBtn');
  assert(await B.locator('#snPick .sn-who').count() === 2, 'a picker for whose safety number');
  assert(/3 of 6/.test(await B.textContent('#peoplesTitle')), await B.textContent('#peoplesTitle'));
  await B.click('#panelClose');
});

await test('groups: unsend all mine; only the host can clear the chat for everyone', async () => {
  const { A, B, C } = G3;
  await say(B, 'b-one'); await say(B, 'b-two');
  await C.waitForFunction(() => document.querySelector('.msg.them:last-child .bubble')?.textContent === 'b-two', null, { timeout: 8000 });
  await B.click('#panelBtn'); await B.click('#unsendAllBtn'); await B.click('#dialogOk');
  for (const p of [A, C]) {
    await p.waitForSelector('.sys >> text=Ben unsent all their messages', { timeout: 8000 });
    await p.waitForFunction(() => ![...document.querySelectorAll('.msg.them .bubble')].some((b) => /b-one|b-two|hello from ben/.test(b.textContent)), null, { timeout: 5000 });
  }
  assert(await C.locator('.msg.them .bubble', { hasText: 'hi all' }).count() === 0 && await C.locator('.msg.me .bubble', { hasText: 'hi all' }).count() === 1, 'other people\'s messages untouched');
  assert(await B.isHidden('#clearAllBtn'), 'members don\'t get the button');
  await B.evaluate(() => window.__ghost.session.send({ t: 'clear-all' }));   // a member forging it is ignored
  await C.waitForTimeout(600);
  assert(await C.locator('.msg').count() > 0, 'a member can\'t clear other screens');
  await B.click('#panelClose');
  await A.click('#panelBtn'); await A.click('#clearAllBtn'); await A.click('#dialogOk');
  for (const p of [B, C]) {
    await p.waitForSelector('.sys >> text=cleared the chat for everyone', { timeout: 8000 });
    await p.waitForFunction(() => document.querySelectorAll('.msg').length === 0, null, { timeout: 5000 });
  }
  assert(await A.locator('.msg').count() === 0, 'host\'s screen cleared too');
  await A.click('#panelClose');
});

await test('groups: a member reusing someone else\'s message ID can\'t hide, replace or edit their message', async () => {
  const { A, B, C } = G3;
  const mid = 'abcdef0123456789';
  const has = (p, t) => p.waitForFunction((x) => [...document.querySelectorAll('.msg.them .bubble span:not(.quote)')].some((b) => b.textContent === x), t, { timeout: 8000 });
  const gone = (p, t) => p.waitForFunction((x) => ![...document.querySelectorAll('.msg.them .bubble span:not(.quote)')].some((b) => b.textContent === x), t, { timeout: 8000 });
  // Cat claims the ID at Ann's first; then Ben's real message with the same ID arrives.
  await C.evaluate((m) => { const s = window.__ghost.session; s.sendTo(s.hostId, { t: 'msg', mid: m, text: 'squatter' }); }, mid);
  await has(A, 'squatter');
  await B.evaluate((m) => window.__ghost.session.send({ t: 'msg', mid: m, text: 'the real one' }), mid);
  await has(A, 'the real one');
  assert(await A.locator('.msg.them .bubble', { hasText: 'squatter' }).count() === 1, 'both shown, each under its own author');
  // An edit naming that ID changes only the sender's own message: Cat's edit hits Cat's.
  await C.evaluate((m) => { const s = window.__ghost.session; s.sendTo(s.hostId, { t: 'edit', target: m, text: 'cat edited' }); }, mid);
  await has(A, 'cat edited');
  await has(A, 'the real one');
  await B.evaluate((m) => window.__ghost.session.send({ t: 'edit', target: m, text: 'the real one, edited' }), mid);
  await has(A, 'the real one, edited');
  await has(A, 'cat edited');
  // Each can unsend only their own.
  await C.evaluate((m) => { const s = window.__ghost.session; s.sendTo(s.hostId, { t: 'unsend', target: m }); }, mid);
  await gone(A, 'cat edited');
  await has(A, 'the real one, edited');
  await B.evaluate((m) => window.__ghost.session.send({ t: 'unsend', target: m }), mid);
  await gone(A, 'the real one, edited');
});

await test('groups: the host decides who may invite, and can remove someone', async () => {
  const { A, B, C } = G3;
  await C.click('#panelBtn');
  assert(await C.isHidden('#qaInvite'), 'invite hidden for members by default');
  await A.click('#panelBtn');
  await A.click('label:has(#optCanInvite)');
  await C.waitForSelector('#qaInvite', { state: 'visible', timeout: 8000 });
  await C.click('#qaInvite');
  await C.waitForSelector('#inviteSheet:not([hidden])');
  assert(/Ann \(the host\) decides/.test(await C.textContent('#invNote')), await C.textContent('#invNote'));
  const catSaw = (await C.textContent('#invCode')).trim();
  assert(catSaw && catSaw === await current(A), 'a member allowed to invite gets the current code');
  await C.click('#inviteSheet [data-close-sheet]');
  await A.click('.pp-row:has-text("Cat") .pp-btn.is-danger');
  await A.click('#dialogOk');
  await C.waitForSelector('.sys.is-bad >> text=The host removed you', { timeout: 10000 });
  await B.waitForSelector('.sys >> text=The host removed Cat', { timeout: 10000 });
  await B.waitForFunction(() => window.__ghost.session.readyIds().length === 1, null, { timeout: 8000 });
  await say(A, 'just us two');
  await B.waitForFunction(() => document.querySelector('.msg.them:last-child .bubble')?.textContent === 'just us two', null, { timeout: 8000 });
  assert(await C.locator('.msg.them .bubble', { hasText: 'just us two' }).count() === 0, 'removed member gets nothing new');
  assert(await current(A) !== catSaw, 'removing someone retires the code they knew');
  // Cat still has the old code: it no longer reaches the room, so Cat can't greet a newcomer as the host.
  const X = await page('Late');
  await join(X, catSaw, 'Late');
  await X.waitForSelector('#connectError:not([hidden])', { timeout: 30000 });
  assert(/isn.t open with this code/.test(await X.textContent('#connectErrorText')), await X.textContent('#connectErrorText'));
  await X.context().close();
  for (const p of [A, B, C]) await p.context().close();
});

await test('privacy preset: Maximum turns on relay + constant-rate, Customize reports a custom mix', async () => {
  const P = await page('Preset');
  await P.click('.home-panel .priv-chip');
  await P.click('label:has(input[value="max"])');
  assert(await P.isChecked('#relayOnly') && await P.isChecked('#shapeInit'), 'max enables both');
  assert(/relay/.test(await P.textContent('#privacyNote')), 'note explains max');
  await P.click('.privacy summary');
  await P.click('label:has(#relayOnly)');
  assert(/Custom: constant-rate traffic/.test(await P.textContent('#privacyNote')), await P.textContent('#privacyNote'));
  assert(await P.isChecked('input[name="privacy"][value="standard"]'), 'falls back to standard radio');
  await P.click('#privDone');
  assert(/Custom/.test(await P.textContent('.home-panel .priv-chip')), 'chip shows the custom level');
  await P.context().close();
});

await test('phone layout: action sheet, swipe-to-reply, session bottom sheet, no sideways scroll', async () => {
  const A = await page('Desk');
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const B = await ctx.newPage();
  B.on('pageerror', (e) => problems.push('Phone: page error: ' + e.message));
  await B.goto(BASE);
  const code = await host(A, 'Desk');
  await join(B, code, 'Phone');
  await B.waitForSelector('#chat.is-on', { timeout: 20000 });
  await say(A, 'swipe me');
  await B.waitForSelector('.msg.them .bubble');
  const bubble = B.locator('.msg.them .bubble').last();
  const box = await bubble.boundingBox();
  // long-press → action sheet
  await bubble.dispatchEvent('touchstart', { touches: [{ identifier: 1, clientX: box.x + 20, clientY: box.y + 10 }] });
  await B.waitForTimeout(650);
  await bubble.dispatchEvent('touchend', { touches: [] });
  assert(await B.locator('#msgMenu.as-sheet:not([hidden])').count() === 1, 'action sheet opened');
  assert(await B.isVisible('#scrim'), 'scrim shown');
  await B.click('#scrim');
  assert(await B.isHidden('#msgMenu'), 'sheet closed by scrim');
  // swipe right → reply
  await B.evaluate(({ x, y }) => {
    const el = [...document.querySelectorAll('.msg.them .bubble')].pop();
    const t = (cx) => new Touch({ identifier: 2, target: el, clientX: cx, clientY: y });
    el.dispatchEvent(new TouchEvent('touchstart', { touches: [t(x)], bubbles: true }));
    for (let i = 1; i <= 8; i++) el.dispatchEvent(new TouchEvent('touchmove', { touches: [t(x + i * 11)], bubbles: true }));
    el.dispatchEvent(new TouchEvent('touchend', { touches: [], bubbles: true }));
  }, { x: box.x + 20, y: box.y + 10 });
  assert(await B.isVisible('#replyBar'), 'swipe opened reply');
  // session sheet
  await B.click('#panelBtn');
  await B.waitForTimeout(450); // sheet slide-in
  const pb = await B.locator('#panel').boundingBox();
  assert(pb.y > 60 && Math.abs(pb.y + pb.height - 844) < 2, `panel docks to the bottom as a sheet (${pb.y}+${pb.height})`);
  assert(await B.isVisible('#panicSheetBtn'), 'panic lives in the sheet on phones');
  await B.click('#pane-root [data-go="sn"]');
  await B.click('#markVerified', { timeout: 3000 });   // controls inside the sheet must be tappable above the scrim
  assert(await B.locator('#verifyChip.is-verified').count() === 1, 'sheet controls work');
  await B.click('#panelClose');
  // Panic sits in the phone header, but a tap only hints: wiping needs a short hold.
  assert(await B.isVisible('#panicBtn'), 'panic button in the phone header');
  await B.tap('#panicBtn');
  await B.waitForTimeout(250);
  assert(await B.locator('#chat.is-on').count() === 1, 'a tap does not wipe');
  assert((await B.textContent('#toast')).includes('Hold'), 'tap explains hold-to-wipe');
  const overflow = await B.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  assert(!overflow, 'no horizontal overflow');
  await A.context().close(); await ctx.close();
});

await test('phones: home, join, room and chat screens fit without scrolling or sideways overflow', async () => {
  const fits = (p) => p.evaluate(() => {
    const scr = document.querySelector('.screen.is-on');
    scr.scrollTop = 99999; const moved = scr.scrollTop; scr.scrollTop = 0;
    window.scrollTo(0, 99999); const win = window.scrollY; window.scrollTo(0, 0);
    return { id: scr.id, moved, win, wide: document.documentElement.scrollWidth > innerWidth };
  });
  const check = async (p, what) => { const r = await fits(p); assert(!r.moved && !r.win && !r.wide, `${what} (${r.id}) scrolls: ${JSON.stringify(r)}`); };
  for (const vp of [{ width: 360, height: 640 }, { width: 390, height: 664 }]) {
    const A = await page('Phone A', vp), B = await page('Phone B', vp);
    await check(A, 'home');
    await setName(A, 'Lol');   // a short name must not shrink the buttons
    const [cw, jw, vw] = await A.evaluate(() => [document.getElementById('createBtn').offsetWidth, document.getElementById('openJoinBtn').offsetWidth, innerWidth]);
    assert(cw === jw && cw >= vw - 48, `home buttons shrank with a short name: ${cw}/${jw} of ${vw}`);
    const code = await host(A, 'Ana');
    await check(A, 'room screen');
    await B.goto(BASE + '#' + code.replace(/\s+/g, '-'));
    await B.waitForSelector('#joinScreen.is-on');
    await check(B, 'join screen');
    await B.click('#joinBtn');
    await A.waitForSelector('#chat.is-on', { timeout: 20000 }); await B.waitForSelector('#chat.is-on', { timeout: 20000 });
    await say(A, 'hello phone ' + 'x'.repeat(300));
    await B.focus('#input'); await B.fill('#input', 'typing');
    await check(B, 'chat while typing');
    await A.context().close(); await B.context().close();
  }
});

await test('colour themes: every theme applies, Auto follows the device, nothing is stored', async () => {
  const P = await page('Themes');
  assert(!(await P.evaluate(() => document.documentElement.dataset.theme)), 'starts on Auto');
  await P.click('#themeBtn');
  await P.waitForSelector('#themeSheet:not([hidden])');
  const ids = await P.$$eval('#themeSheet [data-theme-picker] button', (bs) => bs.map((b) => b.dataset.t));
  assert(ids.length === 11 && ids[0] === 'auto', 'eleven choices: ' + ids.join(','));
  const seen = new Set();
  for (const id of ids.slice(1)) {
    await P.click(`#themeSheet [data-theme-picker] button[data-t="${id}"]`);
    const r = await P.evaluate(() => ({ t: document.documentElement.dataset.theme, bg: getComputedStyle(document.body).backgroundColor, meta: document.querySelector('meta[name="theme-color"]').content, on: document.querySelector('#themeSheet [aria-checked="true"]').dataset.t }));
    assert(r.t === id && r.on === id, 'applied ' + id);
    assert(r.meta && r.meta.startsWith('#'), 'browser bar colour follows ' + id);
    seen.add(r.bg);
  }
  assert(seen.size === 10, 'each theme has its own background: ' + seen.size);
  await P.click('#themeSheet [data-theme-picker] button[data-t="auto"]');
  assert(!(await P.evaluate(() => document.documentElement.dataset.theme)), 'back to Auto');
  // Text style: separate from colour; Auto follows the theme; theme names fit their tiles.
  await P.click('#themeSheet [data-theme-picker] button[data-t="daylight"]');
  assert(await P.evaluate(() => document.documentElement.dataset.type) === 'clean', 'Auto text follows Daylight');
  for (const ty of ['terminal', 'clean', 'mono']) {
    await P.click(`#themeSheet [data-type-picker] button[data-ty="${ty}"]`);
    const got = await P.evaluate(() => document.documentElement.dataset.type || 'terminal');
    assert(got === ty, 'text style ' + ty + ' → ' + got);
    const spill = await P.$$eval('#themeSheet .th-name', (ns) => ns.filter((n) => n.scrollWidth > n.clientWidth + 1).map((n) => n.textContent));
    assert(!spill.length, 'theme names spill out in ' + ty + ': ' + spill.join(','));
  }
  await P.click('#themeSheet [data-type-picker] button[data-ty="auto"]');
  await P.click('#themeSheet [data-theme-picker] button[data-t="auto"]');
  const stored = await P.evaluate(() => ({ ls: localStorage.length, ss: sessionStorage.length, ck: document.cookie }));
  assert(stored.ls === 0 && stored.ss === 0 && !stored.ck, 'nothing stored: ' + JSON.stringify(stored));
  await P.context().close();
});

await test('ghosts in chat: a doodle replays, "opens later" stays shut until its time, a hold-to-view photo is seen once', async () => {
  const { A, B } = await pair('Gina', 'Hal');
  // doodle
  await A.click('#ghostBtn'); await A.click('#ghmDoodle');
  const box = await A.locator('#chatPad').boundingBox();
  await A.mouse.move(box.x + 60, box.y + 80); await A.mouse.down();
  for (let i = 0; i < 25; i++) await A.mouse.move(box.x + 60 + i * 12, box.y + 80 + Math.sin(i / 4) * 50);
  await A.mouse.up();
  await A.click('#doodleSend');
  await B.waitForSelector('.msg.them .gx canvas', { timeout: 8000 });
  await B.waitForSelector('.msg.them .gx-replay:not([hidden])', { timeout: 10000 });
  // opens later: delivered, but the text isn't on the page until the time comes
  await A.click('#ghostBtn'); await A.click('#ghmLater');
  await A.fill('#laterText', 'Look under your desk');
  await A.click('#laterWhen [data-v="60"]'); await A.click('#laterSend');
  await B.waitForSelector('.msg.them .gx-lock', { timeout: 8000 });
  assert(!(await B.content()).includes('Look under your desk'), 'the text stays hidden until its time');
  await B.evaluate(() => { const now = Date.now.bind(Date); Date.now = () => now() + 61_000; });
  await B.waitForFunction(() => [...document.querySelectorAll('.msg.them .gx-text')].some((e) => e.textContent === 'Look under your desk'), null, { timeout: 6000 });
  // hold to view: re-encoded (no metadata), visible only while held, then gone; the sender is told
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await A.setInputFiles('#ghostPhotoIn', { name: 'beach.png', mimeType: 'image/png', buffer: png });
  await A.waitForSelector('#holdSheet:not([hidden])');
  await A.click('#holdSecs [data-v="3"]'); await A.click('#holdSend');
  const hold = B.locator('.msg.them .gh-hold');
  await hold.waitFor({ timeout: 15000 });
  await hold.scrollIntoViewIfNeeded();
  assert(!(await hold.evaluate((e) => e.classList.contains('is-on'))), 'blurred until held');
  const hb = await hold.boundingBox();
  await B.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2); await B.mouse.down();
  await B.waitForTimeout(3600); await B.mouse.up();
  await B.waitForSelector('.msg.them .gx-gone', { timeout: 3000 });
  await A.waitForFunction(() => [...document.querySelectorAll('.msg.me .gx-st')].some((e) => /Viewed/.test(e.textContent)), null, { timeout: 6000 });
  await A.context().close(); await B.context().close();
});

await test('ghost links: a meme and a doodle open once; an "opens later" link waits for its time', async () => {
  const S = await page('Sender', { width: 390, height: 844 }), R = await page('Reader');
  await S.click('#dropBtn');
  await S.click('#ghKinds [data-k="meme"]');
  await S.fill('#ghTop', 'top line'); await S.fill('#ghBottom', 'bottom line');
  await S.click('#dropCreate');
  await S.waitForSelector('#dropDone:not([hidden])', { timeout: 10000 });
  assert(await S.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll on a phone');
  const memeLink = (await S.textContent('#dropLink')).trim();
  await R.goto(memeLink); await R.click('#dropReveal');
  await R.waitForSelector('#ghStage .gh-frame img', { timeout: 10000 });
  assert(await R.textContent('#dropShownTitle') === 'A meme for you', 'shown as a meme');
  assert(await R.isHidden('#dropFileCard'), 'the picture is shown, not offered as a file');
  // doodle
  await S.click('#dropAnother'); await S.click('#ghKinds [data-k="doodle"]');
  const box = await S.locator('#ghPad').boundingBox();
  await S.mouse.move(box.x + 40, box.y + 40); await S.mouse.down();
  for (let i = 0; i < 15; i++) await S.mouse.move(box.x + 40 + i * 14, box.y + 40 + i * 6);
  await S.mouse.up();
  await S.click('#dropCreate');
  await S.waitForSelector('#dropDone:not([hidden])', { timeout: 10000 });
  await R.goto((await S.textContent('#dropLink')).trim()); await R.click('#dropReveal');
  await R.waitForSelector('#ghReplay:not([hidden])', { timeout: 12000 });
  // opens later: the time is in the link; the button waits
  await S.click('#dropAnother'); await S.click('#ghKinds [data-k="later"]');
  await S.fill('#ghLater', 'Happy birthday');
  await S.click('#dropCreate');
  await S.waitForSelector('#dropDone:not([hidden])', { timeout: 10000 });
  const later = (await S.textContent('#dropLink')).trim();
  assert(/#drop-[A-Za-z0-9_-]{43}\.[0-9a-z]+$/.test(later), 'the opening time rides in the fragment');
  await R.goto(later);
  await R.waitForSelector('#ghLockBox:not([hidden])');
  assert(await R.isDisabled('#dropReveal'), 'can\'t be opened before its time');
  await S.context().close(); await R.context().close();
});

// ───────────────────────────── report ─────────────────────────────
await browser.close();
for (const p of procs) p.kill();
const unexpected = problems.filter((p) => !/protocol violation/.test(p) && !/connect(?:ing)? to 'blob:|cannot load blob:/i.test(p) && !/page error: framed/.test(p));
console.log(`\n${passed} passed, ${failed} failed`);
if (unexpected.length) { console.log('\nBrowser problems:'); for (const p of [...new Set(unexpected)]) console.log('  ' + p); }
process.exit(failed || unexpected.length ? 1 : 0);
