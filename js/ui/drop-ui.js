// One-time links ("ghosts"): the "Send a ghost" screen and the screen that opens one.
// The crypto and the network calls are in ../drop.js; the ghost kinds (meme, scratch, hold to
// view, doodle, typed text, opens later) are drawn by ./ghost.js; this is only the interface.
//
// The link's key never touches the DOM until the sender's link is shown, and is dropped from
// memory (and the screen) as soon as they leave that screen. A received link's key is taken
// out of the address bar at once and kept only until it's opened or the person leaves.
import { $, h, fmtSize, fmtTime, toast, copy, confirmDialog } from './dom.js';
import { fileRisk, safeFilename, cleanText, sniffImage } from './sanitize.js';
import { fillText } from './links.js';
import { renderQR } from '../fx.js';
import { DROP_URL } from '../config.js';
import { DROP_MAX_TEXT, DROP_MAX_FILE, DROP_TTLS, PASS_MIN, createDrop, takeDrop, deleteDrop, dropStatus, parseDropLink, checkLinkFor, parseCheckLink, DropError } from '../drop.js';
import { KINDS, ICONS, icon, kindName, ART, artThumb, drawMeme, memeFont, canvasBytes, loadPhoto, DoodlePad, inkBar, drawStrokes, replayStrokes,
  scratchCard, holdView, typeIn, FX, COVERS, cleanGhost, headline, fmtCountdown, fmtWhen, PAPER } from './ghost.js';

const SEND_ERR = {
  empty: 'Write something or attach a file first.',
  'too-long': `Notes can be up to ${DROP_MAX_TEXT.toLocaleString()} characters.`,
  'too-big': `Files can be up to ${fmtSize(DROP_MAX_FILE)}.`,
  busy: 'Too many from your network just now. Wait a minute and try again.',
  network: 'Couldn\'t reach the server. Check your connection and try again.',
  unavailable: 'One-time links aren\'t set up on this copy of Ghost Chat.',
  'short-pass': `The passphrase needs at least ${PASS_MIN} characters.`,
  'bad-time': 'Pick a time in the future, within the next three days.',
};
const OPEN_ERR = {
  opened: ['Already opened', 'This has already been opened, so it\'s gone. If that wasn\'t you, someone else had the link: tell the sender.', true],
  deleted: ['Deleted', 'The sender deleted this before it was opened.', false],
  gone: ['Not here', 'It isn\'t on the server. It may have expired, or the link is incomplete.', false],
  damaged: ['Can\'t be read', 'It couldn\'t be decrypted. The link may be incomplete or altered.', true],
  network: ['Couldn\'t connect', 'Couldn\'t reach the server. Nothing was opened, so you can try again.', false],
  unavailable: ['Not available', 'One-time links aren\'t set up on this copy of Ghost Chat.', false],
  locked: ['Destroyed', 'Too many wrong passphrases were tried, so it was destroyed. Ask the sender to make a new one.', true],
};
const STATUS = {
  waiting: () => 'Not opened yet.',
  opened: (at) => `Opened at ${fmtTime(at)}.`,
  deleted: () => 'You deleted it.',
  locked: (at) => `Destroyed at ${fmtTime(at)} after five wrong passphrases.`,
  gone: () => 'It expired without being opened, or the record is gone.',
};

let ctx = null;            // { show, home, me } from app.js
let sent = null;           // the sender's last link: { link, id, del, expiresAt }
let pendingKey = null;     // a received link's { K, needsPass, at }, until it's opened or the person leaves
let attached = null;       // { name, bytes }
let checking = null;       // a check link's { id, del }, while its screen is showing
let ttl = 86400;
let urls = [];
// The ghost being made
const G = { kind: 'note', fx: 'plain', art: 'moon', memeImg: null, cover: 'fog', secs: 5, hold: null, when: '1h', pad: null };
let lockTimer = 0, stopReplay = null;

export const dropsEnabled = () => !!DROP_URL;

function setErr(el, msg) { el.textContent = msg || ''; el.hidden = !msg; }
const track = (u) => { urls.push(u); return u; };

function forgetSent() {
  sent = null;
  $('dropLink').textContent = ''; $('dropStatus').textContent = ''; $('dropQr').replaceChildren(); $('dropQr').hidden = true; $('dropQrBtn').setAttribute('aria-expanded', 'false');
  const c = $('ghSealCv'); c.getContext('2d').clearRect(0, 0, c.width, c.height);
}
function forgetReceived() {
  pendingKey = null; checking = null;
  clearInterval(lockTimer); lockTimer = 0;
  stopReplay?.(); stopReplay = null;
  $('dropOpenPass').value = '';
  $('dropBody').replaceChildren(); $('dropFileCard').replaceChildren(); $('dropFileCard').hidden = true;
  $('ghStage').replaceChildren(); $('ghStage').hidden = true; $('ghFromLine').replaceChildren(); $('ghFromLine').hidden = true;
  for (const u of urls) URL.revokeObjectURL(u);
  urls = [];
}
function resetCompose() {
  $('dropText').value = ''; attached = null; $('dropFile').value = '';
  $('ghSecret').value = ''; $('ghLater').value = ''; $('ghCap').value = '';
  G.hold = null; renderHoldPick(); G.pad?.clear();
  $('dropPassOn').checked = false; $('dropPass').value = ''; $('dropPass').hidden = true;
  renderAttach(); renderCount(); setErr($('dropErr'), '');
  $('dropCompose').hidden = false; $('dropDone').hidden = true;
}

// ── sender ──
function renderCount() {
  const n = $('dropText').value.length;
  $('dropCount').textContent = `${n.toLocaleString()} / ${DROP_MAX_TEXT.toLocaleString()}`;
}
function renderAttach() {
  const box = $('dropFileInfo');
  box.replaceChildren();
  $('dropAttach').hidden = !!attached;
  if (!attached) return;
  const rm = h('button', 'drop-unattach', 'Remove'); rm.type = 'button';
  rm.onclick = () => { attached = null; $('dropFile').value = ''; renderAttach(); $('dropAttach').focus(); };
  box.append(h('span', 'drop-fname', attached.name), h('span', null, ' · ' + fmtSize(attached.bytes.length) + ' · '), rm);
}
function renderTtl() {
  for (const b of $('dropTtl').children) b.setAttribute('aria-checked', String(Number(b.dataset.ttl) === ttl));
}
/** A segmented radio group (the app's .seg) from [value, label] pairs. */
function seg(host, items, get, set) {
  host.replaceChildren();
  for (const [v, label] of items) {
    const b = h('button', null, label);
    b.type = 'button'; b.dataset.v = v; b.setAttribute('role', 'radio');
    b.onclick = () => { set(v); paint(); };
    host.append(b);
  }
  const paint = () => { for (const b of host.children) b.setAttribute('aria-checked', String(b.dataset.v === String(get()))); };
  paint();
  return paint;
}

function setKind(k, focus = false) {
  G.kind = k;
  for (const b of $('ghKinds').children) { const on = b.dataset.k === k; b.setAttribute('aria-checked', String(on)); b.tabIndex = on ? 0 : -1; }
  for (const p of document.querySelectorAll('#dropForm .gh-panel')) p.hidden = p.dataset.k !== k;
  setErr($('dropErr'), '');
  if (k === 'meme') renderMeme();
  if (k === 'later') renderWhen();
  if (focus) ({ note: $('dropText'), scratch: $('ghSecret'), later: $('ghLater'), meme: $('ghTop'), hold: $('ghHoldPick') })[k]?.focus({ preventScroll: true });
}

// meme
async function renderMeme() {
  await memeFont();
  drawMeme($('ghMemeCv'), { art: G.art, img: G.art === 'photo' ? G.memeImg : null, top: $('ghTop').value, bottom: $('ghBottom').value });
}
function buildArts() {
  const host = $('ghArts');
  const tile = (key, label, pic) => {
    const b = h('button', 'gh-art'); b.type = 'button'; b.dataset.v = key; b.setAttribute('role', 'radio');
    const f = h('span', 'gh-art-pic'); f.append(pic);
    b.append(f, h('span', 'gh-art-name', label));
    b.onclick = () => { if (key === 'photo' && !G.memeImg) return $('ghPhoto').click(); G.art = key; paintArts(); renderMeme(); };
    return b;
  };
  for (const [k, [label]] of Object.entries(ART)) host.append(tile(k, label, artThumb(k, 120)));
  host.append(tile('photo', 'Your photo', icon(ICONS.photo)));
}
function paintArts() {
  for (const b of $('ghArts').children) b.setAttribute('aria-checked', String(b.dataset.v === G.art));
  const ph = $('ghArts').querySelector('[data-v="photo"] .gh-art-pic');
  if (G.memeImg && !ph.querySelector('canvas')) { const c = h('canvas'); c.width = c.height = 120; const x = c.getContext('2d'); const s = Math.max(120 / G.memeImg.width, 120 / G.memeImg.height); x.drawImage(G.memeImg, (120 - G.memeImg.width * s) / 2, (120 - G.memeImg.height * s) / 2, G.memeImg.width * s, G.memeImg.height * s); ph.replaceChildren(c); }
}

// hold
function renderHoldPick() {
  const b = $('ghHoldPick');
  b.classList.toggle('has-photo', !!G.hold);
  const old = b.querySelector('.gh-pick-photo'); old?.remove();
  b.querySelector('.gh-pick-empty').hidden = !!G.hold;
  if (!G.hold) { b.setAttribute('aria-label', 'Choose a photo'); return; }
  const wrap = h('span', 'gh-pick-photo');
  const img = h('img'); img.alt = ''; img.src = track(URL.createObjectURL(new Blob([G.hold.bytes], { type: 'image/jpeg' })));
  const tag = h('span', 'gh-pick-tag'); tag.append(icon(ICONS.hold), h('span', null, `Hold to view · ${G.secs} s`));
  wrap.append(img, tag, h('span', 'gh-pick-change', 'Change photo'));
  b.append(wrap); b.setAttribute('aria-label', 'Photo chosen. Choose a different one');
}

// later
const WHEN = [['1h', 'In 1 hour'], ['8h', 'In 8 hours'], ['tmr', 'Tomorrow'], ['pick', 'Pick']];
function laterAt() {
  const now = Date.now();
  if (G.when === '1h') return now + 3600e3;
  if (G.when === '8h') return now + 8 * 3600e3;
  if (G.when === 'tmr') { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); return d.getTime(); }
  const v = new Date($('ghAt').value).getTime();
  return Number.isFinite(v) ? v : 0;
}
const localInput = (t) => { const d = new Date(t); d.setSeconds(0, 0); return new Date(d - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 16); };
/** The shortest expiry that still has it on the server an hour after it opens. */
const ttlFor = (at) => DROP_TTLS.find(([t]) => Date.now() + t * 1000 > at + 3600e3)?.[0] || 0;
function renderWhen() {
  const at = $('ghAt'), note = $('ghWhenNote');
  at.hidden = G.when !== 'pick';
  at.min = localInput(Date.now() + 5 * 6e4); at.max = localInput(Date.now() + 71 * 3600e3);
  if (G.when === 'pick' && !at.value) at.value = localInput(Date.now() + 2 * 3600e3);
  const t = laterAt();
  if (!t || t <= Date.now()) { note.textContent = 'Pick a time in the future.'; return; }
  const need = ttlFor(t);
  if (!need) { note.textContent = 'Pick a time within the next three days.'; return; }
  if (ttl < need) { ttl = need; renderTtl(); }
  note.textContent = `Opens ${fmtWhen(t)}. The app keeps it shut until then, so even with the link it can't be opened early (someone using a modified app could).`;
}

async function onCreate(e) {
  e.preventDefault();
  const btn = $('dropCreate');
  if (btn.disabled) return;
  setErr($('dropErr'), '');
  const k = G.kind, fail = (msg, el) => { setErr($('dropErr'), msg); el?.focus(); };
  let text = '', file = null, g = null, at = 0;
  if (k === 'note') {
    text = cleanText($('dropText').value, DROP_MAX_TEXT); file = attached;
    if (!text.trim() && !attached) return fail(SEND_ERR.empty, $('dropText'));
    g = { k: 'typed', fx: G.fx };
  } else if (k === 'meme') {
    await renderMeme();
    file = { name: 'ghost-meme.jpg', bytes: await canvasBytes($('ghMemeCv'), 'image/jpeg', .9) };
    text = [$('ghTop').value, $('ghBottom').value].map((s) => cleanText(s, 60).trim()).filter(Boolean).join('\n') || 'A meme';
    g = { k: 'meme' };
  } else if (k === 'scratch') {
    text = cleanText($('ghSecret').value, 280);
    if (!text.trim()) return fail('Write the secret that goes under the cover.', $('ghSecret'));
    g = { k: 'scratch', cover: G.cover };
  } else if (k === 'hold') {
    if (!G.hold) return fail('Choose a photo first.', $('ghHoldPick'));
    file = { name: 'ghost-photo.jpg', bytes: G.hold.bytes };
    text = cleanText($('ghCap').value, 80).trim();
    g = { k: 'hold', secs: G.secs, cap: text };
  } else if (k === 'doodle') {
    if (G.pad.isEmpty()) return fail('Draw something first.', $('ghPad'));
    text = 'A doodle. Open it in an up-to-date Ghost Chat to watch it.';
    g = { k: 'doodle', s: G.pad.data() };
  } else if (k === 'later') {
    text = cleanText($('ghLater').value, 2000);
    if (!text.trim()) return fail('Write what they should read later.', $('ghLater'));
    at = laterAt();
    if (!at || at <= Date.now() + 60e3 || !ttlFor(at)) return fail(SEND_ERR['bad-time'], $('ghWhen').querySelector('[aria-checked="true"]'));
    if (Date.now() + ttl * 1000 < at + 3600e3) { ttl = ttlFor(at); renderTtl(); }
    g = { k: 'later' };
  }
  if ($('ghSign').checked) { const me = ctx.me(); g.from = { n: me.name || 'Anonymous ghost', a: me.avatar }; }
  const pass = $('dropPassOn').checked ? $('dropPass').value : null;
  if (pass != null && pass.normalize('NFKC').length < PASS_MIN) return fail(SEND_ERR['short-pass'], $('dropPass'));
  btn.disabled = true; btn.textContent = 'Sealing…';
  try {
    sent = await createDrop({ text, file, ttl, base: location.href, pass, g, at });
    $('dropPass').value = '';
    $('dropPassNote').hidden = !sent.needsPass;
    $('dropLink').textContent = sent.link;
    const left = DROP_TTLS.find(([t]) => t === ttl)[1];
    $('dropExpiry').textContent = at ? `It opens ${fmtWhen(at)}. If nobody opens it, it deletes itself ${left} from now.` : `If nobody opens it, it deletes itself in ${left}.`;
    showSealed({ k, g, at, left, pass: sent.needsPass });
    resetDraft();
    $('dropCopy').focus({ preventScroll: true });
  } catch (err) {
    setErr($('dropErr'), SEND_ERR[err instanceof DropError ? err.code : ''] || 'Something went wrong. Try again.');
  } finally { btn.disabled = false; btn.textContent = 'Seal it and make the link'; }
}
function resetDraft() {
  $('dropText').value = ''; attached = null; $('dropFile').value = ''; renderAttach(); renderCount();
  $('ghSecret').value = ''; $('ghLater').value = ''; $('ghCap').value = ''; G.hold = null; renderHoldPick(); G.pad.clear();
}

/** The sealed screen: a glimpse of what was made, blurred and locked, with the link. */
function showSealed({ k, g, at, left, pass }) {
  const c = $('ghSealCv'), x = c.getContext('2d'), W = c.width;
  x.fillStyle = PAPER; x.fillRect(0, 0, W, W);
  if (k === 'meme') x.drawImage($('ghMemeCv'), 0, 0, W, W);
  else if (k === 'hold' && G.hold) { const p = G.hold.canvas, s = Math.max(W / p.width, W / p.height); x.drawImage(p, (W - p.width * s) / 2, (W - p.height * s) / 2, p.width * s, p.height * s); }
  else if (k === 'doodle') drawStrokes(c, G.pad.strokes);
  else {
    const t = (k === 'note' ? $('dropText').value : k === 'scratch' ? $('ghSecret').value : $('ghLater').value) || '…';
    x.fillStyle = '#111214'; x.font = '600 30px Manrope, system-ui, sans-serif'; x.textBaseline = 'top';
    const words = t.split(/\s+/); let line = '', y = 34;
    for (const w of words) { const tt = line ? line + ' ' + w : w; if (x.measureText(tt).width > W - 56 && line) { x.fillText(line, 28, y); y += 40; line = w; if (y > W - 60) break; } else line = tt; }
    if (y <= W - 60) x.fillText(line, 28, y);
  }
  const label = k === 'note' && g.fx !== 'plain' ? 'Note · ' + FX.find(([f]) => f === g.fx)[1] : kindName(k);
  $('ghSealKind').replaceChildren(icon(ICONS[k] || ICONS.note), h('span', null, label));
  const [title, sub] = headline(k === 'note' && g.fx !== 'plain' ? 'typed' : k, { secs: g.secs, at: at ? fmtWhen(at) : '' });
  $('dropDoneTitle').textContent = title; $('ghSealSub').textContent = sub;
  const facts = $('ghFacts'); facts.replaceChildren();
  const fact = (t, cls) => facts.append(h('li', cls, t));
  fact('Opens once');
  if (at) fact('Locked until ' + fmtWhen(at)); else fact('Gone in ' + left + ' if unopened');
  if (pass) fact('Passphrase', 'is-key');
  fact(g.from ? `From ${g.from.a} ${g.from.n}` : 'Unsigned');
  $('dropCompose').hidden = true; $('dropDone').hidden = false;
  const seal = $('ghSeal');
  seal.classList.remove('is-in', 'is-sealed'); void seal.offsetWidth;
  seal.classList.add('is-in');
  setTimeout(() => seal.classList.add('is-sealed'), matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 520);
  $('ghShare').hidden = typeof navigator.share !== 'function';
}

async function onStatus() {
  if (!sent) return;
  const btn = $('dropStatusBtn'), out = $('dropStatus');
  btn.disabled = true; out.textContent = 'Checking…';
  try { const s = await dropStatus(sent.id, sent.del); out.textContent = STATUS[s.state](s.at); }
  catch { out.textContent = 'Couldn\'t reach the server. Try again.'; }
  finally { btn.disabled = false; }
}

async function onDelete() {
  if (!sent) return;
  const ok = await confirmDialog('Delete it?', 'Nobody will be able to open it, including whoever you sent the link to.', 'Delete', { danger: true });
  if (!ok || !sent) return;
  try {
    const was = await deleteDrop(sent.id, sent.del);
    toast(was ? 'Deleted. The link no longer works.' : 'It was already opened, deleted or expired.');
    forgetSent(); resetCompose(); setKind(G.kind, true);
  } catch { toast('Couldn\'t reach the server. Try again.', true); }
}

// ── recipient ──
function showOpenState(which) {
  $('dropKnock').hidden = which !== 'knock';
  $('dropShown').hidden = which !== 'shown';
  $('dropCheck').hidden = which !== 'check';
}
async function runCheck() {
  if (!checking) return;
  const out = $('dropCheckState');
  out.textContent = 'Checking…'; out.classList.remove('is-warn');
  try {
    const s = await dropStatus(checking.id, checking.del);
    out.textContent = STATUS[s.state](s.at);
    $('dropCheckDelete').hidden = s.state !== 'waiting';
  } catch (err) {
    out.textContent = err instanceof DropError && err.code === 'forbidden' ? 'This check link doesn\'t match anything.' : 'Couldn\'t reach the server. Try again.';
  }
}
async function onCheckDelete() {
  if (!checking) return;
  const ok = await confirmDialog('Delete it?', 'Nobody will be able to open it, including whoever you sent the link to.', 'Delete', { danger: true });
  if (!ok || !checking) return;
  try { await deleteDrop(checking.id, checking.del); } catch { toast('Couldn\'t reach the server. Try again.', true); return; }
  runCheck();
}
/** A link that opens later: count down, and only then allow opening. */
function renderLock() {
  const at = pendingKey?.at || 0, left = at - Date.now(), box = $('ghLockBox'), btn = $('dropReveal');
  if (left <= 0) {
    clearInterval(lockTimer); lockTimer = 0;
    if (!box.hidden) { box.hidden = true; $('dropOpenTitle').textContent = 'Your ghost is ready to open'; btn.disabled = false; }
    return;
  }
  box.hidden = false; btn.disabled = true;
  $('ghLockTime').textContent = fmtCountdown(left);
  $('ghLockAt').textContent = `${fmtWhen(at)}. Keep the link; it opens here then.`;
}
async function onReveal(e) {
  e?.preventDefault();
  if (!pendingKey || $('dropReveal').disabled) return;
  if (pendingKey.at > Date.now()) return renderLock();
  const btn = $('dropReveal');
  let pass = null;
  if (pendingKey.needsPass) {
    pass = $('dropOpenPass').value;
    if (!pass) { setErr($('dropOpenErr'), 'Type the passphrase the sender gave you.'); $('dropOpenPass').focus(); return; }
  }
  btn.disabled = true; btn.textContent = pass != null ? 'Checking…' : 'Opening…';
  setErr($('dropOpenErr'), '');
  try {
    const note = await takeDrop(pendingKey.K, undefined, pass);
    $('dropOpenPass').value = '';
    pendingKey = null;                         // it's gone from the server; the key is useless now
    showOpenState('shown');
    renderNote(note);
    $('dropShownTitle').focus();
  } catch (err) {
    const code = err instanceof DropError ? err.code : 'network';
    if (code === 'wrong-pass') {
      const p = $('dropOpenErr');
      setErr(p, err.left > 0 ? `That passphrase isn't right. ${err.left === 1 ? 'One more wrong try destroys it.' : `${err.left} tries left before it's destroyed.`}` : 'That passphrase isn\'t right.');
      p.classList.toggle('is-warn', err.left <= 2);
      $('dropOpenPass').select(); $('dropOpenPass').focus();
      return;
    }
    const [title, msg, warn] = OPEN_ERR[code] || OPEN_ERR.network;
    if (code !== 'network') { pendingKey = null; $('dropOpenPassRow').hidden = true; $('dropOpenPass').value = ''; }
    $('dropOpenTitle').textContent = title;
    const p = $('dropOpenErr'); setErr(p, msg); p.classList.toggle('is-warn', !!warn);
    btn.hidden = code !== 'network';
  } finally { btn.disabled = false; btn.textContent = 'Open it'; }
}

const TITLES = { meme: 'A meme for you', scratch: 'Scratch to reveal', hold: 'Hold to view', doodle: 'A doodle for you', later: 'Your note', typed: 'The note' };
function goneBlock(text) {
  const b = h('div', 'gh-gone');
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('viewBox', '0 0 104 120'); s.setAttribute('aria-hidden', 'true');
  const u = document.createElementNS('http://www.w3.org/2000/svg', 'use'); u.setAttribute('href', '#dotGhost'); s.append(u);
  b.append(s, h('b', null, 'It\'s gone'), h('span', null, text));
  return b;
}
function renderNote({ text, file, g: raw }) {
  const g = cleanGhost(raw);
  const body = $('dropBody'), stage = $('ghStage');
  body.replaceChildren(); stage.replaceChildren(); stage.hidden = true;
  $('ghReplay').hidden = true;
  const from = $('ghFromLine'); from.replaceChildren(); from.hidden = !g?.from;
  if (g?.from) from.append(h('span', 'av', g.from.a), h('span', null, g.from.n), h('span', 'gh-from-sent', 'sent you this'));
  $('dropShownTitle').textContent = TITLES[g?.k] || 'The note';
  const t = cleanText(text, DROP_MAX_TEXT);
  const img = file && (g?.k === 'meme' || g?.k === 'hold') && sniffImage(file.bytes.subarray(0, 16));
  $('dropCopyText').hidden = true; body.hidden = true;
  const showText = (fx) => {
    body.hidden = !t.trim(); $('dropCopyText').hidden = !t.trim();
    if (fx && fx !== 'plain') typeIn(body, t, fx).then(() => { if (body.isConnected) { body.replaceChildren(); fillText(body, t); } });
    else fillText(body, t);
  };
  if (g?.k === 'meme' && img) {
    stage.hidden = false;
    const url = track(URL.createObjectURL(new Blob([file.bytes], { type: img })));
    const fr = h('div', 'gh-frame'); const im = h('img'); im.src = url; im.alt = t.replace(/\n/g, ' / ') || 'A meme'; fr.append(im);
    const save = h('a', 'btn btn-ghost btn-sm gh-save', 'Save picture'); save.href = url; save.download = 'ghost-meme.jpg'; save.rel = 'noopener';
    stage.append(fr, save);
  } else if (g?.k === 'hold' && img) {
    stage.hidden = false;
    const url = track(URL.createObjectURL(new Blob([file.bytes], { type: img })));
    holdView(stage, url, g.secs, () => {
      URL.revokeObjectURL(url);
      stage.replaceChildren(goneBlock('That was the only look. It isn\'t stored anywhere.'));
    }, { caption: g.cap });
  } else if (g?.k === 'scratch') {
    stage.hidden = false;
    scratchCard(stage, t, g.cover, () => { $('dropCopyText').hidden = false; });
  } else if (g?.k === 'doodle') {
    stage.hidden = false;
    const fr = h('div', 'gh-frame gh-pad'); const c = h('canvas', 'gh-canvas'); c.width = 800; c.height = 600; c.setAttribute('role', 'img'); c.setAttribute('aria-label', 'A doodle, drawn stroke by stroke'); fr.append(c); stage.append(fr);
    const play = () => { stopReplay?.(); $('ghReplay').hidden = true; stopReplay = replayStrokes(c, g.strokes, () => { $('ghReplay').hidden = false; }); };
    $('ghReplay').onclick = play; play();
  } else {
    showText(g?.k === 'typed' ? g.fx : 'plain');
  }
  // A file comes with notes only (a meme's or photo's picture is shown above, never offered as a download here).
  const card = $('dropFileCard');
  card.replaceChildren();
  const asFile = file && !(img && (g?.k === 'meme' || g?.k === 'hold'));
  card.hidden = !asFile;
  if (!asFile) return;
  const name = safeFilename(file.name);
  const risk = fileRisk(name, file.bytes.subarray(0, 64));
  const url = track(URL.createObjectURL(new Blob([file.bytes], { type: 'application/octet-stream' })));
  const info = h('div', 'drop-file-info');
  info.append(h('b', null, name), h('span', null, fmtSize(file.bytes.length) + (risk.risky ? ' · can run code' : '')));
  const save = h('a', 'btn btn-ghost btn-sm', 'Save');
  save.download = name; save.rel = 'noopener';
  if (!risk.risky) save.href = url;
  else {
    save.setAttribute('role', 'button'); save.tabIndex = 0;
    save.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); save.click(); } });
    save.addEventListener('click', async (e) => {
      if (save.dataset.ok === '1') { delete save.dataset.ok; return; }
      e.preventDefault();
      const go = await confirmDialog('This file could harm your device', `${risk.reason} Only open it if you trust the sender and were expecting this exact file.`, 'Save anyway', { detail: name });
      if (go) { save.href = url; save.dataset.ok = '1'; save.click(); save.removeAttribute('href'); }
    });
  }
  card.classList.toggle('is-risky', risk.risky);
  card.append(info, save);
}
const onDropScreen = () => $('dropScreen').classList.contains('is-on') || $('dropOpen').classList.contains('is-on');
/** Back: through the browser's history when we put an entry there, so the phone's back button agrees. */
function goBack() {
  forgetSent(); forgetReceived(); resetCompose();
  if (history.state?.gc === 'drop') history.back(); else ctx.home();
}
const leaveOpened = goBack;

/** A "#drop-…" link: take the key out of the address bar and show the open screen. */
export function readDropLink(canShow) {
  const link = parseDropLink(location.hash);
  const check = !link && parseCheckLink(location.hash);
  if (!link && !check) return false;
  history.replaceState(history.state, '', location.pathname + location.search);
  if (!canShow) { toast('Ghost link received. Leave this session to open it.'); return true; }
  if (check) {
    forgetReceived();
    checking = check;
    showOpenState('check');
    if (history.state?.gc !== 'drop') history.pushState({ gc: 'drop' }, '');
    ctx.show('dropOpen');
    setTimeout(() => $('dropCheckTitle').focus({ preventScroll: true }), 50);
    runCheck();
    return true;
  }
  forgetReceived();
  pendingKey = link;
  $('dropOpenTitle').textContent = link.at > Date.now() ? 'A ghost is on its way' : 'Someone sent you a ghost';
  setErr($('dropOpenErr'), ''); $('dropReveal').hidden = false; $('dropReveal').disabled = false;
  $('dropOpenPassRow').hidden = !link.needsPass;
  $('ghLockBox').hidden = true;
  if (link.at > Date.now()) { renderLock(); lockTimer = setInterval(renderLock, 1000); }
  showOpenState('knock');
  if (history.state?.gc !== 'drop') history.pushState({ gc: 'drop' }, '');
  ctx.show('dropOpen');
  setTimeout(() => (link.needsPass ? $('dropOpenPass') : $('dropReveal')).focus({ preventScroll: true }), 50);
  return true;
}

export function openCompose() {
  forgetSent(); resetCompose();
  if (history.state?.gc !== 'drop') history.pushState({ gc: 'drop' }, '');
  ctx.show('dropScreen');
  setKind(G.kind);
  setTimeout(() => (G.kind === 'note' ? $('dropText') : $('ghKinds').querySelector('[aria-checked="true"]')).focus({ preventScroll: true }), 50);
}

export function initDrops({ show, home, me }) {
  ctx = { show, home, me };
  $('dropBtn').hidden = !dropsEnabled();
  $('dropBtn').onclick = openCompose;
  $('dropText').maxLength = DROP_MAX_TEXT;
  $('dropText').addEventListener('input', renderCount);
  $('dropAttach').onclick = () => $('dropFile').click();
  $('dropFile').onchange = async () => {
    const f = $('dropFile').files[0];
    if (!f) return;
    if (f.size > DROP_MAX_FILE) { setErr($('dropErr'), SEND_ERR['too-big']); $('dropFile').value = ''; return; }
    setErr($('dropErr'), '');
    attached = { name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) };
    renderAttach();
  };
  for (const [secs, label] of DROP_TTLS) {
    const b = h('button', null, label);
    b.type = 'button'; b.dataset.ttl = secs; b.setAttribute('role', 'radio');
    b.onclick = () => { ttl = secs; renderTtl(); if (G.kind === 'later') renderWhen(); };
    $('dropTtl').append(b);
  }
  renderTtl(); renderCount();

  // What to send: a radio group of kinds (arrow keys move between them).
  const kinds = $('ghKinds');
  for (const [k, label, about] of KINDS) {
    const b = h('button', 'gh-kind'); b.type = 'button'; b.dataset.k = k; b.setAttribute('role', 'radio'); b.title = about;
    b.setAttribute('aria-label', `${label}: ${about}`);
    b.append(icon(ICONS[k]), h('span', null, label));
    b.onclick = () => setKind(k, true);
    kinds.append(b);
  }
  kinds.addEventListener('keydown', (e) => {
    const i = KINDS.findIndex(([k]) => k === G.kind), d = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!d) return;
    e.preventDefault(); const k = KINDS[(i + d + KINDS.length) % KINDS.length][0]; setKind(k); kinds.querySelector(`[data-k="${k}"]`).focus();
  });
  seg($('ghFx'), FX, () => G.fx, (v) => { G.fx = v; });
  seg($('ghCover'), COVERS, () => G.cover, (v) => { G.cover = v; });
  seg($('ghSecs'), [[3, '3 seconds'], [5, '5 seconds'], [10, '10 seconds']], () => G.secs, (v) => { G.secs = Number(v); renderHoldPick(); });
  seg($('ghWhen'), WHEN, () => G.when, (v) => { G.when = v; renderWhen(); });
  $('ghAt').addEventListener('change', renderWhen);
  buildArts(); paintArts();
  for (const id of ['ghTop', 'ghBottom']) $(id).addEventListener('input', renderMeme);
  $('ghPhoto').onchange = async () => {
    const f = $('ghPhoto').files[0]; $('ghPhoto').value = '';
    if (!f) return;
    try { const p = await loadPhoto(f, 1600); G.memeImg = p.canvas; $('ghArts').querySelector('[data-v="photo"] .gh-art-pic').replaceChildren(); G.art = 'photo'; paintArts(); renderMeme(); }
    catch { setErr($('dropErr'), 'That file isn\'t a picture this browser can open.'); }
  };
  $('ghHoldPick').onclick = () => $('ghHoldFile').click();
  $('ghHoldFile').onchange = async () => {
    const f = $('ghHoldFile').files[0]; $('ghHoldFile').value = '';
    if (!f) return;
    try { const p = await loadPhoto(f, 1600); if (p.bytes.length > DROP_MAX_FILE) throw new Error('big'); G.hold = p; setErr($('dropErr'), ''); renderHoldPick(); }
    catch { setErr($('dropErr'), 'That file isn\'t a picture this browser can open.'); }
  };
  G.pad = new DoodlePad($('ghPad'), { onChange: (why) => { if (why === 'full') setErr($('dropErr'), 'That\'s as much as one doodle can hold.'); } });
  inkBar(G.pad, $('ghInk'));
  setKind('note');

  $('dropForm').addEventListener('submit', onCreate);
  $('dropBack').onclick = goBack;
  addEventListener('popstate', () => { if (onDropScreen()) { forgetSent(); forgetReceived(); resetCompose(); home(); } });
  $('dropCopy').onclick = () => sent && copy(sent.link, 'Link');
  $('ghShare').onclick = async () => { if (!sent) return; try { await navigator.share({ title: 'A ghost for you', text: 'It opens once. Then it\'s gone.', url: sent.link }); } catch { /* closed */ } };
  $('dropQrBtn').onclick = () => {
    const box = $('dropQr'), open = box.hidden;
    if (open && sent) { try { renderQR(box, sent.link); } catch { return toast('Couldn\'t draw the QR code', true); } } else box.replaceChildren();
    box.hidden = !open; $('dropQrBtn').setAttribute('aria-expanded', String(open));
  };
  $('dropDelete').onclick = onDelete;
  $('dropAnother').onclick = () => { forgetSent(); resetCompose(); setKind(G.kind, true); };
  $('dropOpenForm').addEventListener('submit', onReveal);
  $('dropPassOn').onchange = () => { $('dropPass').hidden = !$('dropPassOn').checked; if ($('dropPassOn').checked) $('dropPass').focus(); else $('dropPass').value = ''; };
  $('dropStatusBtn').onclick = onStatus;
  $('dropCheckCopy').onclick = () => sent && copy(checkLinkFor(location.href, sent.id, sent.del), 'Check link');
  $('dropCheckAgain').onclick = runCheck;
  $('dropCheckDelete').onclick = onCheckDelete;
  $('dropOpenBack').onclick = leaveOpened;
  $('dropForget').onclick = leaveOpened;
  $('ghBack').onclick = () => { forgetReceived(); forgetSent(); resetCompose(); ctx.show('dropScreen'); setKind(G.kind, true); };
  $('dropCopyText').onclick = () => copy(cleanText($('dropBody').textContent || $('ghStage').querySelector('.gh-under')?.textContent || '', DROP_MAX_TEXT), 'Text');
}
