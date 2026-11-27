// Sheets: bottom sheets on phones, centred dialogs on larger screens. One open at a time;
// focus moves in, stays inside while open, and returns to whatever opened it.
import { $ } from './dom.js';

let openSheetEl = null, sheetOpener = null;
export function openSheet(id, opener) {
  const sh = $(id);
  if (!sh || openSheetEl === sh) return;
  if (openSheetEl) closeSheet(true);
  openSheetEl = sh; sheetOpener = opener || document.activeElement;
  $('sheetScrim').hidden = false; sh.hidden = false;
  requestAnimationFrame(() => { $('sheetScrim').classList.add('is-on'); sh.classList.add('is-on'); });
  setTimeout(() => (sh.querySelector('[aria-checked="true"], input:checked') || sh.querySelector('button, input'))?.focus({ preventScroll: true }), 60);
}
export function closeSheet(instant) {
  const sh = openSheetEl;
  if (!sh) return;
  openSheetEl = null;
  sh.classList.remove('is-on'); $('sheetScrim').classList.remove('is-on');
  sh.style.transform = '';
  const done = () => { if (openSheetEl !== sh) sh.hidden = true; if (!openSheetEl) $('sheetScrim').hidden = true; };
  if (instant || matchMedia('(prefers-reduced-motion: reduce)').matches) done(); else setTimeout(done, 260);
  sheetOpener?.focus?.({ preventScroll: true }); sheetOpener = null;
}

export const sheetIsOpen = () => !!openSheetEl;

/** Wires every [data-sheet] opener and [data-close-sheet] button, the scrim, drag-to-dismiss and the focus trap. */
export function initSheets() {
  for (const b of document.querySelectorAll('[data-sheet]')) b.addEventListener('click', () => openSheet(b.dataset.sheet, b));
  for (const b of document.querySelectorAll('[data-close-sheet]')) b.addEventListener('click', () => closeSheet());
  $('sheetScrim').addEventListener('click', () => closeSheet());
  for (const sh of document.querySelectorAll('.sheet')) { // drag the grip down to dismiss (phones)
    let y0 = null, dy = 0;
    sh.addEventListener('touchstart', (e) => { if (e.target.closest('.sheet-grip, .sheet-title')) { y0 = e.touches[0].clientY; dy = 0; sh.style.transition = 'none'; } }, { passive: true });
    sh.addEventListener('touchmove', (e) => { if (y0 === null) return; dy = Math.max(0, e.touches[0].clientY - y0); sh.style.transform = `translateY(${dy}px)`; }, { passive: true });
    sh.addEventListener('touchend', () => { if (y0 === null) return; y0 = null; sh.style.transition = ''; if (dy > 90) closeSheet(); else sh.style.transform = ''; }, { passive: true });
  }
  // Keep keyboard focus inside an open sheet.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab' || !openSheetEl) return;
    const f = [...openSheetEl.querySelectorAll('button, input, summary, [tabindex]:not([tabindex="-1"])')].filter((x) => x.offsetParent !== null && !x.disabled);
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });
}
