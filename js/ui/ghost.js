// Ghosts: the playful kinds of message, shared by one-time links (drop-ui.js) and the chat
// (app.js). A meme card, a scratch card, a hold-to-view photo, a doodle that replays stroke
// by stroke, text that types or decrypts itself in, and a note that opens later.
//
// Everything is drawn with the canvas API or built with createElement: no HTML is ever
// parsed, and the pictures are our own drawings or the sender's photo, re-encoded here so
// no metadata (location, camera) leaves the device. Anything received is checked field by
// field (cleanGhost, parseStrokes) before it is used.
import { h } from './dom.js';
import { cleanLabel, cleanText, sniffImage } from './sanitize.js';
import { scramble, reducedMotion } from '../fx.js';

const SVGNS = 'http://www.w3.org/2000/svg';
const rnd = (n) => crypto.getRandomValues(new Uint32Array(1))[0] % n;   // decorative only

/** An outline icon (same style as the rest of the app) from trusted path data. */
export function icon(paths, cls = 'ico') {
  const s = document.createElementNS(SVGNS, 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('class', cls); s.setAttribute('aria-hidden', 'true');
  for (const d of paths) { const p = document.createElementNS(SVGNS, 'path'); p.setAttribute('d', d); s.append(p); }
  return s;
}
export const ICONS = {
  note: ['M5 4h14v16H5z', 'M8 9h8M8 13h8M8 17h5'],
  meme: ['M4 4h16v16H4z', 'M4 15l4.5-4.5 4 4 2.5-2.5L20 17', 'M15.5 8.5h.01'],
  scratch: ['M4 20c4-8 8-12 16-16', 'M8 20c3-5 6-8 12-11', 'M14 20c2-3 4-5 6-6'],
  hold: ['M9 11V5a2 2 0 0 1 4 0v5', 'M13 10V4a2 2 0 0 1 4 0v8', 'M9 11a2 2 0 0 0-4 0v3a8 8 0 0 0 16 0v-2'],
  doodle: ['M12 20h9', 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z'],
  later: ['M12 21a8 8 0 1 0 0-16 8 8 0 0 0 0 16z', 'M12 9v4l2.5 2', 'M9 2h6'],
  lock: ['M5 11h14v10H5z', 'M8 11V8a4 4 0 0 1 8 0v3'],
  ghost: ['M12 3a7 7 0 0 0-7 7v11l2.4-1.8 2.3 1.8 2.3-1.8 2.3 1.8 2.3-1.8L19 21V10a7 7 0 0 0-7-7z', 'M9.5 10.5h.01M14.5 10.5h.01'],
  share: ['M4 12v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7', 'M16 6l-4-4-4 4', 'M12 2v13'],
  replay: ['M3 12a9 9 0 1 0 3-6.7L3 8', 'M3 3v5h5'],
  photo: ['M4 5h16v14H4z', 'M4 16l5-5 4 4 3-3 4 4', 'M15 9h.01'],
};

// What each kind is called, and what it's for.
export const KINDS = [
  ['note', 'Note', 'Text, and a file if you like'],
  ['meme', 'Meme', 'A picture with top and bottom text'],
  ['scratch', 'Scratch', 'They rub the cover off to read it'],
  ['hold', 'Hold', 'A photo they see only while holding'],
  ['doodle', 'Doodle', 'They watch it being drawn'],
  ['later', 'Later', 'Locked until a time you pick'],
];
export const kindName = (k) => (KINDS.find(([x]) => x === k) || KINDS[0])[1];

// ───────── pictures: our own ghost, drawn on canvas ─────────
const GHOST_D = 'M20 0C9 0 0 9 0 20v28l6.7-5 6.6 5 6.7-5 6.7 5 6.6-5 6.7 5V20C40 9 31 0 20 0Z';
let ghostPath = null;
function drawGhost(x, cx, cy, size, body, eye, mode = '') {
  ghostPath ||= new Path2D(GHOST_D);
  const s = size / 48;
  x.save(); x.translate(cx - 20 * s, cy - 24 * s); x.scale(s, s);
  x.fillStyle = body; x.fill(ghostPath);
  x.fillStyle = eye; x.strokeStyle = eye;
  const eyeAt = (ex) => { x.beginPath(); x.ellipse(ex, 19.5, 3.6, 4.2, 0, 0, Math.PI * 2); x.fill(); };
  if (mode === 'shades') {
    x.fillStyle = '#FF3B1F';
    x.beginPath(); x.roundRect(6, 16.5, 12, 7, 2.5); x.roundRect(22, 16.5, 12, 7, 2.5); x.fill();
    x.fillRect(17.5, 18.5, 5, 1.4);
  } else if (mode === 'wink') {
    eyeAt(13);
    x.lineWidth = 2; x.lineCap = 'round'; x.beginPath(); x.moveTo(23.4, 20.5); x.quadraticCurveTo(27, 16.6, 30.6, 20.5); x.stroke();
    x.beginPath(); x.moveTo(15, 29); x.quadraticCurveTo(20, 32.5, 25, 29); x.stroke();
  } else { eyeAt(13); eyeAt(27); }
  x.restore();
}
const STARS = [[.12, .1], [.3, .22], [.5, .08], [.86, .42], [.18, .38], [.68, .16], [.94, .12], [.42, .3]];
export const ART = {
  moon: ['Moonlight', (x, w, H) => {
    const g = x.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#1B1F4A'); g.addColorStop(1, '#5B3A7A');
    x.fillStyle = g; x.fillRect(0, 0, w, H);
    x.fillStyle = '#F6E7B8'; x.beginPath(); x.arc(w * .76, H * .22, w * .11, 0, Math.PI * 2); x.fill();
    x.fillStyle = 'rgba(255,255,255,.75)'; for (const [a, b] of STARS) { x.beginPath(); x.arc(a * w, b * H, w * .005, 0, Math.PI * 2); x.fill(); }
    x.fillStyle = '#15112B'; x.beginPath(); x.moveTo(0, H * .8); x.quadraticCurveTo(w * .25, H * .67, w * .5, H * .77); x.quadraticCurveTo(w * .75, H * .87, w, H * .75); x.lineTo(w, H); x.lineTo(0, H); x.fill();
    drawGhost(x, w * .5, H * .55, H * .3, '#EDEBFF', '#1B1F4A');
  }],
  shades: ['Cool ghost', (x, w, H) => {
    x.fillStyle = '#FFB84D'; x.fillRect(0, 0, w, H);
    x.save(); x.translate(w / 2, H / 2); x.rotate(.32); x.fillStyle = 'rgba(255,138,61,.55)';
    for (let i = -14; i < 14; i++) x.fillRect(i * w * .09, -H, w * .04, H * 2);
    x.restore();
    drawGhost(x, w * .5, H * .53, H * .42, '#111214', '#111214', 'shades');
  }],
  pop: ['Pop', (x, w, H) => {
    x.fillStyle = '#FF8CC6'; x.fillRect(0, 0, w, H);
    x.fillStyle = 'rgba(255,79,160,.55)'; const st = w / 20;
    for (let i = 0; i < 21; i++) for (let j = 0; j < 21; j++) { x.beginPath(); x.arc(i * st + (j % 2) * st / 2, j * st, st * .18, 0, Math.PI * 2); x.fill(); }
    drawGhost(x, w * .5, H * .54, H * .42, '#FFFFFF', '#2B1030', 'wink');
  }],
  term: ['Terminal', (x, w, H) => {
    x.fillStyle = '#0A0B0C'; x.fillRect(0, 0, w, H);
    x.fillStyle = 'rgba(98,242,180,.12)'; for (let y = 0; y < H; y += H / 26) x.fillRect(0, y, w, Math.max(1, H / 400));
    drawGhost(x, w * .5, H * .53, H * .36, '#62F2B4', '#0A0B0C');
  }],
  plain: ['Plain', (x, w, H) => { x.fillStyle = '#4F5BD5'; x.fillRect(0, 0, w, H); }],
};

/** Covers the canvas with an image, cropped to fill. */
function cover(x, img, w, H) {
  const iw = img.width, ih = img.height, s = Math.max(w / iw, H / ih);
  x.drawImage(img, (w - iw * s) / 2, (H - ih * s) / 2, iw * s, ih * s);
}

let fontsReady = null;
/** The meme font (Bebas Neue, bundled) must be loaded before a canvas can use it. */
export const memeFont = () => (fontsReady ||= (document.fonts?.load('400 80px "Bebas Neue"').catch(() => {}) || Promise.resolve()));

/** Wraps text into at most two lines that fit, shrinking the size until they do. */
function fitLines(x, text, maxW, size, min) {
  const words = text.split(/\s+/).filter(Boolean);
  for (let s = size; s >= min; s -= 2) {
    x.font = `400 ${s}px "Bebas Neue", Impact, "Arial Narrow", sans-serif`;
    const lines = [];
    for (const w of words) {
      const t = lines.length ? lines[lines.length - 1] + ' ' + w : w;
      if (lines.length && x.measureText(t).width <= maxW) lines[lines.length - 1] = t; else lines.push(w);
    }
    if (lines.length <= 2 && lines.every((l) => x.measureText(l).width <= maxW)) return { lines, s };
  }
  x.font = `400 ${min}px "Bebas Neue", Impact, sans-serif`;
  return { lines: [text.slice(0, 40)], s: min };
}
function memeText(x, text, w, H, top) {
  text = text.trim().toUpperCase();
  if (!text) return;
  const { lines, s } = fitLines(x, text, w * .9, Math.round(w * .13), Math.round(w * .06));
  x.textAlign = 'center'; x.textBaseline = top ? 'top' : 'bottom';
  x.lineJoin = 'round'; x.lineWidth = s * .14; x.strokeStyle = '#000'; x.fillStyle = '#fff';
  const lh = s * .98;
  lines.forEach((l, i) => {
    const y = top ? H * .045 + i * lh : H * .955 - (lines.length - 1 - i) * lh;
    x.strokeText(l, w / 2, y); x.fillText(l, w / 2, y);
  });
}
/** Draws a meme card: art (or a photo) with top and bottom text. */
export function drawMeme(canvas, { art = 'moon', img = null, top = '', bottom = '' }) {
  const x = canvas.getContext('2d'), w = canvas.width, H = canvas.height;
  x.clearRect(0, 0, w, H);
  if (img) {
    cover(x, img, w, H);
    const g = x.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, 'rgba(0,0,0,.28)'); g.addColorStop(.25, 'rgba(0,0,0,0)'); g.addColorStop(.75, 'rgba(0,0,0,0)'); g.addColorStop(1, 'rgba(0,0,0,.28)');
    x.fillStyle = g; x.fillRect(0, 0, w, H);
  } else (ART[art] || ART.moon)[1](x, w, H);
  memeText(x, top, w, H, true);
  memeText(x, bottom, w, H, false);
}
/** A small picture of one art template, for the picker. */
export function artThumb(key, size = 120) {
  const c = h('canvas'); c.width = c.height = size;
  ART[key][1](c.getContext('2d'), size, size);
  return c;
}

export const canvasBytes = (canvas, type = 'image/png', q) => new Promise((res, rej) =>
  canvas.toBlob(async (b) => { if (!b) return rej(new Error('encode')); res(new Uint8Array(await b.arrayBuffer())); }, type, q));

/**
 * A photo from the device, decoded and re-encoded as JPEG (max 1600 px a side). Re-encoding
 * drops everything but the pixels: no location, no camera details. Refuses non-images.
 */
export async function loadPhoto(file, max = 1600) {
  const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  if (!sniffImage(head)) throw new Error('not-image');
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const s = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = h('canvas'); c.width = Math.max(1, Math.round(bmp.width * s)); c.height = Math.max(1, Math.round(bmp.height * s));
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close?.();
  const bytes = await canvasBytes(c, 'image/jpeg', .86);
  return { bytes, canvas: c };
}

// ───────── doodles ─────────
// Strokes travel as [ink, width, x, y, t, x, y, t, …]: whole numbers, x 0–800, y 0–600, t in ms.
export const INK = ['#111214', '#FF3B1F', '#4F5BD5', '#12A150', '#F59E0B', '#A855F7'];
export const PAD_W = 800, PAD_H = 600, PAPER = '#FBFAF7';
const MAX_STROKES = 200, MAX_POINTS = 4000, MAX_T = 120_000;

export function parseStrokes(raw) {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_STROKES) return null;
  let n = 0;
  const out = [];
  for (const s of raw) {
    if (!Array.isArray(s) || s.length < 5 || (s.length - 2) % 3) return null;
    const [c, w] = s;
    if (!Number.isInteger(c) || c < 0 || c >= INK.length || !Number.isInteger(w) || w < 2 || w > 30) return null;
    const p = [];
    for (let i = 2; i < s.length; i += 3) {
      const [x, y, t] = [s[i], s[i + 1], s[i + 2]];
      if (![x, y, t].every(Number.isInteger) || x < 0 || x > PAD_W || y < 0 || y > PAD_H || t < 0 || t > MAX_T) return null;
      p.push([x, y, t]);
    }
    n += p.length;
    if (n > MAX_POINTS) return null;
    out.push({ c, w, p });
  }
  return out;
}
export const packStrokes = (strokes) => strokes.map((s) => [s.c, s.w, ...s.p.flat()]);

function strokeTo(x, s, n) {
  if (!n) return;
  x.strokeStyle = INK[s.c]; x.lineWidth = s.w; x.lineCap = 'round'; x.lineJoin = 'round';
  x.beginPath(); x.moveTo(s.p[0][0], s.p[0][1]);
  for (let i = 1; i < n; i++) x.lineTo(s.p[i][0], s.p[i][1]);
  if (n === 1) x.lineTo(s.p[0][0] + .1, s.p[0][1]);
  x.stroke();
}
/** Draws strokes onto a canvas of any size (scaled from the 800×600 pad). upTo: ms into the drawing. */
export function drawStrokes(canvas, strokes, upTo = Infinity) {
  const x = canvas.getContext('2d');
  x.setTransform(1, 0, 0, 1, 0, 0);
  x.fillStyle = PAPER; x.fillRect(0, 0, canvas.width, canvas.height);
  x.setTransform(canvas.width / PAD_W, 0, 0, canvas.height / PAD_H, 0, 0);
  for (const s of strokes) strokeTo(x, s, upTo === Infinity ? s.p.length : s.p.filter((q) => q[2] <= upTo).length);
  x.setTransform(1, 0, 0, 1, 0, 0);
}
/** Replays a drawing at the speed it was made (long pauses shortened). Returns a stop function. */
export function replayStrokes(canvas, strokes, onDone) {
  // Squeeze pauses between strokes to at most 400 ms, so a slow drawer's breaks don't drag.
  let shift = 0, last = 0;
  const timed = strokes.map((s) => {
    const gap = s.p[0][2] - last;
    if (gap > 400) shift += gap - 400;
    const p = s.p.map(([x, y, t]) => [x, y, t - shift]);
    last = s.p[s.p.length - 1][2];
    return { ...s, p };
  });
  const end = Math.max(1, ...timed.map((s) => s.p[s.p.length - 1][2]));
  if (reducedMotion()) { drawStrokes(canvas, timed); onDone?.(); return () => {}; }
  const speed = Math.max(1, end / 6000);   // never longer than about six seconds
  let raf = 0; const t0 = performance.now();
  const step = (now) => {
    const t = (now - t0) * speed;
    drawStrokes(canvas, timed, t);
    if (t < end && canvas.isConnected) raf = requestAnimationFrame(step); else { drawStrokes(canvas, timed); onDone?.(); }
  };
  raf = requestAnimationFrame(step);
  return () => cancelAnimationFrame(raf);
}

/** The drawing pad: records strokes with their timing, so the other side can watch it drawn. */
export class DoodlePad {
  constructor(canvas, { onChange } = {}) {
    this.c = canvas; this.strokes = []; this.ink = 0; this.width = 9; this.onChange = onChange; this.t0 = 0; this.cur = null;
    const at = (e) => { const r = canvas.getBoundingClientRect(); return [Math.round(Math.max(0, Math.min(PAD_W, (e.clientX - r.left) / r.width * PAD_W))), Math.round(Math.max(0, Math.min(PAD_H, (e.clientY - r.top) / r.height * PAD_H)))]; };
    const now = () => Math.min(MAX_T, Math.round(performance.now() - this.t0));
    canvas.addEventListener('pointerdown', (e) => {
      if (this.points() >= MAX_POINTS || this.strokes.length >= MAX_STROKES) return this.onChange?.('full');
      e.preventDefault(); canvas.setPointerCapture(e.pointerId);
      if (!this.strokes.length) this.t0 = performance.now();
      this.cur = { c: this.ink, w: this.width, p: [[...at(e), now()]] };
      this.strokes.push(this.cur); this.draw();
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!this.cur) return;
      if (this.points() >= MAX_POINTS) { this.cur = null; return this.onChange?.('full'); }
      const p = at(e), q = this.cur.p[this.cur.p.length - 1];
      if (Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) < 3) return;   // skip jitter, keeps the data small
      this.cur.p.push([...p, now()]); this.draw();
    });
    const up = () => { if (this.cur) { this.cur = null; this.onChange?.(); } };
    canvas.addEventListener('pointerup', up); canvas.addEventListener('pointercancel', up);
    this.draw();
  }
  points() { return this.strokes.reduce((n, s) => n + s.p.length, 0); }
  draw() { drawStrokes(this.c, this.strokes); }
  undo() { this.strokes.pop(); this.draw(); this.onChange?.(); }
  clear() { this.strokes = []; this.draw(); this.onChange?.(); }
  isEmpty() { return !this.strokes.length; }
  data() { return packStrokes(this.strokes); }
}
/** Ink swatches, width and undo/clear, wired to a pad. */
export function inkBar(pad, host) {
  host.replaceChildren();
  const sw = h('div', 'gh-swatches'); sw.setAttribute('role', 'radiogroup'); sw.setAttribute('aria-label', 'Ink');
  INK.forEach((c, i) => {
    const b = h('button', 'gh-sw'); b.type = 'button'; b.style.background = c;
    b.setAttribute('role', 'radio'); b.setAttribute('aria-label', ['Black', 'Red', 'Blue', 'Green', 'Amber', 'Violet'][i]);
    b.setAttribute('aria-checked', String(i === pad.ink));
    b.onclick = () => { pad.ink = i; for (const x of sw.children) x.setAttribute('aria-checked', String(x === b)); };
    sw.append(b);
  });
  const sz = h('button', 'btn btn-ghost btn-sm gh-size', 'Thin'); sz.type = 'button';
  const sizes = [[5, 'Thin'], [9, 'Medium'], [16, 'Thick']];
  const paint = () => { sz.textContent = sizes.find(([w]) => w === pad.width)[1]; };
  pad.width = 9; paint();
  sz.onclick = () => { const i = sizes.findIndex(([w]) => w === pad.width); pad.width = sizes[(i + 1) % sizes.length][0]; paint(); };
  const undo = h('button', 'btn btn-ghost btn-sm', 'Undo'); undo.type = 'button'; undo.onclick = () => pad.undo();
  const clr = h('button', 'btn btn-ghost btn-sm', 'Clear'); clr.type = 'button'; clr.onclick = () => pad.clear();
  host.append(sw, h('span', 'gh-sp'), sz, undo, clr);
}

// ───────── scratch cards ─────────
export const COVERS = [['fog', 'Fog'], ['foil', 'Foil'], ['static', 'Static']];
/** Text under a cover the reader rubs off. When about half is gone the rest lifts by itself. */
export function scratchCard(host, text, coverKind, onDone) {
  const box = h('div', 'gh-scratch');
  const under = h('p', 'gh-under'); under.textContent = text;
  const c = h('canvas'); c.width = 720; c.height = 480; c.setAttribute('aria-label', 'Scratch to reveal');
  box.append(under, c); host.append(box);
  const x = c.getContext('2d'), W = c.width, H = c.height;
  if (coverKind === 'foil') {
    const g = x.createLinearGradient(0, 0, W, H); g.addColorStop(0, '#9CA3AF'); g.addColorStop(.5, '#EEF0F3'); g.addColorStop(1, '#9CA3AF');
    x.fillStyle = g; x.fillRect(0, 0, W, H);
    x.strokeStyle = 'rgba(255,255,255,.35)'; x.lineWidth = 2; for (let i = -H; i < W; i += 14) { x.beginPath(); x.moveTo(i, 0); x.lineTo(i + H, H); x.stroke(); }
  } else if (coverKind === 'static') {
    const d = x.createImageData(W, H); const u = crypto.getRandomValues(new Uint8Array(W * H));
    for (let i = 0; i < u.length; i++) { const v = u[i]; d.data[i * 4] = d.data[i * 4 + 1] = d.data[i * 4 + 2] = v; d.data[i * 4 + 3] = 255; }
    x.putImageData(d, 0, 0);
  } else {
    const g = x.createRadialGradient(W / 2, H / 2, 30, W / 2, H / 2, W * .75); g.addColorStop(0, '#2B3036'); g.addColorStop(1, '#0B0C0E');
    x.fillStyle = g; x.fillRect(0, 0, W, H);
    for (let i = 0; i < 70; i++) { x.fillStyle = `rgba(98,242,180,${(rnd(60) + 5) / 1000})`; x.beginPath(); x.arc(rnd(W), rnd(H), 30 + rnd(90), 0, Math.PI * 2); x.fill(); }
  }
  x.fillStyle = coverKind === 'foil' ? 'rgba(17,18,20,.6)' : 'rgba(255,255,255,.8)';
  x.font = '600 26px Manrope, system-ui, sans-serif'; x.textAlign = 'center'; x.textBaseline = 'middle';
  x.fillText('Scratch here', W / 2, H / 2);
  x.globalCompositeOperation = 'destination-out'; x.lineWidth = 64; x.lineCap = 'round'; x.lineJoin = 'round';
  let last = null, done = false;
  const at = (e) => { const r = c.getBoundingClientRect(); return [(e.clientX - r.left) / r.width * W, (e.clientY - r.top) / r.height * H]; };
  const cleared = () => { const d = x.getImageData(0, 0, W, H).data; let n = 0; for (let i = 3; i < d.length; i += 64) if (d[i] < 20) n++; return n / (d.length / 64); };
  const finish = () => { if (done) return; done = true; c.classList.add('is-lifting'); setTimeout(() => { c.remove(); onDone?.(); }, reducedMotion() ? 0 : 450); };
  c.addEventListener('pointerdown', (e) => { e.preventDefault(); c.setPointerCapture(e.pointerId); last = at(e); x.beginPath(); x.arc(last[0], last[1], 32, 0, Math.PI * 2); x.fill(); });
  c.addEventListener('pointermove', (e) => { if (!last || done) return; const p = at(e); x.beginPath(); x.moveTo(...last); x.lineTo(...p); x.stroke(); last = p; });
  const up = () => { last = null; if (!done && cleared() > .5) finish(); };
  c.addEventListener('pointerup', up); c.addEventListener('pointercancel', up);
  // Keyboard: Space or Enter reveals at once.
  c.tabIndex = 0; c.addEventListener('keydown', (e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); finish(); } });
  return box;
}

// ───────── hold to view ─────────
/**
 * A photo that shows only while it's pressed (or Space is held). The seconds count down only
 * while it's showing; at zero it's gone and onDone runs.
 */
export function holdView(host, url, secs, onDone, { caption = '' } = {}) {
  const box = h('div', 'gh-hold'); box.tabIndex = 0;
  box.setAttribute('role', 'button'); box.setAttribute('aria-label', `Photo. Press and hold to see it, ${secs} seconds in all.`);
  const img = h('img'); img.src = url; img.alt = caption || 'Photo'; img.draggable = false;
  const tip = h('div', 'gh-hold-tip');
  tip.append(icon(ICONS.hold), h('b', null, 'Press and hold'), h('span', null, `${secs} seconds of looking, then it's gone`));
  const cap = h('div', 'gh-hold-cap', caption); cap.hidden = !caption;
  const ring = document.createElementNS(SVGNS, 'svg'); ring.setAttribute('viewBox', '0 0 40 40'); ring.setAttribute('class', 'gh-ring'); ring.setAttribute('aria-hidden', 'true');
  const bg = document.createElementNS(SVGNS, 'circle'), fg = document.createElementNS(SVGNS, 'circle'), tx = document.createElementNS(SVGNS, 'text');
  for (const c of [bg, fg]) { c.setAttribute('cx', '20'); c.setAttribute('cy', '20'); c.setAttribute('r', '16'); }
  bg.setAttribute('class', 'bg'); fg.setAttribute('class', 'fg'); fg.setAttribute('stroke-dasharray', '100.5'); fg.setAttribute('stroke-dashoffset', '0');
  tx.setAttribute('x', '20'); tx.setAttribute('y', '20'); tx.textContent = String(secs);
  ring.append(bg, fg, tx);
  box.append(img, tip, cap, ring); host.append(box);
  const total = secs * 1000; let left = total, t = 0, raf = 0, over = false;
  const loop = (now) => {
    left -= now - t; t = now;
    fg.setAttribute('stroke-dashoffset', (100.5 * (1 - Math.max(0, left) / total)).toFixed(1));
    tx.textContent = String(Math.max(0, Math.ceil(left / 1000)));
    if (left <= 0) { over = true; box.classList.remove('is-on'); img.removeAttribute('src'); onDone?.(); return; }
    raf = requestAnimationFrame(loop);
  };
  const on = (e) => { e.preventDefault(); if (over || box.classList.contains('is-on')) return; box.classList.add('is-on'); t = performance.now(); raf = requestAnimationFrame(loop); };
  const off = () => { box.classList.remove('is-on'); cancelAnimationFrame(raf); };
  box.addEventListener('pointerdown', on);
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) box.addEventListener(ev, off);
  box.addEventListener('keydown', (e) => { if (e.key === ' ' || e.key === 'Enter') on(e); });
  box.addEventListener('keyup', off);
  box.addEventListener('contextmenu', (e) => e.preventDefault());
  addEventListener('blur', off);
  document.addEventListener('visibilitychange', () => { if (document.hidden) off(); });
  return box;
}

// ───────── text that arrives ─────────
export const FX = [['plain', 'Plain'], ['type', 'Typed'], ['decrypt', 'Decrypt'], ['glitch', 'Glitch']];
const G = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789#%&*+=<>/';
/** Writes text into el with an effect. Always ends with exactly `text` in el (via textContent). */
export function typeIn(el, text, fx) {
  if (reducedMotion() || fx === 'plain' || !text) { el.textContent = text; return Promise.resolve(); }
  if (fx === 'decrypt') return scramble(el, text, { duration: Math.min(2200, 500 + text.length * 18) });
  return new Promise((res) => {
    if (fx === 'glitch') {
      let n = 0;
      const step = () => {
        if (!el.isConnected || n++ >= 16) { el.textContent = text; el.classList.remove('gh-glitching'); return res(); }
        el.classList.add('gh-glitching');
        el.textContent = [...text].map((c) => c !== ' ' && rnd(100) < 22 ? G[rnd(G.length)] : c).join('');
        setTimeout(step, 70);
      };
      return step();
    }
    const chars = [...text]; let i = 0;
    el.classList.add('gh-typing');
    const step = () => {
      if (!el.isConnected || i >= chars.length) { el.textContent = text; el.classList.remove('gh-typing'); return res(); }
      i++; el.textContent = chars.slice(0, i).join('');
      setTimeout(step, /[.,!?\n]/.test(chars[i - 1]) ? 240 : Math.max(12, 40 - chars.length / 20));
    };
    step();
  });
}

// ───────── time ─────────
export function fmtCountdown(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000)), d = Math.floor(s / 86400), hh = Math.floor(s % 86400 / 3600), mm = Math.floor(s % 3600 / 60), ss = s % 60;
  const p = (n) => String(n).padStart(2, '0');
  return d ? `${d}d ${p(hh)}:${p(mm)}` : `${p(hh)}:${p(mm)}:${p(ss)}`;
}
export const fmtWhen = (t) => new Date(t).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

// ───────── what a received ghost may contain ─────────
const PICTO = /^\p{Extended_Pictographic}/u;
/** A ghost spec from a note, checked field by field; null if it isn't one. */
export function cleanGhost(g) {
  if (!g || typeof g !== 'object' || Array.isArray(g)) return null;
  const k = g.k;
  if (!['meme', 'scratch', 'hold', 'doodle', 'typed', 'later'].includes(k)) return null;
  const out = { k };
  if (g.from && typeof g.from === 'object') {
    const n = cleanLabel(String(g.from.n || ''), 24).trim();
    const a = typeof g.from.a === 'string' && g.from.a.length <= 16 && PICTO.test(g.from.a) ? g.from.a : '👻';
    if (n) out.from = { n, a };
  }
  if (k === 'scratch') out.cover = COVERS.some(([c]) => c === g.cover) ? g.cover : 'fog';
  if (k === 'hold') { out.secs = [3, 5, 10].includes(g.secs) ? g.secs : 5; out.cap = cleanText(String(g.cap || ''), 80).replace(/\s+/g, ' ').trim(); }
  if (k === 'typed') out.fx = FX.some(([f]) => f === g.fx) ? g.fx : 'type';
  if (k === 'doodle') { out.strokes = parseStrokes(g.s); if (!out.strokes) return null; }
  return out;
}

/** Witty but plain headlines for the sealed screen, by kind. */
const LINES = {
  note: [['Sealed and ready.', 'One read, then it\'s gone.'], ['Your note is ready.', 'Whoever opens it first can read it, once.']],
  typed: [['Words in the chamber.', 'It types itself out in front of them, once.'], ['Encrypted. Obviously.', 'It arrives with a flourish, then it\'s gone.']],
  meme: [['Meme loaded.', 'One look and it\'s gone. Choose your audience wisely.'], ['Peak comedy, sealed.', 'They get exactly one laugh out of this.']],
  scratch: [['Fogged up.', 'They\'ll have to scratch for it.'], ['Secret under wraps.', 'Rub, reveal, gone.']],
  hold: [['{s} seconds of fame.', 'They only see it while they hold on.'], ['Blink and it\'s gone.', '{s} seconds, counted only while they look.']],
  doodle: [['Masterpiece sealed.', 'They\'ll watch every stroke, once.'], ['Art, but temporary.', 'Replayed line by line, then wiped.']],
  later: [['Time-locked.', 'It opens {at}. Not a second before.']],
};
export function headline(kind, vars = {}) {
  const set = LINES[kind] || LINES.note, [a, b] = set[rnd(set.length)];
  const f = (s) => s.replace('{s}', vars.secs ?? '').replace('{at}', vars.at ?? 'later');
  return [f(a), f(b)];
}
