// Runs the real signaling Durable Object (relay/signal.js) on a local port, behind a small
// stand-in for the Cloudflare runtime: hibernatable WebSockets with tags and attachments,
// auto-responses, storage and alarms. The browser tests use it, so the PeerJS client in the
// app is exercised against the same code that runs on Cloudflare.
//
//   node tests/signal-shim.mjs          (PORT env, default 9000)
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { pathToFileURL } from 'node:url';

// ── Cloudflare runtime pieces the Durable Object uses ──
globalThis.WebSocketRequestResponsePair ??= class { constructor(req, res) { this.req = req; this.res = res; } };
const NodeResponse = globalThis.Response;
if (!NodeResponse.prototype.__shim101) {
  globalThis.Response = class extends NodeResponse {
    constructor(body, init = {}) {
      if (init.status === 101) { super(null, { status: 200 }); Object.defineProperty(this, 'status', { value: 101 }); this.webSocket = init.webSocket; }
      else super(body, init);
    }
  };
  globalThis.Response.prototype.__shim101 = true;
}
let nextReal = null;
class ServerSide {
  constructor(real) { this.real = real; this.att = null; this.tags = []; this.autoAt = null; }
  get readyState() { return this.real.readyState; }
  send(d) { if (this.real.readyState !== 1) throw new Error('closed'); this.real.send(d); }
  close(code, why) { try { this.real.close(code, why); } catch { this.real.terminate(); } }
  serializeAttachment(a) { this.att = structuredClone(a); }
  deserializeAttachment() { return structuredClone(this.att); }
}
globalThis.WebSocketPair = class { constructor() { this[0] = {}; this[1] = new ServerSide(nextReal); } };

const { Signal, validId } = await import('../relay/signal.js');
const { Drop } = await import('../relay/drop.js');
const { default: worker } = await import('../relay/ws-relay.js');

function makeState(Klass = Signal) {
  const socks = new Set();
  const kv = new Map();
  let alarmAt = null, alarmTimer = null, obj = null, auto = null;
  const state = {
    setWebSocketAutoResponse(pair) { auto = pair; },
    getWebSocketAutoResponseTimestamp(ws) { return ws.autoAt; },
    acceptWebSocket(ws, tags = []) {
      ws.tags = tags; socks.add(ws);
      ws.real.on('message', (data, isBinary) => {
        const msg = isBinary ? new Uint8Array(data).buffer : data.toString();
        if (auto && msg === auto.req) { ws.autoAt = new Date(); try { ws.real.send(auto.res); } catch {} return; }
        Promise.resolve(obj.webSocketMessage(ws, msg)).catch((e) => console.error('[signal]', e));
      });
      ws.real.on('close', () => { if (socks.delete(ws)) obj.webSocketClose(ws, 1000, '', true); });
      ws.real.on('error', () => { if (socks.delete(ws)) obj.webSocketError(ws); });
    },
    getWebSockets(tag) { return [...socks].filter((w) => w.readyState !== 3 && (tag === undefined || w.tags.includes(tag))); },
    storage: {
      // Like the Durable Object storage API: one key or many (an array in, a Map out; an object of entries to put).
      async get(k) { return Array.isArray(k) ? new Map(k.filter((x) => kv.has(x)).map((x) => [x, structuredClone(kv.get(x))])) : structuredClone(kv.get(k)); },
      async put(k, v) { if (typeof k === 'object') for (const [a, b] of Object.entries(k)) kv.set(a, structuredClone(b)); else kv.set(k, structuredClone(v)); },
      async delete(k) { return kv.delete(k); },
      async deleteAll() { kv.clear(); },
      async deleteAlarm() { alarmAt = null; clearTimeout(alarmTimer); },
      async list({ prefix = '' } = {}) { return new Map([...kv].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)])); },
      async getAlarm() { return alarmAt; },
      async setAlarm(t) {
        alarmAt = t; clearTimeout(alarmTimer);
        alarmTimer = setTimeout(() => { alarmAt = null; obj.alarm(); }, Math.max(0, t - Date.now()));
        alarmTimer.unref?.();
      },
    },
  };
  obj = new Klass(state);
  return { obj, state };
}

/** Starts the stand-in. Serves `<path>peerjs` (WebSocket) and `<path>peerjs/id`, like the Worker. */
export async function startSignalShim({ port = 0, host = '127.0.0.1', path = '/s/' } = {}) {
  const { obj } = makeState();
  // One-time notes go through the real Worker routing, with one Drop object per note.
  const drops = new Map();
  const env = {
    ALLOWED_ORIGINS: '*',
    DROPS: { idFromName: (n) => n, get: (n) => { if (!drops.has(n)) drops.set(n, makeState(Drop).obj); return drops.get(n); } },
  };
  const wss = new WebSocketServer({ noServer: true });
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === path + 'peerjs/id') {
      res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store', 'access-control-allow-origin': req.headers.origin || '*' });
      return res.end(crypto.randomUUID());
    }
    if (u.pathname.startsWith('/d/')) {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        const body = Buffer.concat(chunks);
        const headers = { ...req.headers }; delete headers.host; delete headers.connection;
        const r = await worker.fetch(new Request('https://signal.local' + req.url, { method: req.method, headers, body: req.method === 'POST' ? body : undefined }), env);
        const out = Buffer.from(await r.arrayBuffer());
        res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(out);
      });
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  server.on('upgrade', (req, sock, head) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname !== path + 'peerjs') return sock.destroy();
    wss.handleUpgrade(req, sock, head, async (real) => {
      nextReal = real;
      const r = await obj.fetch({ url: 'https://signal.local' + req.url, headers: new Map([['Upgrade', 'websocket']]) });
      nextReal = null;
      if (r.status !== 101) real.close(1008);
    });
  });
  await new Promise((res) => server.listen(port, host, res));
  return { server, port: server.address().port, address: () => server.address(), close: () => new Promise((res) => { for (const c of wss.clients) c.terminate(); server.close(() => res()); }) };
}
export { validId };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const s = await startSignalShim({ port: +(process.env.PORT || 9000) });
  console.log('signal server (worker code) on', s.port);
}
