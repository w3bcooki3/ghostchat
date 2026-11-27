// Ghost Chat signaling — a PeerJS-compatible introduction server, as a Durable Object.
//
// Two browsers that want to talk directly first swap a few short connection offers
// (WebRTC "offer", "answer" and network "candidates"). This passes those between them, the
// job the public PeerJS server at 0.peerjs.com used to do. Running it here, in the same free
// Worker as the relay, means no third party sees who is connecting to whom.
//
// What it sees: IP addresses, timing, the peer IDs (a room's ID is "ghostchat-v3-" plus the
// first 5 characters of its code; a joiner's is random), and the connection offers, which
// contain the browsers' network addresses but nothing about the conversation: no room
// secret, keys, names or messages. Those only ever travel inside the end-to-end encrypted
// channel that this helps set up.
// What it keeps: nothing. A peer ID exists here only while its browser is connected; offers
// for a peer that isn't connected wait at most 5 seconds and are then answered "not here".
//
// It speaks the PeerJS server protocol (OPEN, ID-TAKEN, ERROR, OFFER, ANSWER, CANDIDATE,
// LEAVE, EXPIRE, HEARTBEAT), so the vendored PeerJS client works unchanged. Differences from
// the reference server, all on the strict side: IDs and tokens are length-limited, frames
// are size- and rate-limited, there is no peer discovery, and a peer whose page has gone
// silent can be replaced by its own token holder only, or by anyone once it is clearly gone.

const ID_RE = /^[A-Za-z0-9]+(?:[ _-][A-Za-z0-9]+)*$/;
const MAX_ID = 64;
const MAX_TOKEN = 64;
const MAX_MSG = 32 * 1024;          // an offer with many candidates is a few KB
const RATE_PER_10S = 300;           // candidates arrive in bursts; nothing legitimate comes close
const MAX_CLIENTS = 5000;           // sockets held by this object at once
const EXPIRE_MS = 5000;             // how long an offer waits for a peer that isn't connected
const QUEUE_MAX = 32;               // offers waiting for one peer
const FORWARD = new Set(['OFFER', 'ANSWER', 'CANDIDATE', 'LEAVE', 'EXPIRE']);
// PeerJS sends this every 5 s. The platform answers it without waking the object (and free).
// The client ignores the echo (a message with no payload).
const HEARTBEAT = '{"type":"HEARTBEAT"}';
// Background tabs may only run a timer once a minute, so a peer is "clearly gone" only after
// this long without a heartbeat.
const SILENT_MS = 130_000;

const err = (msg) => JSON.stringify({ type: 'ERROR', payload: { msg } });
export const validId = (s) => typeof s === 'string' && s.length > 0 && s.length <= MAX_ID && ID_RE.test(s);
const tag = (id) => 'p:' + id;

export class Signal {
  constructor(state) {
    this.state = state;
    state.setWebSocketAutoResponse(new WebSocketRequestResponsePair(HEARTBEAT, HEARTBEAT));
  }

  info(ws) { try { return ws.deserializeAttachment() || {}; } catch { return {}; } }
  save(ws, a) { try { ws.serializeAttachment(a); } catch {} }
  silent(ws) {
    let last = 0;
    try { last = this.state.getWebSocketAutoResponseTimestamp(ws)?.getTime() || 0; } catch {}
    const a = this.info(ws);
    return Date.now() - Math.max(last, a.since || 0, a.seen || 0) > SILENT_MS;
  }
  /** The live socket registered under `id`, if any. */
  byId(id) {
    return this.state.getWebSockets(tag(id)).find((w) => w.readyState === 1 && this.info(w).id === id && !this.info(w).gone) || null;
  }
  shut(ws, code, why) { const a = this.info(ws); a.gone = true; this.save(ws, a); try { ws.close(code, why); } catch {} }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    const q = new URL(request.url).searchParams;
    const id = q.get('id') || '', token = q.get('token') || '', key = q.get('key') || '';
    const [client, server] = Object.values(new WebSocketPair());
    const refuse = (msg) => { this.state.acceptWebSocket(server, []); this.save(server, { gone: true }); try { server.send(err(msg)); server.close(1008, 'refused'); } catch {} return new Response(null, { status: 101, webSocket: client }); };

    if (!id || !token || !key) return refuse('No id, token, or key supplied to websocket server');
    if (key !== 'peerjs') return refuse('Invalid key provided');
    if (!validId(id) || token.length > MAX_TOKEN || !/^[A-Za-z0-9]+$/.test(token)) return refuse('Invalid id or token');

    const old = this.byId(id);
    if (old) {
      // Same browser reconnecting (same token), or an ID left behind by a page that vanished.
      if (this.info(old).token === token || this.silent(old)) this.shut(old, 4000, 'replaced');
      else {
        this.state.acceptWebSocket(server, []); this.save(server, { gone: true });
        try { server.send(JSON.stringify({ type: 'ID-TAKEN', payload: { msg: 'ID is taken' } })); server.close(1008, 'id taken'); } catch {}
        return new Response(null, { status: 101, webSocket: client });
      }
    }
    if (this.state.getWebSockets().length >= MAX_CLIENTS) return refuse('Server has reached its concurrent user limit');

    const now = Date.now();
    this.state.acceptWebSocket(server, [tag(id)]);
    this.save(server, { id, token, since: now, t: now, n: 0 });
    server.send('{"type":"OPEN"}');
    // Offers that arrived for this ID in the last few seconds.
    const waiting = await this.state.storage.get('q:' + id);
    if (waiting) {
      await this.state.storage.delete('q:' + id);
      for (const m of waiting.items || []) if (now - m.at <= EXPIRE_MS) { try { server.send(m.out); } catch {} }
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, msg) {
    const a = this.info(ws);
    if (a.gone || !a.id) return;
    const now = Date.now();
    if (!(now - a.t <= 10_000)) { a.t = now; a.n = 0; }
    a.n = (a.n || 0) + 1; a.seen = now;
    this.save(ws, a);
    if (a.n > RATE_PER_10S) return this.shut(ws, 1008, 'rate limit');
    if (typeof msg !== 'string') return this.shut(ws, 1003, 'text only');
    if (msg.length > MAX_MSG) return this.shut(ws, 1009, 'too big');
    if (msg === HEARTBEAT) return;                                   // normally answered by the platform
    let m; try { m = JSON.parse(msg); } catch { return; }
    if (!m || typeof m !== 'object' || !FORWARD.has(m.type)) return;
    const src = a.id, dst = m.dst;
    if (m.type === 'LEAVE' && dst === undefined) return this.shut(ws, 1000, 'left');
    if (!validId(dst)) return;
    const out = JSON.stringify({ type: m.type, src, dst, payload: m.payload });

    let target = this.byId(dst);
    if (target && target !== ws && this.silent(target)) { this.shut(target, 4408, 'silent'); target = null; }
    if (target) {
      try { target.send(out); return; } catch {
        this.shut(target, 1011, 'gone');
        try { ws.send(JSON.stringify({ type: 'LEAVE', src: dst, dst: src })); } catch {}
        return;
      }
    }
    if (m.type === 'LEAVE' || m.type === 'EXPIRE') return;
    // Not connected (yet): hold it briefly, then tell the sender "not here".
    const k = 'q:' + dst;
    try {
      const waiting = (await this.state.storage.get(k)) || { items: [] };
      if (waiting.items.length >= QUEUE_MAX) return;
      waiting.items.push({ src, out, at: now });
      await this.state.storage.put(k, waiting);
      await this.armAlarm(now + EXPIRE_MS);
    } catch {
      // Storage unavailable (e.g. the daily free allowance is used up): answer "not here" now.
      try { ws.send(JSON.stringify({ type: 'EXPIRE', src: dst, dst: src })); } catch {}
    }
  }

  async armAlarm(at) {
    try {
      const cur = await this.state.storage.getAlarm();
      if (cur == null || cur > at) await this.state.storage.setAlarm(at);
    } catch {}
  }

  /** Answers offers nobody picked up with EXPIRE (the client reports "peer unavailable"). */
  async alarm() {
    const now = Date.now();
    let next = null;
    const all = await this.state.storage.list({ prefix: 'q:' });
    for (const [k, v] of all) {
      const dst = k.slice(2);
      const keep = [];
      const told = new Set();
      for (const m of v.items || []) {
        if (now - m.at < EXPIRE_MS) { keep.push(m); next = next == null ? m.at + EXPIRE_MS : Math.min(next, m.at + EXPIRE_MS); continue; }
        if (told.has(m.src)) continue;
        told.add(m.src);
        const s = this.byId(m.src);
        if (s) { try { s.send(JSON.stringify({ type: 'EXPIRE', src: dst, dst: m.src })); } catch {} }
      }
      if (keep.length) await this.state.storage.put(k, { items: keep });
      else await this.state.storage.delete(k);
    }
    if (next != null) await this.armAlarm(next);
  }

  webSocketClose(ws) { this.shut(ws, 1000, 'bye'); }
  webSocketError(ws) { this.shut(ws, 1011, 'error'); }
}
