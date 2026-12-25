# Fork notes

Self-use fork of `zkn9797/tvbox-web`. It adds FongMi-style browsing, config adding, HLS ad filtering, and FongMi-compatible history sync.

## Rules

1. Add only requested or regularly used features.
2. Fix root causes. Do not use DOM rewriting, retry timers, or magic sizes to hide a bug.
3. Keep `git merge upstream/main` low-conflict.
   - Before editing an upstream file, use a fork-only file or an existing hook if possible.
   - Fork features live in `server/ext/*.js`, `public/ext.js`, `public/ext.css`, `public/favicon.svg`, `test/fork-*`, `run.sh`, `.github/workflows/fork-image.yml`, and this file.
   - Add an upstream hook only when needed. Keep fork state and feature logic outside upstream files.
   - Fix upstream bugs in place with the smallest diff. Do not reformat or move upstream code.
   - Before finishing, inspect every upstream hunk. Keep only root-cause fixes and required hooks. Update the table below when an upstream-file change is retained.
   - Server extensions receive private `server/index.js` helpers only through `require('./ext').register({ route, json, readBody, jarProxy })`; require exported modules directly.
4. Never commit `spider-runtime/build/spider-runtime.jar` or change `sniffer/package-lock.json`.

## Upstream files changed

| Scope | Purpose |
|---|---|
| `server/index.js`, `server/play.js` | Register extension routes; first-boot source defaults; history/playback fields; poster retries; send ordinary HLS playlists through `/px/m` and filter on opt-in, including external players without a session; let the browser fetch segments when a source declares only a User-Agent or the CDN refuses the server; keep local replacement clip URLs; local JAR URL routing; hand `drm` play results to `server/ext/drm.js`; `AUTH=off` login bypass. |
| `public/admin.html` | Hide logout, users and password controls when `AUTH=off`. |
| `server/config.js`, `server/sites.js`, `server/spider/worker.js`, `server/spider/host.js` | Config decode order; FongMi runtime and stale-source handling; current CatVod JS API, binary request bodies and proxy framing. |
| `spider-runtime/lib`, `spider-runtime/src/tvbox/runtime/Main.java` | OkHttp 4 runtime compatibility and safe proxy response headers. |
| `Dockerfile`, `.dockerignore`, `docker/entrypoint.sh`, `docker-compose.yml` | Build the runtime from source, include optional Node.js HLS OCR tools, and expose FongMi sync on 9978. |
| `public/index.html`, `public/style.css` | Load fork UI, header/mobile layout fixes, and make episode-panel empty states span the grid. |
| `public/app.js` | Minimal player hooks for HLS bandwidth, loading state and the startup deadline; player lifecycle, keyboard, seek/failover, source selection and accessibility fixes. Index-only HLS retries with full relay if startup fails. |

## Contracts

- `public/ext.js` depends on the existing player DOM and `public/app.js` hook names. Inspect both before changing upstream markup or hook behavior.
- HLS filtering is opt-in. Ordinary HLS filters on the server, including index-only relay. JAR HLS can still use browser probing. Preserve unfiltered fallback and do not remap playback timelines. Only a closed CUE can seed an unmarked terminal repeat comparison.
- Ordinary relay requests may wait for bounded OCR after finding a candidate. Send HLS comments during the wait and send media entries only after deciding. Mixed cuts require repeated video, matching audio and visual evidence of gambling promotion. A first lone candidate can collect a temporary fingerprint without blocking playback. Only a different playlist with a repeat and OCR confirmation can turn that fingerprint into an ad reference. A confirmed reference can be reused only when the complete span matches.
- Port 9978 implements FongMi LAN history sync. A `mode=2` request without a config URL reads the sync account's selected web config (or its sole enabled config if unambiguous); choosing a config in the web UI records the selection. Keep URL validation, loopback/metadata-host rejection, no redirects, and the unauthenticated LAN assumption.
- `AUTH=off` makes every same-origin or non-browser request the first admin. Set it only where something else guards the host, such as Cloudflare Access.
- Ports: web `8686`, FongMi API `9978`, runtime `9966`, runtime proxy alias `9975`, sniffer `9980`.

## Checks

| Command | Covers |
|---|---|
| `node test/smoke.js http://127.0.0.1:8686 admin <pw> <repo>` | Upstream smoke flow. |
| `node test/fork-history-tx.cjs` | History transaction and merge rules. |
| `node test/fork-sync.mjs http://127.0.0.1:8686 http://127.0.0.1:9978 <pw>` | FongMi sync over HTTP. |
| `node test/fork-catvod.cjs` | CatVod JS worker API. |
| `node test/fork-drm.cjs` | ClearKey MP4 decryption and Range requests (needs ffmpeg). |
| `node test/fork-player-ext.cjs` | Player extension behavior. |
| `node test/fork-hls-terminal.cjs` | Exact terminal ad repeats and fail-open cases. |
| `node test/fork-hls-ocr.cjs` | OCR corroboration and manifest fallback. |
| `node test/fork-hls-relay.cjs` | Whether the browser or the relay downloads HLS segments. |
| `node test/fork-player-seek.cjs` | Seek buffering and failover guards. |
| `node test/fork-ui.cjs http://127.0.0.1:8686 <pw> [cdp url]` | Browser config, browse, and line-picker flow. |

`public/` edits need a browser reload. `server/` edits need a restart. Docker builds the runtime itself.
