// Ghost Chat one-time notes — sealed notes waiting to be opened once, as a Durable Object
// (one object per note).
//
// What it holds: the sealed bytes (AES-256-GCM, padded to a fixed size step), when the note
// expires, the SHA-256 of a delete token, and, for a note with a passphrase, the SHA-256 of
// a token derived from that passphrase. Never the key: it exists only in the link, after the
// '#', which browsers don't send. The note's name is a 128-bit value derived from that key,
// so nobody can find or guess a note without the link.
//
// What it keeps: nothing of the note after it is opened (it is deleted in the same step that
// hands it over), deleted, locked by wrong passphrases, or expired (at most 3 days). Notes are
// at most 2 MB, and each address may create 10 a minute, which keeps one sender from filling
// the free plan's storage. An opened, deleted or locked note leaves a small marker (what
// happened, when, and the delete token's hash) until its original expiry, so:
//   * the name can't be reused: if someone else opened the note first, the real recipient
//     is told so instead of being shown a replacement;
//   * the sender, who holds the delete token, can ask whether and when it was opened.
//
// Passphrase: a note can require a token derived from a passphrase the recipient types. The
// sealed bytes are never handed out without it, so the passphrase can only be guessed here,
// online, and 5 wrong guesses destroy the note.

const MAX_BYTES = 2097152;               // largest size step the app seals to (2 MB)
const CHUNK = 1 << 20;                   // storage values are at most 2 MB
const TTLS = new Set([3600, 86400, 259200]);
const MAX_TRIES = 5;
const HEX64 = /^[0-9a-f]{64}$/;
const hexBytes = (h) => Uint8Array.from(h.match(/../g).map((x) => parseInt(x, 16)));
const sha256hex = async (u8) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', u8))].map((b) => b.toString(16).padStart(2, '0')).join('');
const text = (body, status) => new Response(body, { status, headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' } });

export class Drop {
  constructor(state) { this.state = state; this.done = false; this.claimed = false; }

  /** Deletes the note. With a reason, leaves a marker until `meta.exp`. */
  async wipe(reason, meta) {
    this.done = true;
    try { await this.state.storage.deleteAlarm(); } catch {}
    await this.state.storage.deleteAll();
    if (reason && meta && meta.exp > Date.now()) {
      await this.state.storage.put('gone', { r: reason, at: Date.now(), del: meta.del });
      await this.state.storage.setAlarm(meta.exp);
    }
  }
  /** What happened to a note that isn't here: 'opened', 'deleted', 'locked', or 'gone'. */
  async why() { const g = await this.state.storage.get('gone'); return (g && g.r) || 'gone'; }

  async fetch(request) {
    const url = new URL(request.url);
    const m = url.pathname.match(/^\/d\/([0-9a-f]{32})(?:\/(take|delete|status))?$/);
    if (!m) return text('not found', 404);
    if (request.method !== 'POST') return text('method not allowed', 405);
    const op = m[2] || 'create';
    const storage = this.state.storage;

    if (op === 'create') {
      const ttl = Number(url.searchParams.get('ttl'));
      const del = url.searchParams.get('del') || '';
      const auth = url.searchParams.get('auth');
      if (!TTLS.has(ttl) || !HEX64.test(del) || (auth !== null && !HEX64.test(auth))) return text('bad request', 400);
      if (Number(request.headers.get('content-length') || 0) > MAX_BYTES) return text('too big', 413);
      if (this.done || this.claimed || await storage.get('meta') || await storage.get('gone')) return text('exists', 409);
      const body = new Uint8Array(await request.arrayBuffer());
      if (body.length > MAX_BYTES) return text('too big', 413);
      if (body.length < 1024) return text('bad request', 400);           // smallest size step
      const exp = Date.now() + ttl * 1000;
      const entries = { meta: { del, exp, n: Math.ceil(body.length / CHUNK), size: body.length, ...(auth ? { auth, tries: 0 } : {}) } };
      for (let i = 0; i * CHUNK < body.length; i++) entries['c' + i] = body.slice(i * CHUNK, (i + 1) * CHUNK);
      await storage.put(entries);
      await storage.setAlarm(exp);
      return text('created', 201);
    }

    // take, delete and status all carry a hex token in the body (or nothing, for a take
    // without a passphrase). Read it before claiming anything.
    const tok = (await request.text()).trim();
    if (tok && !HEX64.test(tok)) return text('bad request', 400);

    if (op === 'take') {
      // Claimed before any storage access, so two opens at the same moment can't both get it.
      if (this.done) return text(await this.why(), 404);
      if (this.claimed) return text('busy', 409);                       // another open is in progress
      this.claimed = true;
      const meta = await storage.get('meta');
      if (!meta) { this.claimed = false; return text(await this.why(), 404); }
      if (meta.exp <= Date.now()) { await this.wipe(); return text('gone', 404); }
      if (meta.auth) {
        if (!tok || await sha256hex(hexBytes(tok)) !== meta.auth) {
          meta.tries = (meta.tries || 0) + 1;
          if (meta.tries >= MAX_TRIES) { await this.wipe('locked', meta); return text('locked', 404); }
          await storage.put('meta', meta);
          this.claimed = false;
          return text('wrong:' + (MAX_TRIES - meta.tries), 403);
        }
      }
      const keys = Array.from({ length: meta.n }, (_, i) => 'c' + i);
      const got = await storage.get(keys);
      const out = new Uint8Array(meta.size);
      let off = 0;
      for (const k of keys) { const c = got.get(k); if (!c) { await this.wipe(); return text('gone', 404); } out.set(c, off); off += c.length; }
      await this.wipe('opened', meta);
      return new Response(out, { status: 200, headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' } });
    }

    // delete and status: only the sender's delete token (its hash was stored) gets an answer.
    if (!tok) return text('bad request', 400);
    const h = await sha256hex(hexBytes(tok));
    const meta = this.done ? null : await storage.get('meta');
    if (op === 'status') {
      if (meta) return meta.del === h ? text('waiting', 200) : text('forbidden', 403);
      const g = await storage.get('gone');
      if (!g) return text('gone', 404);
      return g.del === h ? text(`${g.r}:${g.at}`, 200) : text('forbidden', 403);
    }
    if (!meta) return text(await this.why(), 404);
    if (h !== meta.del) return text('forbidden', 403);
    await this.wipe('deleted', meta);
    return new Response(null, { status: 204 });
  }

  async alarm() {
    const meta = await this.state.storage.get('meta');
    if (meta && meta.exp > Date.now()) { await this.state.storage.setAlarm(meta.exp); return; }
    this.done = !!meta;
    try { await this.state.storage.deleteAll(); } catch {}
  }
}
