// Look: colour theme, text style, message layout and the ciphertext strip. Every choice
// lasts for this tab only: nothing is written to storage.
import { $, h } from './dom.js';

// ── colour themes: one layout, several palettes. Auto follows the device's light/dark
// setting. The choice lasts for this tab only: nothing is written to storage. ──
const THEMES = [
  ['auto', 'Auto', ['#F1F0EC', '#0A0B0C', '#62F2B4']],
  ['signal', 'Signal', ['#F1F0EC', '#111214', '#FF3B1F']],
  ['phosphor', 'Phosphor', ['#0A0B0C', '#62F2B4', '#E6ECE8']],
  ['aurora', 'Aurora', ['#0B0820', '#6D4AFF', '#F472B6']],
  ['daylight', 'Daylight', ['#F6F1EA', '#14151A', '#E8590C']],
  ['graphite', 'Graphite', ['#0E1012', '#45D69A', '#E8EAED']],
  ['ledger', 'Ledger', ['#13110F', '#8CC7B0', '#E0A458']],
  ['vault', 'Vault', ['#0A0C10', '#7AA2FF', '#E6E9EF']],
  ['apple', 'Apple', ['#FFFFFF', '#0A6CF0', '#E9E9EB']],
  ['haven', 'Haven', ['#F3F3F0', '#0B6B6B', '#FFFFFF']],
  ['telegram', 'Telegram', ['#CFE0B4', '#2479C9', '#E3FBD0']],
];
let theme = 'auto';
let typeStyle;
export function applyTheme(t) {
  theme = THEMES.some(([id]) => id === t) ? t : 'auto';
  if (theme === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  const chrome = getComputedStyle(document.documentElement).getPropertyValue('--chrome').trim();
  for (const m of document.querySelectorAll('meta[name="theme-color"]')) m.content = chrome;
  for (const b of document.querySelectorAll('[data-theme-picker] button')) b.setAttribute('aria-checked', String(b.dataset.t === theme));
  // Links to the info pages carry the theme in the fragment (never sent to a server).
  for (const a of document.querySelectorAll('a[href]')) {
    const m = /^(guide|security|legal)\.html(#theme=[a-z]+)?$/.exec(a.getAttribute('href'));
    if (m) a.setAttribute('href', `${m[1]}.html${theme === 'auto' ? '' : '#theme=' + theme}`);
  }
  applyType(typeStyle);
}
// ── text style: separate from colour. Auto picks what suits the theme (dot-matrix for the
// hacker palettes, clean type for the softer ones). Also lasts for this tab only. ──
const TYPES = [['auto', 'Auto'], ['terminal', 'Terminal'], ['clean', 'Clean'], ['mono', 'Mono']];
const THEME_TYPE = { signal: 'terminal', phosphor: 'terminal', graphite: 'terminal', vault: 'mono', aurora: 'clean', daylight: 'clean', ledger: 'clean', apple: 'clean', haven: 'clean', telegram: 'clean' };
typeStyle = 'auto';
export function applyType(t) {
  typeStyle = TYPES.some(([id]) => id === t) ? t : 'auto';
  const eff = typeStyle === 'auto' ? THEME_TYPE[theme] || 'terminal' : typeStyle;
  if (eff === 'terminal') delete document.documentElement.dataset.type; else document.documentElement.dataset.type = eff;
  for (const b of document.querySelectorAll('[data-type-picker] button')) {
    b.setAttribute('aria-checked', String(b.dataset.ty === typeStyle));
    if (b.dataset.ty === 'auto') b.title = 'Matches the theme: ' + eff[0].toUpperCase() + eff.slice(1);
  }
}
// ── message layout: bubbles, or lines (a left-aligned log). Lasts for this tab only. ──
const LAYOUTS = [['bubbles', 'Bubbles'], ['lines', 'Lines']];
let layout = 'bubbles';
export function applyLayout(l) {
  layout = LAYOUTS.some(([id]) => id === l) ? l : 'bubbles';
  if (layout === 'bubbles') delete document.documentElement.dataset.layout; else document.documentElement.dataset.layout = layout;
  for (const b of document.querySelectorAll('[data-layout-picker] button')) b.setAttribute('aria-checked', String(b.dataset.ly === layout));
}

/** Builds the pickers, wires the strip toggle and applies the default look. */
export function initAppearance() {
  for (const grid of document.querySelectorAll('[data-type-picker]')) {
    for (const [id, label] of TYPES) {
      const b = h('button', null, label);
      b.type = 'button'; b.dataset.ty = id; b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(id === 'auto'));
      b.onclick = () => applyType(id);
      grid.append(b);
    }
  }
  for (const grid of document.querySelectorAll('[data-theme-picker]')) {
    for (const [id, label, [bg, a, b]] of THEMES) {
      const btn = h('button', 'th');
      btn.type = 'button'; btn.dataset.t = id; btn.setAttribute('role', 'radio'); btn.setAttribute('aria-checked', 'false');
      const sw = h('span', 'th-sw');
      sw.style.background = id === 'auto' ? `linear-gradient(135deg, ${bg} 50%, ${a} 50%)` : bg;
      const dotA = h('i'); dotA.style.background = id === 'auto' ? b : a;
      const dotB = h('b'); dotB.style.background = id === 'auto' ? '#111214' : b;
      sw.append(dotA, dotB);
      btn.append(sw, h('span', 'th-name', label));
      btn.onclick = () => applyTheme(id);
      grid.append(btn);
    }
  }
  matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => { if (theme === 'auto') applyTheme('auto'); });
  for (const grid of document.querySelectorAll('[data-layout-picker]')) {
    for (const [id, label] of LAYOUTS) {
      const b = h('button', null, label);
      b.type = 'button'; b.dataset.ly = id; b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(id === layout));
      b.onclick = () => applyLayout(id);
      grid.append(b);
    }
  }
  $('optWire').onchange = (e) => document.documentElement.classList.toggle('no-wire', !e.target.checked);
  // On a phone the strip takes two lines from a small screen, so it starts hidden there (the
  // toggle under Theme brings it back; like every look setting, it lasts for this tab only).
  if (matchMedia('(max-width: 600px) and (pointer: coarse)').matches) { $('optWire').checked = false; document.documentElement.classList.add('no-wire'); }
  applyTheme('auto');
}
