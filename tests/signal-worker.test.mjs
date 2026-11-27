// Unit tests for the signaling Durable Object (relay/signal.js) and its routes in the Worker,
// against a small stand-in for the Cloudflare runtime. The browser tests (npm run test:e2e)
// run the same code behind real WebSockets with the real PeerJS client.
import { test } from 'node:test';
import assert from 'node:assert/strict';

class FakeWS {
  constructor() { this.readyState = 1; this.sent = []; this.att = null; this.closedWith = null; this.tags = []; this.autoAt = null; }
  send(d) { if (this.readyState !== 1) throw new Error('closed'); this.sent.push(d); }
  close(code, why) { if (this.readyState === 3) return; this.readyState = 3; this.closedWith = [code, why]; }
  serializeAttachment(a) { this.att = structuredClone(a); }
  deserializeAttachment() { return structuredClone(this.att); }
  msgs() { return this.sent.map((s) => JSON.parse(s)); }
  last() { return JSON.parse(this.sent.at(-1)); }
}
globalThis.WebSocketRequestResponsePair = class { constructor(a, b) { this.a = a; this.b = b; } };
globalThis.WebSocketPair = class { constructor() { this[0] = new FakeWS(); this[1] = new FakeWS(); } };
const RealResponse = globalThis.Response;
globalThis.Response = class {
  constructor(body, init = {}) { this.body = body; this.status = init.status || 200; this.webSocket = init.webSocket; this.headers = new Map(Object.entries(init.headers || {})); }
};

const { Signal } = await import('../relay/signal.js');
const { default: worker } = await import('../relay/ws-relay.js');

function makeSignal() {
  const socks = [];
  const kv = new Map();
  const state = {
    alarm: null, all: socks, auto: null,
    setWebSocketAutoResponse(p) { state.auto = p; },
    getWebSocketAutoResponseTimestamp(ws) { return ws.autoAt; },
    acceptWebSocket(ws, tags = []) { ws.tags = tags; socks.push(ws); },
    getWebSockets(tag) { return socks.filter((w) => w.readyState !== 3 && (tag === undefined || w.tags.includes(tag))); },
    storage: {
      async get(k) { return structuredClone(kv.get(k)); },
      async put(k, v) { kv.set(k, structuredClone(v)); },
      async delete(k) { return kv.delete(k); },
      async list({ prefix = '' } = {}) { return new Map([...kv].filter(([k]) => k.startsWith(prefix))); },
      async getAlarm() { return state.alarm; },
      async setAlarm(t) { state.alarm = t; },
    },
    kv,
  };
  return { sig: new Signal(state), state };
}
const up = (q) => ({ url: 'https://relay.example/s/peerjs?' + new URLSearchParams(q), headers: new Map([['Upgrade', 'websocket']]) });
async function join(sig, id, token = 'tok' + id.replace(/\W/g, ''), key = 'peerjs') {
  const n = sig.state.all.length;
  const res = await sig.fetch(up({ key, id, token, version: '1.5.5' }));
  return { res, ws: sig.state.all[n] };
}
const send = (sig, ws, o) => sig.webSocketMessage(ws, typeof o === 'string' ? o : JSON.stringify(o));
const offer = (dst, extra = {}) => ({ type: 'OFFER', dst, payload: { sdp: { type: 'offer', sdp: 'v=0' }, type: 'data', connectionId: 'dc_1' }, ...extra });

test('registers with OPEN, forwards offers and answers with the sender set by the server', async () => {
  const { sig } = makeSignal();
  const { ws: host } = await join(sig, 'ghostchat-v3-abcde');
  const { ws: joiner } = await join(sig, '7b0c1d9e-1111-4222-8333-944455556666');
  assert.deepEqual(host.last(), { type: 'OPEN' });
  assert.deepEqual(joiner.last(), { type: 'OPEN' });
  // A forged "src" is replaced by the sender's real ID.
  await send(sig, joiner, offer('ghostchat-v3-abcde', { src: 'ghostchat-v3-zzzzz' }));
  const got = host.last();
  assert.equal(got.type, 'OFFER'); assert.equal(got.src, '7b0c1d9e-1111-4222-8333-944455556666'); assert.equal(got.dst, 'ghostchat-v3-abcde');
  assert.equal(got.payload.connectionId, 'dc_1');
  await send(sig, host, { type: 'ANSWER', dst: got.src, payload: { sdp: { type: 'answer' } } });
  assert.equal(joiner.last().type, 'ANSWER'); assert.equal(joiner.last().src, 'ghostchat-v3-abcde');
  await send(sig, joiner, { type: 'CANDIDATE', dst: 'ghostchat-v3-abcde', payload: { candidate: {} } });
  assert.equal(host.last().type, 'CANDIDATE');
});

test('heartbeats are answered by the platform (free); no peer discovery or other types', async () => {
  const { sig, state } = makeSignal();
  assert.equal(state.auto.a, '{"type":"HEARTBEAT"}');
  const { ws: a } = await join(sig, 'aaa');
  const { ws: b } = await join(sig, 'bbb');
  const before = b.sent.length;
  for (const t of ['HEARTBEAT', 'OPEN', 'ID-TAKEN', 'ERROR', 'PEERS', 'nonsense']) await send(sig, a, { type: t, dst: 'bbb', payload: {} });
  await send(sig, a, 'not json'); await send(sig, a, '[]'); await send(sig, a, 'null');
  assert.equal(b.sent.length, before, 'nothing forwarded');
  assert.equal(a.readyState, 1);
});

test('an ID is held by one browser: another token gets ID-TAKEN, the same token takes over', async () => {
  const { sig } = makeSignal();
  const { ws: first } = await join(sig, 'ghostchat-v3-room1', 'secret1');
  const { ws: thief } = await join(sig, 'ghostchat-v3-room1', 'other');
  assert.equal(thief.last().type, 'ID-TAKEN'); assert.equal(thief.readyState, 3);
  assert.equal(first.readyState, 1);
  const { ws: again } = await join(sig, 'ghostchat-v3-room1', 'secret1');
  assert.equal(again.last().type, 'OPEN');
  assert.equal(first.readyState, 3, 'the old socket of the same browser is closed');
  const { ws: j } = await join(sig, 'j1');
  await send(sig, j, offer('ghostchat-v3-room1'));
  assert.equal(again.last().type, 'OFFER', 'offers reach the new socket');
});

test('an ID left by a page that went silent can be taken by anyone', async () => {
  const { sig } = makeSignal();
  const { ws: gone } = await join(sig, 'ghostchat-v3-old11', 'a1');
  const a = gone.deserializeAttachment(); a.since = Date.now() - 200_000; gone.serializeAttachment(a);
  const { ws: fresh } = await join(sig, 'ghostchat-v3-old11', 'b2');
  assert.equal(fresh.last().type, 'OPEN');
  assert.equal(gone.readyState, 3);
  // A page that keeps sending heartbeats is not silent.
  const { ws: alive } = await join(sig, 'ghostchat-v3-live1', 'c3');
  const b = alive.deserializeAttachment(); b.since = Date.now() - 200_000; alive.serializeAttachment(b);
  alive.autoAt = new Date();
  const { ws: denied } = await join(sig, 'ghostchat-v3-live1', 'd4');
  assert.equal(denied.last().type, 'ID-TAKEN');
});

test('bad parameters are refused with an ERROR', async () => {
  const { sig } = makeSignal();
  for (const [q, why] of [
    [{ id: 'x', token: 't' }, 'no key'],
    [{ key: 'peerjs', token: 't' }, 'no id'],
    [{ key: 'peerjs', id: 'x' }, 'no token'],
    [{ key: 'other', id: 'x', token: 't' }, 'wrong key'],
    [{ key: 'peerjs', id: 'has space at end ', token: 't' }, 'bad id'],
    [{ key: 'peerjs', id: '<script>', token: 't' }, 'bad id'],
    [{ key: 'peerjs', id: 'x'.repeat(65), token: 't' }, 'id too long'],
    [{ key: 'peerjs', id: 'x', token: 't'.repeat(65) }, 'token too long'],
    [{ key: 'peerjs', id: 'x', token: 'a-b' }, 'bad token'],
  ]) {
    const n = sig.state.all.length;
    await sig.fetch(up(q));
    const ws = sig.state.all[n];
    assert.equal(ws.last().type, 'ERROR', why); assert.equal(ws.readyState, 3, why);
    assert.equal(sig.state.getWebSockets('p:x').length, 0, why);
  }
});

test('an offer to a peer that is not connected waits 5 s, then the sender hears EXPIRE once', async () => {
  const { sig, state } = makeSignal();
  const { ws: j } = await join(sig, 'j1');
  await send(sig, j, offer('ghostchat-v3-nobdy'));
  await send(sig, j, { type: 'CANDIDATE', dst: 'ghostchat-v3-nobdy', payload: {} });
  assert.ok(state.alarm > Date.now());
  assert.equal(j.sent.length, 1, 'only OPEN so far');
  await sig.alarm();                                  // too early: nothing expires
  assert.equal(j.sent.length, 1);
  const q = state.kv.get('q:ghostchat-v3-nobdy'); for (const m of q.items) m.at -= 6000; state.kv.set('q:ghostchat-v3-nobdy', q);
  await sig.alarm();
  assert.deepEqual(j.last(), { type: 'EXPIRE', src: 'ghostchat-v3-nobdy', dst: 'j1' });
  assert.equal(j.sent.length, 2, 'one EXPIRE per sender');
  assert.equal(state.kv.size, 0, 'nothing kept');
});

test('a peer that connects within 5 s receives the offers waiting for it', async () => {
  const { sig, state } = makeSignal();
  const { ws: j } = await join(sig, 'j1');
  await send(sig, j, offer('ghostchat-v3-late1'));
  const { ws: host } = await join(sig, 'ghostchat-v3-late1');
  assert.deepEqual(host.msgs().map((m) => m.type), ['OPEN', 'OFFER']);
  assert.equal(state.kv.size, 0);
  // LEAVE and EXPIRE for absent peers are dropped, never queued.
  await send(sig, j, { type: 'LEAVE', dst: 'nobody' }); await send(sig, j, { type: 'EXPIRE', dst: 'nobody' });
  assert.equal(state.kv.size, 0);
});

test('queues are capped per peer', async () => {
  const { sig, state } = makeSignal();
  const { ws: j } = await join(sig, 'j1');
  for (let i = 0; i < 50; i++) await send(sig, j, { type: 'CANDIDATE', dst: 'absent', payload: { i } });
  assert.equal(state.kv.get('q:absent').items.length, 32);
});

test('limits: text only, 32 KB per message, 300 messages per 10 s; LEAVE with no target closes', async () => {
  const { sig } = makeSignal();
  const { ws: a } = await join(sig, 'a1');
  await sig.webSocketMessage(a, new Uint8Array(4).buffer);
  assert.equal(a.readyState, 3); assert.equal(a.closedWith[0], 1003);
  const { ws: b } = await join(sig, 'b1');
  await send(sig, b, { type: 'CANDIDATE', dst: 'x1', payload: 'x'.repeat(33 * 1024) });
  assert.equal(b.readyState, 3); assert.equal(b.closedWith[0], 1009);
  const { ws: c } = await join(sig, 'c1');
  const { ws: d } = await join(sig, 'd1');
  for (let i = 0; i < 300; i++) await send(sig, c, { type: 'CANDIDATE', dst: 'd1', payload: {} });
  assert.equal(c.readyState, 1);
  await send(sig, c, { type: 'CANDIDATE', dst: 'd1', payload: {} });
  assert.equal(c.readyState, 3); assert.equal(c.closedWith[1], 'rate limit');
  assert.equal(d.sent.length, 301);
  await send(sig, d, { type: 'LEAVE' });
  assert.equal(d.readyState, 3);
});

test('a dead target: the sender is told LEAVE', async () => {
  const { sig } = makeSignal();
  const { ws: a } = await join(sig, 'a1');
  const { ws: b } = await join(sig, 'b1');
  b.send = () => { throw new Error('broken pipe'); };
  await send(sig, a, offer('b1'));
  assert.deepEqual(a.last(), { type: 'LEAVE', src: 'b1', dst: 'a1' });
});

test('worker: signaling routes, origin check, CORS on the ID request, needs the SIGNAL binding', async () => {
  const forwarded = [];
  const env = {
    ALLOWED_ORIGINS: 'https://me.github.io',
    ROOMS: { idFromName: (n) => n, get: () => ({ fetch: async () => new Response(null, { status: 101 }) }) },
    SIGNAL: { idFromName: (n) => n, get: (id) => ({ fetch: async () => { forwarded.push(id); return new Response(null, { status: 101 }); } }) },
  };
  const req = (path, origin, method = 'GET', upgrade = false) => ({ method, url: 'https://relay.example' + path, headers: new Map(Object.entries({ Origin: origin, Upgrade: upgrade ? 'websocket' : undefined }).filter(([, v]) => v)) });
  const id = await worker.fetch(req('/s/peerjs/id', 'https://me.github.io'), env);
  assert.equal(id.status, 200);
  assert.match(id.body, /^[0-9a-f-]{36}$/);
  assert.equal(id.headers.get('access-control-allow-origin'), 'https://me.github.io');
  assert.equal((await worker.fetch(req('/s/peerjs/id', 'https://evil.example'), env)).status, 403);
  assert.equal((await worker.fetch(req('/s/peerjs/id', 'https://me.github.io', 'POST'), env)).status, 405);
  assert.equal((await worker.fetch(req('/s/peerjs', 'https://me.github.io', 'GET', true), env)).status, 101);
  assert.deepEqual(forwarded, ['signal'], 'one signaling object for everyone');
  assert.equal((await worker.fetch(req('/s/peerjs', 'https://evil.example', 'GET', true), env)).status, 403);
  for (const p of ['/s/', '/s/peerjs/peers', '/peerjs', '/s/peerjs/']) assert.equal((await worker.fetch(req(p, 'https://me.github.io'), env)).status, 404, p);
  delete env.SIGNAL;
  assert.equal((await worker.fetch(req('/s/peerjs', 'https://me.github.io', 'GET', true), env)).status, 404, 'an old deploy without signaling says so');
});

test.after(() => { globalThis.Response = RealResponse; });
