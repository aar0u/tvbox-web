# Fork notes

Self-use fork of `zkn9797/tvbox-web`. It adds FongMi-style browsing, config adding, HLS ad filtering, and FongMi-compatible history sync.

## Rules

1. Add only requested or regularly used features.
2. Fix root causes. Do not use DOM rewriting, retry timers, or magic sizes to hide a bug.
3. Keep `git merge upstream/main` low-conflict.
   - Before editing an upstream file, use a fork-only file or an existing hook if possible.
   - Fork features live in `server/ext/*.js`, `public/ext.js`, `public/favicon.svg`, `test/fork-*`, `run.sh`, `.github/workflows/fork-image.yml`, and this file.
   - Add an upstream hook only when needed. Keep fork state and feature logic outside upstream files.
   - Fix upstream bugs in place with the smallest diff. Do not reformat or move upstream code.
   - Before finishing, inspect every upstream hunk. Keep only root-cause fixes and required hooks. Update the table below when an upstream-file change is retained.
   - Server extensions receive private `server/index.js` helpers only through `require('./ext').register({ route, json, readBody, jarProxy })`; require exported modules directly.
4. Never commit `spider-runtime/build/spider-runtime.jar` or change `sniffer/package-lock.json`.

## Upstream files changed

| Scope | Purpose |
|---|---|
| `server/index.js`, `server/play.js` | Register extension routes; history/playback fields; poster retries; send ordinary HLS playlists through `/px/m` and filter on opt-in, including external players without a session; local JAR URL routing. |
| `server/config.js`, `server/sites.js`, `server/spider/worker.js` | Config decode order; FongMi runtime and stale-source handling; current CatVod JS API and proxy framing. |
| `spider-runtime/lib`, `spider-runtime/src/tvbox/runtime/Main.java` | OkHttp 4 runtime compatibility and safe proxy response headers. |
| `Dockerfile`, `.dockerignore`, `docker/entrypoint.sh`, `docker-compose.yml` | Build the runtime from source and expose FongMi sync on 9978. |
| `public/index.html`, `public/style.css` | Load fork UI, header/mobile layout fixes, and make episode-panel empty states span the grid. |
| `public/app.js` | Minimal player hooks, including the current HLS bandwidth event, plus player lifecycle, seek/failover, source-picker, and accessibility fixes. Index-only HLS retries with full relay if startup fails. |

## Contracts

- `public/ext.js` depends on the existing player DOM and `public/app.js` hook names. Inspect both before changing upstream markup or hook behavior.
- HLS filtering is opt-in. Ordinary HLS filters on the server, including index-only relay. JAR HLS can still use browser probing. Preserve unfiltered fallback and do not remap playback timelines after filtering. Only a closed CUE can seed a server-side byte comparison for an otherwise unmarked terminal repeat. PCR cuts cannot seed it.
- Port 9978 implements FongMi LAN history sync. Keep its URL validation, loopback/metadata-host rejection, no-redirect policy, and unauthenticated-LAN assumption.
- Ports: web `8686`, FongMi API `9978`, runtime `9966`, runtime proxy alias `9975`, sniffer `9980`.

## Checks

| Command | Covers |
|---|---|
| `node test/smoke.js http://127.0.0.1:8686 admin <pw> <repo>` | Upstream smoke flow. |
| `node test/fork-history-tx.cjs` | History transaction and merge rules. |
| `node test/fork-sync.mjs http://127.0.0.1:8686 http://127.0.0.1:9978 <pw>` | FongMi sync over HTTP. |
| `node test/fork-catvod.cjs` | CatVod JS worker API. |
| `node test/fork-player-ext.cjs` | Player extension behavior. |
| `node test/fork-hls-terminal.cjs` | Exact terminal ad repeats and fail-open cases. |
| `node test/fork-player-seek.cjs` | Seek buffering and failover guards. |
| `node test/fork-ui.cjs http://127.0.0.1:8686 <pw> [cdp url]` | Browser config, browse, and line-picker flow. |

`public/` edits need a browser reload. `server/` edits need a restart. Docker builds the runtime itself.
