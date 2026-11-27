// Links in text from someone else: drawn as text nodes and anchors (never parsed as HTML),
// http(s) only, and never opened on a single click without showing where they really go.
import { h, confirmDialog } from './dom.js';
import { parseLink } from './sanitize.js';

// Linkify http(s) URLs as text nodes + anchors — no HTML parsing.
export function fillText(el, text) {
  const re = /\bhttps?:\/\/[^\s<>"']+/gi;
  let last = 0, m;
  while ((m = re.exec(text))) {
    let url = m[0].replace(/[).,;:!?]+$/, '');
    if (m.index > last) el.append(text.slice(last, m.index));
    const u = parseLink(url);
    if (u) {
      const a = h('a', null, url); a.href = u.href; a.target = '_blank'; a.rel = 'noopener noreferrer nofollow';
      a.addEventListener('click', (e) => { e.preventDefault(); openLink(u); });
      // Middle-click and dragging out would open it without the check: route them through it too.
      a.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); openLink(u); } });
      a.draggable = false; a.addEventListener('dragstart', (e) => e.preventDefault());
      el.append(a);
    } else el.append(url);
    last = m.index + url.length;
    re.lastIndex = last;
  }
  if (last < text.length) el.append(text.slice(last));
}
/**
 * Links never open on a single click: the dialog shows where it really goes (the hostname in
 * ASCII, so look-alike Unicode domains show as xn--…) and that leaving reveals your IP.
 */
export async function openLink(u) {
  const host = u.hostname;
  const lookalike = host.split('.').some((p) => p.startsWith('xn--'));
  // "https://bank.example@evil.example/" goes to evil.example: the part before @ is a disguise.
  const disguised = !!(u.username || u.password);
  const ok = await confirmDialog('Open this link?',
    `It goes to ${host}. ` +
    (disguised ? 'Careful: the address puts other text before an @ sign to look like a different site; it really goes to ' + host + '. ' : '') +
    (lookalike ? 'Careful: this address uses look-alike characters and may imitate another site. ' : '') +
    'It opens in a new tab outside Ghost Chat, and that site will see your IP address.', 'Open link', { danger: lookalike || disguised, detail: u.href });
  if (ok) window.open(u.href, '_blank', 'noopener,noreferrer');
}
