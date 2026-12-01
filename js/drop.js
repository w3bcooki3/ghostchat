// One-time notes ("drops"): leave a message, and optionally a file, for someone who isn't
// online right now. It can be opened once, then it's gone.
//
// The link carries a random 256-bit key after the '#', which browsers never send to any
// server. Everything else is derived from it with HKDF-SHA-256:
//   id     — 128 bits, the name the note is stored under (the server can't reverse it)
//   key    — AES-256-GCM key for the contents
//   delete — a token that lets the sender (or anyone with the link) delete it unread; the
//            server only stores its SHA-256
//   open   — a token that proves the link: the server hands the note out, or counts a
//            passphrase guess, only to someone presenting it (it stores only its SHA-256), so
//            knowing a note's name (from the sender's check link, say) can't open or burn it
// The server (relay/drop.js) holds only the sealed bytes, padded to a fixed size step, until
// someone opens it or it expires. Opening it deletes it in the same step.
//
// Optional passphrase ("#drop-p-…" links): the contents key and an "auth" token come from
// HKDF over the link key and PBKDF2-SHA-256(passphrase, 600,000 rounds). The server stores
// only SHA-256(auth) and hands the sealed bytes out only to someone presenting auth, so a
// stolen link alone opens nothing, a wrong guess doesn't destroy the note, and guesses can
// only be made online: the fifth wrong one destroys it.
//
// Ghosts: a note can also carry a "ghost" (header field g): a meme, a scratch card, a
// hold-to-view photo, a doodle, typed-in text or a note that opens later. g is only data
// (kinds, options, doodle strokes); pictures travel as the note's file. Older copies of the
// app ignore g and show the text and file. An "opens later" time rides in the link after the
// key ("#drop-<key>.<time>"), so the app can wait before opening it; the server never sees it.
// Pure functions plus fetch; no DOM (unit-tested in tests/drop.test.mjs).
import { DROP_URL } from './config.js';

const te = new TextEncoder(), td = new TextDecoder();
const SALT = te.encode('ghostchat/drop/v1');
export const DROP_MAX_TEXT = 8000;
export const DROP_MAX_FILE = 2 * 1024 * 1024 - 16 * 1024;   // with the text, fits the 2 MB step
export const DROP_TTLS = [[3600, '1 hour'], [86400, '1 day'], [259200, '3 days']];
// Sealed sizes are rounded up to one of these, so the server learns only a rough size.
const BUCKETS = [1024, 4096, 16384, 65536, 262144, 1048576, 2097152];
const LINK_RE = /^#drop-(p-)?([A-Za-z0-9_-]{43})(?:\.([0-9a-z]{1,9}))?$/;
const MAX_HEADER = 60 * 1024;
export const PASS_ROUNDS = 600_000;
export const PASS_MIN = 4;

const hex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, '0')).join('');
const b64u = (u8) => btoa(String.fromCharCode(...u8)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function unb64u(s) {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

export class DropError extends Error { constructor(code, msg) { super(msg || code); this.code = code; } }

const hkdfBase = (ikm) => crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits', 'deriveKey']);
const hkdfBits = async (base, info, n) => new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: SALT, info: te.encode(info) }, base, n));
const hkdfKey = (base, info) => crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: SALT, info: te.encode(info) }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);

/**
 * id, AES key and delete token, all from the link's key. With a passphrase, the AES key also
 * depends on it, and `auth` is the token the server checks before handing the note out.
 */
export async function deriveDrop(K, pass = null) {
  if (!(K instanceof Uint8Array) || K.length !== 32) throw new DropError('bad-key');
  const base = await hkdfBase(K);
  const id = hex(await hkdfBits(base, 'id', 128));
  const del = await hkdfBits(base, 'delete', 256);
  const open = await hkdfBits(base, 'open', 256);
  if (pass == null) return { id, del, open, key: await hkdfKey(base, 'key'), auth: null };
  const pw = await crypto.subtle.importKey('raw', te.encode(String(pass).normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
  const pk = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: te.encode('ghostchat/drop/v1/pass:' + id), iterations: PASS_ROUNDS }, pw, 256));
  const both = new Uint8Array(64); both.set(K); both.set(pk, 32);
  const pbase = await hkdfBase(both);
  return { id, del, open, key: await hkdfKey(pbase, 'key+pass'), auth: await hkdfBits(pbase, 'auth', 256) };
}
export const delHash = async (del) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', del)));

/** Plaintext layout: u32 header length | header JSON | file bytes | zero padding to a size step. */
export function pack({ text = '', file = null, g = null }) {
  if (typeof text !== 'string' || text.length > DROP_MAX_TEXT) throw new DropError('too-long');
  if (file && file.bytes.length > DROP_MAX_FILE) throw new DropError('too-big');
  if (!text.trim() && !file) throw new DropError('empty');
  if (g != null && (typeof g !== 'object' || Array.isArray(g))) throw new DropError('bad-ghost');
  const header = te.encode(JSON.stringify({ v: 1, t: text, ...(file ? { f: { n: String(file.name).slice(0, 255), s: file.bytes.length } } : {}), ...(g ? { g } : {}) }));
  if (header.length > MAX_HEADER) throw new DropError('too-long');
  const used = 4 + header.length + (file ? file.bytes.length : 0);
  const total = BUCKETS.find((b) => b >= used + 28) - 28;   // + IV and GCM tag = the bucket
  const out = new Uint8Array(total);
  new DataView(out.buffer).setUint32(0, header.length);
  out.set(header, 4);
  if (file) out.set(file.bytes, 4 + header.length);
  return out;
}
export function unpack(pt) {
  if (pt.length < 4) throw new DropError('damaged');
  const hl = new DataView(pt.buffer, pt.byteOffset, pt.byteLength).getUint32(0);
  if (hl > pt.length - 4 || hl > 64 * 1024) throw new DropError('damaged');
  let h; try { h = JSON.parse(td.decode(pt.subarray(4, 4 + hl))); } catch { throw new DropError('damaged'); }
  if (!h || h.v !== 1 || typeof h.t !== 'string') throw new DropError('damaged');
  let file = null;
  if (h.f) {
    const s = h.f.s;
    if (!Number.isSafeInteger(s) || s < 0 || s > DROP_MAX_FILE || 4 + hl + s > pt.length || typeof h.f.n !== 'string') throw new DropError('damaged');
    file = { name: h.f.n, bytes: pt.slice(4 + hl, 4 + hl + s) };
  }
  // g is passed on as data only; js/ui/ghost.js checks every field before anything uses it.
  const g = h.g && typeof h.g === 'object' && !Array.isArray(h.g) ? h.g : null;
  return { text: h.t.slice(0, DROP_MAX_TEXT), file, g };
}

const aad = (id) => te.encode('ghostchat/drop/v1:' + id);
export async function seal(d, packed) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(d.id) }, d.key, packed));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv); out.set(ct, 12);
  return out;
}
export async function unseal(d, sealed) {
  if (sealed.length < 28) throw new DropError('damaged');
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: sealed.subarray(0, 12), additionalData: aad(d.id) }, d.key, sealed.subarray(12)));
  } catch { throw new DropError('damaged'); }
}

/** at: optional "opens later" time (ms); it travels in the link, rounded down to the second. */
export const linkFor = (base, K, needsPass = false, at = 0) => base.split('#')[0] + '#drop-' + (needsPass ? 'p-' : '') + b64u(K) + (at ? '.' + Math.floor(at / 1000).toString(36) : '');
/** A "#drop-…" fragment: { K, needsPass, at }, or null. at is 0 unless the link opens later. */
export function parseDropLink(hash) {
  const m = LINK_RE.exec(hash || '');
  if (!m) return null;
  const at = m[3] ? parseInt(m[3], 36) * 1000 : 0;
  if (!Number.isSafeInteger(at)) return null;
  try { const K = unb64u(m[2]); return K.length === 32 ? { K, needsPass: !!m[1], at } : null; } catch { return null; }
}
/**
 * The sender's own "check link": the note's name and delete token, so they can later see
 * whether it was opened, or delete it, from any device. It can't open the note.
 */
export const checkLinkFor = (base, id, del) => {
  const b = new Uint8Array(48); b.set(id.match(/../g).map((x) => parseInt(x, 16))); b.set(del, 16);
  return base.split('#')[0] + '#drop-s-' + b64u(b);
};
export function parseCheckLink(hash) {
  const m = /^#drop-s-([A-Za-z0-9_-]{64})$/.exec(hash || '');
  if (!m) return null;
  try { const b = unb64u(m[1]); return b.length === 48 ? { id: hex(b.subarray(0, 16)), del: b.slice(16) } : null; } catch { return null; }
}
/** The key from a "#drop-…" fragment, or null. */
export const keyFromHash = (hash) => parseDropLink(hash)?.K || null;

const NET = { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' };
async function call(path, init, server = DROP_URL) {
  if (!server) throw new DropError('unavailable');
  let r;
  try { r = await fetch(server + path, { ...NET, ...init, signal: AbortSignal.timeout(30_000) }); }
  catch { throw new DropError('network'); }
  return r;
}

/** Seals and uploads a note. Returns the link (the key lives only in it) and how to delete it. */
export async function createDrop({ text, file, ttl, base, pass = null, g = null, at = 0 }, server = DROP_URL) {
  if (!DROP_TTLS.some(([t]) => t === ttl)) throw new DropError('bad-ttl');
  // An "opens later" time has to fall while the note still exists on the server.
  if (at && (!Number.isSafeInteger(at) || at <= Date.now() || at >= Date.now() + ttl * 1000)) throw new DropError('bad-time');
  if (pass != null && String(pass).normalize('NFKC').length < PASS_MIN) throw new DropError('short-pass');
  const K = crypto.getRandomValues(new Uint8Array(32));
  const d = await deriveDrop(K, pass);
  const body = await seal(d, pack({ text, file, g }));
  const auth = d.auth ? `&auth=${await delHash(d.auth)}` : '';
  const r = await call(`/d/${d.id}?ttl=${ttl}&del=${await delHash(d.del)}&open=${await delHash(d.open)}${auth}`, { method: 'POST', body }, server);
  if (r.status === 429) throw new DropError('busy');
  if (r.status === 413) throw new DropError('too-big');
  if (r.status !== 201) throw new DropError('server');
  return { link: linkFor(base, K, pass != null, at), id: d.id, del: d.del, expiresAt: Date.now() + ttl * 1000, size: body.length, needsPass: pass != null };
}

/**
 * Fetches and opens a note; the server deletes it as it hands it over. A note with a
 * passphrase needs `pass`; a wrong one throws 'wrong-pass' (err.left = guesses left).
 */
export async function takeDrop(K, server = DROP_URL, pass = null) {
  const d = await deriveDrop(K, pass);
  // The body proves the link (open token), then, for a note with a passphrase, the passphrase (auth).
  let r = await call(`/d/${d.id}/take`, { method: 'POST', body: hex(d.open) + (d.auth ? hex(d.auth) : '') }, server);
  // A relay from before open tokens refuses two tokens with 400 (a current one never does): ask it the old way.
  if (r.status === 400 && d.auth) r = await call(`/d/${d.id}/take`, { method: 'POST', body: hex(d.auth) }, server);
  // 'opened': someone already opened it (if that wasn't you, someone else had the link);
  // 'deleted': the sender deleted it; 'locked': too many wrong passphrases destroyed it;
  // 'gone': expired, or never existed.
  if (r.status === 404) { const why = (await r.text().catch(() => '')).trim(); throw new DropError(['opened', 'deleted', 'locked'].includes(why) ? why : 'gone'); }
  if (r.status === 403) {
    const why = (await r.text().catch(() => '')).trim();
    if (why === 'forbidden') throw new DropError('gone');            // not this link's note (it can't be opened with it)
    const m = /^wrong:(\d+)$/.exec(why);
    const e = new DropError('wrong-pass'); e.left = m ? Number(m[1]) : 0; throw e;
  }
  if (r.status === 409) throw new DropError('network');            // another open was in progress: try again
  if (r.status !== 200) throw new DropError('server');
  return unpack(await unseal(d, new Uint8Array(await r.arrayBuffer())));
}

/**
 * What became of a note you left (needs its delete token):
 * { state: 'waiting' | 'opened' | 'deleted' | 'locked' | 'gone', at?: ms }.
 */
export async function dropStatus(id, del, server = DROP_URL) {
  const r = await call(`/d/${id}/status`, { method: 'POST', body: hex(del) }, server);
  if (r.status === 404) return { state: 'gone' };
  if (r.status === 403) throw new DropError('forbidden');
  if (r.status !== 200) throw new DropError('server');
  const [state, at] = (await r.text()).trim().split(':');
  if (!['waiting', 'opened', 'deleted', 'locked'].includes(state)) throw new DropError('server');
  return at ? { state, at: Number(at) } : { state };
}

/** Deletes a note unread. True if it was still there. */
export async function deleteDrop(id, del, server = DROP_URL) {
  const r = await call(`/d/${id}/delete`, { method: 'POST', body: hex(del) }, server);
  if (r.status === 204) return true;
  if (r.status === 404) return false;
  if (r.status === 403) throw new DropError('forbidden');
  throw new DropError('server');
}
