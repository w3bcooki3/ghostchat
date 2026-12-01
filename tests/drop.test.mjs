// One-time notes: the browser side (js/drop.js) and the Durable Object that holds them
// (relay/drop.js), wired together through the real Worker routing, with the Cloudflare
// storage API stood in for. The browser tests open a note in real browsers too.
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.WebSocketRequestResponsePair ??= class { constructor(a, b) { this.a = a; this.b = b; } };
const D = await import('../js/drop.js');
const { Drop } = await import('../relay/drop.js');
const { default: worker } = await import('../relay/ws-relay.js');

function makeStorage() {
  const kv = new Map();
  const st = {
    kv, alarm: null,
    async get(k) { return Array.isArray(k) ? new Map(k.filter((x) => kv.has(x)).map((x) => [x, structuredClone(kv.get(x))])) : structuredClone(kv.get(k)); },
    async put(k, v) { if (typeof k === 'object') for (const [a, b] of Object.entries(k)) kv.set(a, structuredClone(b)); else kv.set(k, structuredClone(v)); },
    async delete(k) { return kv.delete(k); },
    async deleteAll() { kv.clear(); },
    async getAlarm() { return st.alarm; },
    async setAlarm(t) { st.alarm = t; },
    async deleteAlarm() { st.alarm = null; },
  };
  return st;
}
/** A Worker env whose DROPS namespace keeps one Drop object per note, like Cloudflare. */
function makeEnv(extra = {}) {
  const objs = new Map();
  return {
    objs,
    ALLOWED_ORIGINS: 'https://me.github.io,null',
    DROPS: { idFromName: (n) => n, get: (n) => { if (!objs.has(n)) objs.set(n, new Drop({ storage: makeStorage() })); return objs.get(n); } },
    ...extra,
  };
}
/** fetch() that goes straight into the Worker, as a browser on the allowed site would. */
function fetchVia(env, origin = 'https://me.github.io') {
  return (url, init = {}) => worker.fetch(new Request(url, { ...init, headers: { Origin: origin, 'CF-Connecting-IP': '198.51.100.7' } }), env);
}
const SERVER = 'https://relay.example';
const realFetch = globalThis.fetch;
const withFetch = async (f, fn) => { globalThis.fetch = f; try { return await fn(); } finally { globalThis.fetch = realFetch; } };
const bytes = (n, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 255);

test('pack/unpack: text and a file survive; sizes are rounded to fixed steps', () => {
  const f = { name: 'plan.pdf', bytes: bytes(5000) };
  const p = D.pack({ text: 'hello\nworld', file: f });
  assert.equal(p.length + 28, 16384, 'padded to the 16 KB step');
  const u = D.unpack(p);
  assert.equal(u.text, 'hello\nworld');
  assert.equal(u.file.name, 'plan.pdf'); assert.deepEqual(u.file.bytes, f.bytes);
  assert.equal(D.pack({ text: 'x' }).length + 28, 1024);
  assert.equal(D.pack({ text: 'y'.repeat(8000) }).length + 28, 16384);
  assert.equal(D.unpack(D.pack({ text: 'only text' })).file, null);
  assert.throws(() => D.pack({ text: '   ' }), /empty/);
  assert.throws(() => D.pack({ text: 'z'.repeat(8001) }), /too-long/);
  assert.throws(() => D.pack({ text: '', file: { name: 'big', bytes: new Uint8Array(D.DROP_MAX_FILE + 1) } }), /too-big/);
  const max = D.pack({ text: 'z'.repeat(8000), file: { name: 'n'.repeat(255), bytes: new Uint8Array(D.DROP_MAX_FILE) } });
  assert.equal(max.length + 28, 2097152, 'the largest note fits the 2 MB step');
});

test('unpack refuses damaged layouts', () => {
  const p = D.pack({ text: 'hi', file: { name: 'a', bytes: bytes(10) } });
  const lie = p.slice(); new DataView(lie.buffer).setUint32(0, 999999);
  assert.throws(() => D.unpack(lie), /damaged/);
  assert.throws(() => D.unpack(new Uint8Array(3)), /damaged/);
  const junk = new Uint8Array(64); new DataView(junk.buffer).setUint32(0, 10); junk.set(new TextEncoder().encode('not json!!'), 4);
  assert.throws(() => D.unpack(junk), /damaged/);
});

test('links: the key is in the fragment only, and malformed fragments are ignored', async () => {
  const K = crypto.getRandomValues(new Uint8Array(32));
  const link = D.linkFor('https://me.github.io/ghostchat/?x=1#old', K);
  assert.match(link, /^https:\/\/me\.github\.io\/ghostchat\/\?x=1#drop-[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(D.keyFromHash(new URL(link).hash), K);
  for (const h of ['', '#drop-', '#drop-abc', '#drop-' + 'A'.repeat(44), '#ABCDE-FGHJK-MNPQR-STUVW', '#drop-' + '+'.repeat(43)]) assert.equal(D.keyFromHash(h), null, h);
  // The stored name and the delete token come from the key, but reveal nothing about it.
  const a = await D.deriveDrop(K), b = await D.deriveDrop(K);
  assert.equal(a.id, b.id); assert.match(a.id, /^[0-9a-f]{32}$/);
  assert.notEqual(a.id, Buffer.from(K).toString('hex').slice(0, 32));
});

test('sealing: a different key, a moved note or one flipped bit is refused', async () => {
  const K = crypto.getRandomValues(new Uint8Array(32));
  const d = await D.deriveDrop(K);
  const sealed = await D.seal(d, D.pack({ text: 'secret' }));
  assert.equal(D.unpack(await D.unseal(d, sealed)).text, 'secret');
  const other = await D.deriveDrop(crypto.getRandomValues(new Uint8Array(32)));
  await assert.rejects(D.unseal(other, sealed), /damaged/);
  await assert.rejects(D.unseal({ ...d, id: other.id }, sealed), /damaged/, 'bound to its own name');
  const flip = sealed.slice(); flip[40] ^= 1;
  await assert.rejects(D.unseal(d, flip), /damaged/);
});

test('end to end: create, open once, then "already opened"; the server never holds the text', async () => {
  const env = makeEnv();
  await withFetch(fetchVia(env), async () => {
    const file = { name: 'keys.txt', bytes: bytes(300000, 7) };
    const made = await D.createDrop({ text: 'door code 4417', file, ttl: 3600, base: 'https://me.github.io/ghostchat/' }, SERVER);
    const K = D.keyFromHash(new URL(made.link).hash);
    // What the server holds: sealed bytes only.
    const obj = env.objs.get(made.id);
    const stored = [...obj.state.storage.kv.entries()];
    const blob = Buffer.concat(stored.filter(([k]) => k.startsWith('c')).map(([, v]) => Buffer.from(v)));
    assert.equal(blob.length, 1048576, 'padded to the 1 MB step');
    assert.ok(!blob.includes(Buffer.from('door code')), 'no plaintext on the server');
    assert.ok(!JSON.stringify(stored).includes(Buffer.from(K).toString('hex')), 'no key on the server');
    assert.ok(obj.state.storage.alarm > Date.now() + 3500e3, 'expiry armed');
    const note = await D.takeDrop(K, SERVER);
    assert.equal(note.text, 'door code 4417');
    assert.deepEqual(note.file.bytes, file.bytes);
    await assert.rejects(D.takeDrop(K, SERVER), (e) => e.code === 'opened');
    assert.deepEqual([...obj.state.storage.kv.keys()], ['gone'], 'only the "opened" marker is left');
  });
});

test('two opens at the same moment: exactly one gets the note', async () => {
  const env = makeEnv();
  await withFetch(fetchVia(env), async () => {
    const made = await D.createDrop({ text: 'once', ttl: 3600, base: 'https://x/' }, SERVER);
    const K = D.keyFromHash(new URL(made.link).hash);
    const r = await Promise.allSettled([D.takeDrop(K, SERVER), D.takeDrop(K, SERVER), D.takeDrop(K, SERVER)]);
    assert.equal(r.filter((x) => x.status === 'fulfilled').length, 1);
    assert.ok(r.filter((x) => x.status === 'rejected').every((x) => ['opened', 'network'].includes(x.reason.code)), 'the others are told it was opened, or to try again');
  });
});

test('an opened note can\'t be replaced: its name stays taken until it would have expired', async () => {
  const env = makeEnv();
  await withFetch(fetchVia(env), async () => {
    const made = await D.createDrop({ text: 'real', ttl: 3600, base: 'https://x/' }, SERVER);
    const K = D.keyFromHash(new URL(made.link).hash);
    await D.takeDrop(K, SERVER);
    // Someone who had the link tries to put a different note back under the same name.
    const d = await D.deriveDrop(K);
    const body = await D.seal(d, D.pack({ text: 'fake' }));
    const r = await fetch(`${SERVER}/d/${d.id}?ttl=3600&del=${'0'.repeat(64)}`, { method: 'POST', body });
    assert.equal(r.status, 409);
    await assert.rejects(D.takeDrop(K, SERVER), (e) => e.code === 'opened', 'the real recipient learns it was opened');
  });
});

test('delete: only with the token, leaves a "deleted" marker', async () => {
  const env = makeEnv();
  await withFetch(fetchVia(env), async () => {
    const made = await D.createDrop({ text: 'oops', ttl: 86400, base: 'https://x/' }, SERVER);
    await assert.rejects(D.deleteDrop(made.id, new Uint8Array(32), SERVER), (e) => e.code === 'forbidden');
    assert.equal(await D.deleteDrop(made.id, made.del, SERVER), true);
    assert.equal(await D.deleteDrop(made.id, made.del, SERVER), false);
    await assert.rejects(D.takeDrop(D.keyFromHash(new URL(made.link).hash), SERVER), (e) => e.code === 'deleted');
  });
});

test('expiry: the alarm deletes the note and the marker', async () => {
  const env = makeEnv();
  await withFetch(fetchVia(env), async () => {
    const made = await D.createDrop({ text: 'later', ttl: 3600, base: 'https://x/' }, SERVER);
    const obj = env.objs.get(made.id);
    const meta = obj.state.storage.kv.get('meta'); meta.exp = Date.now() - 1; obj.state.storage.kv.set('meta', meta);
    await assert.rejects(D.takeDrop(D.keyFromHash(new URL(made.link).hash), SERVER), (e) => e.code === 'gone');
    assert.equal(obj.state.storage.kv.size, 0);
    // An alarm that fires early (before expiry) re-arms instead of deleting.
    const m2 = await D.createDrop({ text: 'early', ttl: 3600, base: 'https://x/' }, SERVER);
    const o2 = env.objs.get(m2.id);
    o2.state.storage.alarm = null;
    await o2.alarm();
    assert.ok(o2.state.storage.kv.has('meta') && o2.state.storage.alarm > Date.now());
    const marker = await D.createDrop({ text: 'read', ttl: 3600, base: 'https://x/' }, SERVER);
    await D.takeDrop(D.keyFromHash(new URL(marker.link).hash), SERVER);
    await env.objs.get(marker.id).alarm();
    assert.equal(env.objs.get(marker.id).state.storage.kv.size, 0, 'the "opened" marker goes at expiry too');
  });
});

test('server limits: size, size steps, expiry choices, methods, origins, per-address rate', async () => {
  const calls = [];
  const env = makeEnv({ DROP_RATE: { async limit({ key }) { calls.push(key); return { success: calls.length <= 2 }; } } });
  const f = fetchVia(env);
  const id = 'a'.repeat(32), del = 'b'.repeat(64);
  const post = (path, body, fx = f) => fx(SERVER + path, { method: 'POST', body });
  // Creating is limited per address; opening and deleting aren't.
  const st = [];
  for (let i = 0; i < 3; i++) st.push((await post(`/d/${'c'.repeat(32)}?ttl=3600&del=${del}`, new Uint8Array(1024))).status);
  assert.deepEqual(st, [201, 409, 429]);
  assert.deepEqual(calls, ['drop:198.51.100.7', 'drop:198.51.100.7', 'drop:198.51.100.7']);
  assert.equal((await post(`/d/${'c'.repeat(32)}/take`, null)).status, 200);
  assert.equal(calls.length, 3);
  const env2 = makeEnv();
  const f2 = fetchVia(env2);
  assert.equal((await post(`/d/${id}?ttl=3600&del=${del}`, new Uint8Array(2097153), f2)).status, 413);
  assert.equal((await post(`/d/${id}?ttl=3600&del=${del}`, new Uint8Array(100), f2)).status, 400, 'smaller than the smallest step');
  for (const t of ['60', '604800', 'x']) assert.equal((await post(`/d/${'c'.repeat(32)}?ttl=${t}&del=${del}`, new Uint8Array(1024), f2)).status, 400, t);
  assert.equal((await post(`/d/${'c'.repeat(32)}?ttl=3600&del=xyz`, new Uint8Array(1024), f2)).status, 400);
  assert.equal((await f2(`${SERVER}/d/${id}/take`, { method: 'GET' })).status, 405);
  assert.equal((await post(`/d/${'C'.repeat(32)}/take`, null, f2)).status, 404, 'names are lowercase hex');
  assert.equal((await post(`/d/${id}/peek`, null, f2)).status, 404);
  assert.equal((await post(`/d/${id}/take`, null, fetchVia(env2, 'https://evil.example'))).status, 403);
  const fromDisk = await post(`/d/${id}/take`, null, fetchVia(env2, 'null'));
  assert.equal(fromDisk.status, 404, 'a copy opened from disk may use it');
  assert.equal(fromDisk.headers.get('access-control-allow-origin'), 'null');
  const ok = await post(`/d/${id}?ttl=3600&del=${del}`, new Uint8Array(1024), f2);
  assert.equal(ok.status, 201);
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://me.github.io');
  assert.equal((await post(`/d/${id}?ttl=3600&del=${del}`, new Uint8Array(1024), f2)).status, 409, 'no overwriting');
  const noDrops = makeEnv(); delete noDrops.DROPS;
  assert.equal((await post(`/d/${id}/take`, null, fetchVia(noDrops))).status, 404, 'an older deploy without notes says so');
});

test('passphrase: the link alone opens nothing; wrong guesses don\'t burn it; it opens with the right one', async () => {
  const env = makeEnv();
  await withFetch(fetchVia(env), async () => {
    const made = await D.createDrop({ text: 'vault 9', ttl: 3600, base: 'https://x/', pass: 'blue heron' }, SERVER);
    assert.match(made.link, /#drop-p-[A-Za-z0-9_-]{43}$/, 'the link says a passphrase is needed');
    const { K, needsPass } = D.parseDropLink(new URL(made.link).hash);
    assert.equal(needsPass, true);
    // Without the passphrase, or with a wrong one: refused, and the note stays.
    await assert.rejects(D.takeDrop(K, SERVER), (e) => e.code === 'wrong-pass' && e.left === 4);
    await assert.rejects(D.takeDrop(K, SERVER, 'blue herring'), (e) => e.code === 'wrong-pass' && e.left === 3);
    assert.ok(env.objs.get(made.id).state.storage.kv.has('meta'), 'still there');
    // The passphrase is normalised (NFKC), so the same words typed on another keyboard match.
    const note = await D.takeDrop(K, SERVER, 'blue heron');
    assert.equal(note.text, 'vault 9');
    await assert.rejects(D.takeDrop(K, SERVER, 'blue heron'), (e) => e.code === 'opened');
  });
});

test('passphrase: the key itself depends on it (the server\'s check isn\'t the only lock)', async () => {
  const K = crypto.getRandomValues(new Uint8Array(32));
  const right = await D.deriveDrop(K, 'correct horse');
  const wrong = await D.deriveDrop(K, 'correct house');
  const none = await D.deriveDrop(K);
  assert.equal(right.id, none.id, 'same storage name, so the link finds it');
  const sealed = await D.seal(right, D.pack({ text: 'x' }));
  await assert.rejects(D.unseal(wrong, sealed), /damaged/);
  await assert.rejects(D.unseal(none, sealed), /damaged/);
  assert.equal(D.unpack(await D.unseal(right, sealed)).text, 'x');
  assert.notDeepEqual(right.auth, wrong.auth);
  assert.deepEqual((await D.deriveDrop(K, 'ﬁsh')).auth, (await D.deriveDrop(K, 'fish')).auth, 'NFKC: a ligature and plain letters are the same passphrase');
});

test('passphrase: the fifth wrong guess destroys the note, and everyone is told why', async () => {
  const env = makeEnv();
  await withFetch(fetchVia(env), async () => {
    const made = await D.createDrop({ text: 'gone soon', ttl: 3600, base: 'https://x/', pass: 'right' }, SERVER);
    const K = D.keyFromHash(new URL(made.link).hash);
    const left = [];
    for (let i = 0; i < 4; i++) await D.takeDrop(K, SERVER, 'nope' + i).catch((e) => left.push(e.left));
    assert.deepEqual(left, [4, 3, 2, 1]);
    await assert.rejects(D.takeDrop(K, SERVER, 'nope4'), (e) => e.code === 'locked');
    await assert.rejects(D.takeDrop(K, SERVER, 'right'), (e) => e.code === 'locked', 'even the right passphrase is too late');
    assert.deepEqual(await D.dropStatus(made.id, made.del, SERVER).then((s) => s.state), 'locked');
    await assert.rejects(D.createDrop({ text: 'x', ttl: 3600, base: 'https://x/', pass: 'abc' }, SERVER), (e) => e.code === 'short-pass');
  });
});

test('status: only the sender (delete token) learns whether and when a note was opened', async () => {
  const env = makeEnv();
  await withFetch(fetchVia(env), async () => {
    const made = await D.createDrop({ text: 'tell me', ttl: 3600, base: 'https://x/' }, SERVER);
    assert.deepEqual(await D.dropStatus(made.id, made.del, SERVER), { state: 'waiting' });
    await assert.rejects(D.dropStatus(made.id, new Uint8Array(32), SERVER), (e) => e.code === 'forbidden');
    const before = Date.now();
    await D.takeDrop(D.keyFromHash(new URL(made.link).hash), SERVER);
    const s = await D.dropStatus(made.id, made.del, SERVER);
    assert.equal(s.state, 'opened'); assert.ok(s.at >= before && s.at <= Date.now());
    await assert.rejects(D.dropStatus(made.id, new Uint8Array(32), SERVER), (e) => e.code === 'forbidden', 'even after opening');
    const m2 = await D.createDrop({ text: 'nope', ttl: 3600, base: 'https://x/' }, SERVER);
    await D.deleteDrop(m2.id, m2.del, SERVER);
    assert.equal((await D.dropStatus(m2.id, m2.del, SERVER)).state, 'deleted');
    assert.deepEqual(await D.dropStatus('f'.repeat(32), made.del, SERVER), { state: 'gone' });
  });
});

test('check links: carry the name and delete token (never the key), and round-trip', async () => {
  const K = crypto.getRandomValues(new Uint8Array(32));
  const d = await D.deriveDrop(K);
  const link = D.checkLinkFor('https://me.github.io/ghostchat/#x', d.id, d.del);
  assert.match(link, /#drop-s-[A-Za-z0-9_-]{64}$/);
  const c = D.parseCheckLink(new URL(link).hash);
  assert.equal(c.id, d.id); assert.deepEqual(c.del, d.del);
  assert.equal(D.parseDropLink(new URL(link).hash), null, 'a check link is not a note link');
  assert.equal(D.parseCheckLink('#drop-' + 'A'.repeat(43)), null);
  assert.ok(!link.includes(Buffer.from(K).toString('base64url')), 'the key is not in it');
});

test('open token: knowing only a note\'s name (from a check link) can neither open it nor burn it', async () => {
  const env = makeEnv();
  await withFetch(fetchVia(env), async () => {
    for (const pass of [null, 'harbour lights']) {
      const made = await D.createDrop({ text: 'meet at nine', ttl: 3600, base: 'https://me.github.io/', pass }, SERVER);
      const take = (body) => worker.fetch(new Request(`${SERVER}/d/${made.id}/take`, { method: 'POST', body, headers: { Origin: 'https://me.github.io', 'CF-Connecting-IP': '198.51.100.7' } }), env);
      // what the old server accepted: nothing, or a guessed passphrase token
      for (let i = 0; i < 6; i++) {
        const r = await take(i % 2 ? '' : 'ab'.repeat(32));
        assert.equal(r.status, 403, 'refused without the link');
        assert.equal((await r.text()).trim(), 'forbidden');
      }
      assert.deepEqual(await D.dropStatus(made.id, made.del, SERVER), { state: 'waiting' }, 'still there, nothing counted');
      const link = D.parseDropLink(new URL(made.link).hash);
      const got = await D.takeDrop(link.K, SERVER, pass);
      assert.equal(got.text, 'meet at nine', 'the real link still opens it');
    }
  });
});

test('open token: a note made by an older client (no open token) still opens as before', async () => {
  const env = makeEnv();
  await withFetch(fetchVia(env), async () => {
    const K = crypto.getRandomValues(new Uint8Array(32));
    const d = await D.deriveDrop(K, null);
    const sealed = await D.seal(d, D.pack({ text: 'from an old page' }));
    const r = await fetch(`${SERVER}/d/${d.id}?ttl=3600&del=${await D.delHash(d.del)}`, { method: 'POST', body: sealed });
    assert.equal(r.status, 201);
    assert.equal((await D.takeDrop(K, SERVER)).text, 'from an old page');
  });
});

test('bodies are read with a cap: an upload or a token sent without a length can\'t be read whole into memory', async () => {
  const env = makeEnv();
  const stream = (total) => new ReadableStream({ pull(c) { if (total <= 0) return c.close(); const n = Math.min(65536, total); total -= n; c.enqueue(new Uint8Array(n)); } });
  const req = (path, total) => worker.fetch(new Request(`${SERVER}${path}`, { method: 'POST', body: stream(total), duplex: 'half', headers: { Origin: 'https://me.github.io', 'CF-Connecting-IP': '198.51.100.9' } }), env);
  const id = 'ab'.repeat(16);
  assert.equal((await req(`/d/${id}?ttl=3600&del=${'cd'.repeat(32)}`, 2097152 + 1)).status, 413, 'an upload one byte over 2 MB');
  assert.equal((await req(`/d/${id}?ttl=3600&del=${'cd'.repeat(32)}`, 4096)).status, 201, 'a normal one, streamed');
  assert.equal((await req(`/d/${id}/take`, 10_000_000)).status, 400, 'a 10 MB "token"');
});

test('open token: a new page still opens a passphrase note on a relay from before open tokens', async () => {
  // The old relay: a take body must be empty or one 64-hex token (the passphrase token).
  const env = makeEnv();
  const oldWorker = (url, init = {}) => {
    if (/\/take$/.test(String(url)) && init.body && !/^[0-9a-f]{64}$/.test(String(init.body))) return Promise.resolve(new Response('bad request', { status: 400 }));
    return fetchVia(env)(url, init);
  };
  await withFetch(oldWorker, async () => {
    const made = await D.createDrop({ text: 'old relay', ttl: 3600, base: 'https://me.github.io/', pass: 'four words here' }, SERVER);
    // the old relay ignores the open token at creation: store it as it would have
    const obj = env.objs.get(made.id); const meta = await obj.state.storage.get('meta'); delete meta.open; await obj.state.storage.put('meta', meta);
    const link = D.parseDropLink(new URL(made.link).hash);
    assert.equal((await D.takeDrop(link.K, SERVER, 'four words here')).text, 'old relay');
  });
});

test('ghosts: g rides in the sealed header, round-trips as data, and is size-limited', () => {
  const g = { k: 'doodle', s: [[1, 8, 10, 20, 0, 30, 40, 16]], from: { n: 'Lunar Fox', a: '🦊' } };
  const u = D.unpack(D.pack({ text: 'A doodle', g }));
  assert.deepEqual(u.g, g);
  assert.equal(D.unpack(D.pack({ text: 'plain' })).g, null, 'a plain note has no ghost');
  assert.throws(() => D.pack({ text: 'x', g: [1, 2] }), /bad-ghost/);
  assert.throws(() => D.pack({ text: 'x', g: { k: 'doodle', s: 'z'.repeat(70000) } }), /too-long/);
  // A header whose g isn't an object is opened as a plain note.
  const raw = new TextEncoder().encode(JSON.stringify({ v: 1, t: 'hi', g: 'nope' }));
  const pt = new Uint8Array(4 + raw.length); new DataView(pt.buffer).setUint32(0, raw.length); pt.set(raw, 4);
  assert.equal(D.unpack(pt).g, null);
});

test('opens later: the time rides in the link fragment, never to the server; it must fall before expiry', async () => {
  const K = crypto.getRandomValues(new Uint8Array(32));
  const at = Date.UTC(2031, 0, 2, 3, 4, 5);
  const link = D.linkFor('https://me.github.io/ghostchat/', K, false, at);
  assert.match(link, /#drop-[A-Za-z0-9_-]{43}\.[0-9a-z]+$/);
  const p = D.parseDropLink(new URL(link).hash);
  assert.deepEqual(p.K, K); assert.equal(p.at, at); assert.equal(p.needsPass, false);
  assert.equal(D.parseDropLink('#drop-p-' + link.split('#drop-')[1]).needsPass, true);
  assert.equal(D.parseDropLink(new URL(D.linkFor('https://x.example/', K)).hash).at, 0);
  for (const h of ['#drop-' + 'A'.repeat(43) + '.', '#drop-' + 'A'.repeat(43) + '.ZZ', '#drop-' + 'A'.repeat(43) + '.1234567890']) assert.equal(D.parseDropLink(h), null, h);
  const env = makeEnv();
  await withFetch(fetchVia(env), async () => {
    await assert.rejects(D.createDrop({ text: 'x', ttl: 3600, base: 'https://me.github.io/', at: Date.now() + 2 * 3600e3 }, SERVER), (e) => e.code === 'bad-time');
    await assert.rejects(D.createDrop({ text: 'x', ttl: 3600, base: 'https://me.github.io/', at: Date.now() - 1000 }, SERVER), (e) => e.code === 'bad-time');
    const made = await D.createDrop({ text: 'happy birthday', ttl: 86400, base: 'https://me.github.io/', at: Date.now() + 3600e3, g: { k: 'later' } }, SERVER);
    const q = D.parseDropLink(new URL(made.link).hash);
    assert.ok(q.at > Date.now());
    const note = await D.takeDrop(q.K, SERVER);
    assert.equal(note.text, 'happy birthday'); assert.deepEqual(note.g, { k: 'later' });
  });
});
