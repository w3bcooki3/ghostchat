# Running your own copy

For developers and self-hosters. If you just want to chat, open [Ghost Chat](https://w3bcooki3.github.io/ghostchat/).

## Host it on GitHub Pages
1. Fork the repository.
2. **Settings → Pages → Deploy from a branch**, then choose `main` and `/ (root)`.
3. Deploy your own Worker (see [relay/README.md](../relay/README.md)) and point `js/config.js` at it. One Worker on Cloudflare's free plan, with no payment card, runs everything the app needs besides the page itself: the introduction server (signaling), the relay, and one-time notes. Nothing else from a third party is involved except Cloudflare's STUN server.

The site is static: `index.html`, `css/`, `js/`, `fonts/` and `vendor/`. It works on any static host. If your host reads `_headers` (Cloudflare Pages, Netlify), security headers are applied too. If you change the Worker's address or add a TURN endpoint, update `connect-src` in **both** `index.html` and `_headers` (the Worker needs its `https://` and `wss://` origins); `npm test` checks they match.

**Order matters when the Worker changes:** deploy the Worker first, then the site. Until the Worker has signaling, new chats fall back to the relay, and one-time notes are unavailable.

## Single-file build
```bash
npm run build
```
This writes `dist/ghostchat.html`, one self-contained file with everything inlined and a hash-based Content-Security-Policy, plus `dist/SHA256SUMS`. The build is deterministic, so anyone can rebuild and compare hashes against a release.

## Run it locally
```bash
npm install
npm run serve:local     # the app, plus the real Worker code (signaling and notes) on a local port
```

## Tests
```bash
npm test                # unit tests: protocol, session, connectivity, project integrity (imports, CSP vs _headers)
npm run test:e2e        # real-browser tests: two Chromium windows chatting, notes, plus network failure cases
# against the Worker in Cloudflare's own runtime instead of the stand-in:
(cd relay && npx wrangler dev --var ALLOWED_ORIGINS:'*' --port 9311) &  GC_SIGNAL=external node tests/e2e.mjs
```

## Project layout
| Path | What's there |
|---|---|
| `index.html`, `css/app.css`, `js/app.js` | The app and its interface |
| `js/drop.js`, `js/ui/drop-ui.js` | One-time notes: sealing, links, and their two screens |
| `js/protocol.js` | Key exchange, ratchet and message encryption |
| `js/session.js`, `js/relay.js`, `js/local.js`, `js/ice.js` | Connecting: direct WebRTC, the relay fallback and same-device tabs |
| `js/ui/` | Rendering, sanitising, files, links, sheets and appearance |
| `guide.html`, `security.html`, `legal.html` | How it works, Who can read what, Privacy & terms |
| `relay/` | The Cloudflare Worker: relay (`ws-relay.js`), signaling (`signal.js`) and notes (`drop.js`) |
| `vendor/` | Pinned PeerJS, ML-KEM and QR libraries, with their licenses |
| `fonts/` | Doto, Manrope and JetBrains Mono (SIL Open Font License) |
| `tools/build.mjs` | The single-file build |
| `tests/` | Unit and browser tests |
| `_headers` | Security headers for Netlify / Cloudflare Pages |
| `.github/workflows/ci.yml` | CI: unit tests, reproducible build check, browser tests |
| `.github/workflows/release.yml` | Tag `v*` to publish a checked single-file release with a signed build attestation |

The protocol is specified in [SECURITY.md](../SECURITY.md), and review history is in [AUDIT.md](AUDIT.md).
