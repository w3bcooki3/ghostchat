// One-time notes: the "Leave a one-time note" screen and the screen that opens one.
// The crypto and the network calls are in ../drop.js; this is only the interface.
//
// The link's key never touches the DOM until the sender's link is shown, and is dropped from
// memory (and the screen) as soon as they leave that screen. A received link's key is taken
// out of the address bar at once and kept only until the note is opened or the person leaves.
import { $, h, fmtSize, fmtTime, toast, copy, confirmDialog } from './dom.js';
import { fileRisk, safeFilename, cleanText } from './sanitize.js';
import { fillText } from './links.js';
import { renderQR } from '../fx.js';
import { DROP_URL } from '../config.js';
import { DROP_MAX_TEXT, DROP_MAX_FILE, DROP_TTLS, PASS_MIN, createDrop, takeDrop, deleteDrop, dropStatus, parseDropLink, checkLinkFor, parseCheckLink, DropError } from '../drop.js';

const SEND_ERR = {
  empty: 'Write something or attach a file first.',
  'too-long': `Notes can be up to ${DROP_MAX_TEXT.toLocaleString()} characters.`,
  'too-big': `Files can be up to ${fmtSize(DROP_MAX_FILE)}.`,
  busy: 'Too many notes from your network just now. Wait a minute and try again.',
  network: 'Couldn\'t reach the server. Check your connection and try again.',
  unavailable: 'One-time notes aren\'t set up on this copy of Ghost Chat.',
  'short-pass': `The passphrase needs at least ${PASS_MIN} characters.`,
};
const OPEN_ERR = {
  opened: ['Already opened', 'This note has already been opened, so it\'s gone. If that wasn\'t you, someone else had the link: tell the sender.', true],
  deleted: ['Deleted', 'The sender deleted this note before it was opened.', false],
  gone: ['Not here', 'This note isn\'t on the server. It may have expired, or the link is incomplete.', false],
  damaged: ['Can\'t be read', 'The note couldn\'t be decrypted. The link may be incomplete or altered.', true],
  network: ['Couldn\'t connect', 'Couldn\'t reach the server. Nothing was opened, so you can try again.', false],
  unavailable: ['Not available', 'One-time notes aren\'t set up on this copy of Ghost Chat.', false],
  locked: ['Destroyed', 'Too many wrong passphrases were tried, so the note was destroyed. Ask the sender to write a new one.', true],
};
const STATUS = {
  waiting: () => 'Not opened yet.',
  opened: (at) => `Opened at ${fmtTime(at)}.`,
  deleted: () => 'You deleted it.',
  locked: (at) => `Destroyed at ${fmtTime(at)} after five wrong passphrases.`,
  gone: () => 'It expired without being opened, or the record is gone.',
};

let ctx = null;            // { show, home } from app.js
let sent = null;           // the sender's last note: { link, id, del, expiresAt }
let pendingKey = null;     // a received link's { K, needsPass }, until the note is opened or the person leaves
let attached = null;       // { name, bytes }
let checking = null;       // a check link's { id, del }, while its screen is showing
let ttl = 86400;
let urls = [];

export const dropsEnabled = () => !!DROP_URL;

function setErr(el, msg) { el.textContent = msg || ''; el.hidden = !msg; }
function forgetSent() {
  sent = null;
  $('dropLink').textContent = ''; $('dropStatus').textContent = ''; $('dropQr').replaceChildren(); $('dropQr').hidden = true; $('dropQrBtn').setAttribute('aria-expanded', 'false');
}
function forgetReceived() {
  pendingKey = null; checking = null;
  $('dropOpenPass').value = '';
  $('dropBody').replaceChildren(); $('dropFileCard').replaceChildren(); $('dropFileCard').hidden = true;
  for (const u of urls) URL.revokeObjectURL(u);
  urls = [];
}
function resetCompose() {
  $('dropText').value = ''; attached = null; $('dropFile').value = '';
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

async function onCreate(e) {
  e.preventDefault();
  const btn = $('dropCreate');
  if (btn.disabled) return;
  setErr($('dropErr'), '');
  const text = cleanText($('dropText').value, DROP_MAX_TEXT);
  if (!text.trim() && !attached) { setErr($('dropErr'), SEND_ERR.empty); $('dropText').focus(); return; }
  const pass = $('dropPassOn').checked ? $('dropPass').value : null;
  if (pass != null && pass.normalize('NFKC').length < PASS_MIN) { setErr($('dropErr'), SEND_ERR['short-pass']); $('dropPass').focus(); return; }
  btn.disabled = true; btn.textContent = 'Sealing…';
  try {
    sent = await createDrop({ text, file: attached, ttl, base: location.href, pass });
    $('dropPass').value = '';
    $('dropPassNote').hidden = !sent.needsPass;
    $('dropLink').textContent = sent.link;
    const left = DROP_TTLS.find(([t]) => t === ttl)[1];
    $('dropExpiry').textContent = `If nobody opens it, it deletes itself in ${left}.`;
    $('dropCompose').hidden = true; $('dropDone').hidden = false;
    $('dropText').value = ''; attached = null; $('dropFile').value = ''; renderAttach(); renderCount();
    $('dropCopy').focus();
  } catch (err) {
    setErr($('dropErr'), SEND_ERR[err instanceof DropError ? err.code : ''] || 'Something went wrong. Try again.');
  } finally { btn.disabled = false; btn.textContent = 'Create link'; }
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
  const ok = await confirmDialog('Delete this note?', 'Nobody will be able to open it, including whoever you sent the link to.', 'Delete', { danger: true });
  if (!ok || !sent) return;
  try {
    const was = await deleteDrop(sent.id, sent.del);
    toast(was ? 'Deleted. The link no longer works.' : 'It was already opened, deleted or expired.');
    forgetSent(); resetCompose(); $('dropText').focus();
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
    out.textContent = err instanceof DropError && err.code === 'forbidden' ? 'This check link doesn\'t match a note.' : 'Couldn\'t reach the server. Try again.';
  }
}
async function onCheckDelete() {
  if (!checking) return;
  const ok = await confirmDialog('Delete this note?', 'Nobody will be able to open it, including whoever you sent the link to.', 'Delete', { danger: true });
  if (!ok || !checking) return;
  try { await deleteDrop(checking.id, checking.del); } catch { toast('Couldn\'t reach the server. Try again.', true); return; }
  runCheck();
}
async function onReveal(e) {
  e?.preventDefault();
  if (!pendingKey || $('dropReveal').disabled) return;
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
    renderNote(note);
    showOpenState('shown');
    $('dropShownTitle').focus();
  } catch (err) {
    const code = err instanceof DropError ? err.code : 'network';
    if (code === 'wrong-pass') {
      const p = $('dropOpenErr');
      setErr(p, err.left > 0 ? `That passphrase isn't right. ${err.left === 1 ? 'One more wrong try destroys the note.' : `${err.left} tries left before the note is destroyed.`}` : 'That passphrase isn\'t right.');
      p.classList.toggle('is-warn', err.left <= 2);
      $('dropOpenPass').select(); $('dropOpenPass').focus();
      return;
    }
    const [title, msg, warn] = OPEN_ERR[code] || OPEN_ERR.network;
    if (code !== 'network') { pendingKey = null; $('dropOpenPassRow').hidden = true; $('dropOpenPass').value = ''; }
    $('dropOpenTitle').textContent = title;
    const p = $('dropOpenErr'); setErr(p, msg); p.classList.toggle('is-warn', !!warn);
    btn.hidden = code !== 'network';
  } finally { btn.disabled = false; btn.textContent = 'Open the note'; }
}
function renderNote({ text, file }) {
  const body = $('dropBody');
  body.replaceChildren();
  const t = cleanText(text, DROP_MAX_TEXT);
  body.hidden = !t.trim();
  fillText(body, t);
  $('dropCopyText').hidden = !t.trim();
  const card = $('dropFileCard');
  card.replaceChildren();
  card.hidden = !file;
  if (!file) return;
  const name = safeFilename(file.name);
  const risk = fileRisk(name, file.bytes.subarray(0, 64));
  const url = URL.createObjectURL(new Blob([file.bytes], { type: 'application/octet-stream' }));
  urls.push(url);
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
  if (!canShow) { toast('Note link received. Leave this session to open it.'); return true; }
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
  $('dropOpenTitle').textContent = 'Someone left you a note';
  setErr($('dropOpenErr'), ''); $('dropReveal').hidden = false;
  $('dropOpenPassRow').hidden = !link.needsPass;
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
  setTimeout(() => $('dropText').focus({ preventScroll: true }), 50);
}

export function initDrops({ show, home }) {
  ctx = { show, home };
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
    b.onclick = () => { ttl = secs; renderTtl(); };
    $('dropTtl').append(b);
  }
  renderTtl(); renderCount();
  $('dropForm').addEventListener('submit', onCreate);
  $('dropBack').onclick = goBack;
  addEventListener('popstate', () => { if (onDropScreen()) { forgetSent(); forgetReceived(); resetCompose(); home(); } });
  $('dropCopy').onclick = () => sent && copy(sent.link, 'Link');
  $('dropQrBtn').onclick = () => {
    const box = $('dropQr'), open = box.hidden;
    if (open && sent) { try { renderQR(box, sent.link); } catch { return toast('Couldn\'t draw the QR code', true); } } else box.replaceChildren();
    box.hidden = !open; $('dropQrBtn').setAttribute('aria-expanded', String(open));
  };
  $('dropDelete').onclick = onDelete;
  $('dropAnother').onclick = () => { forgetSent(); resetCompose(); $('dropText').focus(); };
  $('dropOpenForm').addEventListener('submit', onReveal);
  $('dropPassOn').onchange = () => { $('dropPass').hidden = !$('dropPassOn').checked; if ($('dropPassOn').checked) $('dropPass').focus(); else $('dropPass').value = ''; };
  $('dropStatusBtn').onclick = onStatus;
  $('dropCheckCopy').onclick = () => sent && copy(checkLinkFor(location.href, sent.id, sent.del), 'Check link');
  $('dropCheckAgain').onclick = runCheck;
  $('dropCheckDelete').onclick = onCheckDelete;
  $('dropOpenBack').onclick = leaveOpened;
  $('dropForget').onclick = leaveOpened;
  $('dropCopyText').onclick = () => copy($('dropBody').textContent, 'Note');
}
