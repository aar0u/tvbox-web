# Fork notes

Self-use fork of `zkn9797/tvbox-web` (browser player for TVBox/FongMi configs, including Android jar spiders). It adds FongMi-style browsing, config adding and a FongMi-compatible history sync API. This is the only fork document.

## Rules

1. No low-frequency extras. Add only what is used regularly or was asked for.
2. Fix root causes, not symptoms: no DOM rewriting, retry timers or magic sizes to hide a bug.
3. Keep `git merge upstream/main` conflict-free.
   - Before editing an upstream file, check whether a fork-only file or an existing hook can handle the change.
   - Fork features live in fork-only files: `server/ext/*.js`, `public/ext.js`, `test/fork-*`, `run.sh`, `.github/workflows/fork-image.yml`, this file.
   - Add an upstream hook only when no existing hook is sufficient. Keep fork logic and state in fork-only files.
   - Upstream bugs are fixed in place with the smallest edit (change existing lines; add one only when needed; never reformat or move). We maintain them; no upstream PRs.
   - Before finishing, review every upstream hunk in the staged and unstaged diffs. Keep only root-cause fixes and necessary hooks in your changes, and document each in the table below. Flag unrelated staged changes without modifying them.
   - Server fork code gets private helpers of `server/index.js` only through `require('./ext').register({ route, json, readBody, jarProxy })`; exported modules (`db`, `config`, `sites`) are required directly.
4. Never commit a rebuilt `spider-runtime/build/spider-runtime.jar` (Docker and `run.sh` build their own) or change `sniffer/package-lock.json` (install with `npm ci`).

## Upstream files changed

| File | Change | Why |
|---|---|---|
| `server/index.js`, `server/play.js` | `register(...)` before `server.listen`; the local-proxy regex lines call `toJp` | fork hooks |
| `server/index.js` | `imgProxy` retries a 403 or 418 with the image's own origin as `Referer` | hotlink-protected posters (douban answers 418) |
| `server/spider/worker.js` | the JS sandbox `console` has every method (no-ops except `log`/`error`) | spider logging libraries call `console.debug` and failed |
| `server/spider/worker.js` | `import "catvod"` gets `server/ext/catvod.js`; non-drpy spiders must default-export a `Spider` subclass, wrapped by its `adapt()`; the old cat.js code (`catShim`, `__jsEvalReturn`, `init({skey,...})`) is removed; `proxy` byte bodies become `base64:` | user decision: follow FongMi's current JS API only (see FongMi new JS API) |
| `spider-runtime/lib` | OkHttp 4.12.0, okio-jvm 3.6.0, kotlin-stdlib 1.9.10 replace OkHttp 3.14.9 and okio 1.17.6 | FongMi ships OkHttp 5; jars calling 4.x-only API (e.g. `RequestBody.create(String, MediaType)`) failed with `NoSuchMethodError`; 4.x keeps the 3.x Java API |
| `server/config.js` | `decodeConfigText` tries `tryAes` before `tryB64` | AES hex is valid base64 too; its garbage decode passed the `{` check (肥猫) || `server/sites.js` | `runtimeUrl` treats a saved `127.0.0.1:9978` like the old `tvbox-spider` value | 9978 is the FongMi API here |
| `server/sites.js` | `searchAll` returns the 12h stale answer of sites it skips as recently dead | they dropped sources found minutes earlier (slow live sites already fall back after 4s in `siteCall0`; search stale is memory-only) |
| `spider-runtime/src/tvbox/runtime/Main.java` | `proxy` drops the jar's `Content-Length`, `Transfer-Encoding`, `Connection` | it frames the body itself; both length headers made Node reject every 本地 segment |
| `Dockerfile`, `.dockerignore` | a `runtime` stage builds the jar from source | the tracked jar stays upstream's, so merges never conflict on a binary |
| `Dockerfile`, `docker/entrypoint.sh`, `docker-compose.yml` | runtime on 9966; expose and map 9978 | see Ports |
| `public/app.js` | `modeName()` is the one play-mode label (player bar, source rows, line info); `dirOf` ranks 本地 with 中转; source rows show and sort by the site's average response time (`siteMs`, added to `/api/play` in `server/index.js` from `sites.health` `avg_ms`, which only real calls update) | three label copies disagreed; 本地 was shown as 中转索引; per-request timing showed cache hits as 4ms |
| `public/app.js` | emit `tvb:play-failure` at the shared failure handler | let `public/ext.js` log the trigger and seek state without logging media URLs |
| `public/app.js` | clear waiting and stall history on seek; skip `waiting` counts while seeking | normal seek buffering must not trigger failover, but stalled seeks still time out |
| `public/app.js` | `probeSrcs` reruns on every 换源 open: searches again, retests failed and other-episode sources, shows 搜索中… then timeouts and skipped sites | the list was built once per page; sites that missed the first search never appeared |
| `public/app.js` | notify `public/ext.js` of poster failure, pass the live detail's source list, and pass title matching to the history poster hook | preserve known posters across sources of the same title and config without extra requests |
| `public/app.js` | ignore late manual and automatic source results after detail teardown | prevent a previous detail view from updating the next page |
| `public/app.js` | `viewSearch` appends each site's cards; it re-renders only on filter changes | every result rewrote the grid (flicker) |
| `public/app.js`, `public/index.html` | config picker: `state.ready` holds the repo/site load and `#/browse` waits for it; `#repoSel` starts with "加载中…" (value `""`), replaced by the list or "加载失败"; no "首选源" text label; toasts and hints say "配置" | `#/browse` opened early stayed empty; the picker was blank while loading; the label only cost header width |
| `public/app.js` | the line picker is a visible `.epbox` | fork feature (upstream hides it) |
| `public/index.html` | loads `ext.js`; links `favicon.svg` (the `.lg-ic` logo) | fork hook; upstream has no icon |
| `public/style.css` | `html,body` get `overflow-x:clip` (not `hidden`, which breaks the sticky header) | the full-bleed `.hero` uses `50vw`, which includes the scrollbar, so desktop pages scrolled sideways by 4px |
| `public/style.css` | the phone rule limits `#repoSel` instead of `.pref select` | the desktop `#repoSel{max-width:160px}` outranked it, so at 601-760px the picker overflowed its 110px slot and the header took three rows |
| `public/style.css` | `#topCats a:after{display:none}` | idle tabs kept a 0-width underline, drawn as a 1px line on Android |
| `public/style.css` | desktop `#topCats`: `flex:1000 1 0; max-width:max-content` (`none` on phones); `#searchForm`: `flex-basis:0` | see Header layout |

`public/ext.js` depends on: `#app`, `#topCats a` with `markNav` matching `data-k`, `#menu #pwBtn`, `#repoSel` (value = selected repo id), `#toast`, `#loginView`, `.vod[data-hist]` (`.pic`, `.site`) and `.hitem` (`.t > div`) with `data-repo`/`data-site`, `localStorage['repo']`, `/api/me` `user.is_admin`.

Merging: `git fetch upstream && git merge upstream/main` (remote `https://github.com/zkn9797/tvbox-web.git`), then check the above and run the tests.

## Features

- **站点**: the last category tab opens `#/browse`, upstream's per-site view that it does not link to. The detail page shows the 线路 picker.
- **添加配置** (admins, ☰ menu): `POST /api/configs` (`server/ext/configs.js`, the admin page's checks), named after the URL host by default, then selected and opened in 站点.
- **刷新配置** (admins, ☰ menu): `POST /api/configs/<id>/refresh` re-fetches the selected config like the admin page's 刷新 (whose path is secret), then reloads the page.
- **History source**: history cards and rows show the source site name.
- **Player**: the browser tab shows the current title and selected episode. `public/ext.js` adds 1.75x, syncs native rate changes to the picker, and reapplies the selected rate on `#vd` metadata load.
- **Web fullscreen**: `public/ext.js` expands the existing player and controls to the viewport. Escape or the same button exits. Native fullscreen is unchanged.
- **Selects**: custom arrows; dark option popups (Linux Chrome styles them from page CSS).
- Hierarchy: 配置 (config URL) > 站点 (spider) > 线路 (line) > 集.

### FongMi new JS API

`server/ext/catvod.js`, after FongMi `quickjs/src/main/assets/js/lib/{catvod,net}.js`. Non-drpy JS spiders `import {Spider} from "catvod"` and default-export a class extending it; the old cat.js API (`__jsEvalReturn`) no longer loads. drpy is unchanged.

- Implemented: `net.req/json/cached/refresh/peek/clearCache/map/batch/sleep`, `local`, `proxyUrl`, `joinUrl`, `md5X`, `sha256X`, `randomX`, `link`, `page`. Cached values are returned as copies. Everything else (`net.session`, streams, sockets, downloads, wasm, dialogs, `js.eval`, `aesX`/`desX`/`rsaX`, `htmlQuery`, `s2t`/`t2s`, cookies, danmaku) throws "not supported in tvbox-web", and `net.req` returns that error for `postType: 'form-data'` and byte bodies; add one only when a used spider needs it.
- `local` and `net.cached` storage is per `siteId` (`repoId|siteKey`); `Spider.siteKey` is the plain key.
- `net.req` is synchronous underneath (the worker's `Atomics.wait` fetch bridge), so `net.map`/`net.batch` run one request at a time; an async channel would need a new worker bridge.

### Header layout

Desktop (761px and wider) is always one row (user's choice): category tabs take space first and scroll sideways when cut, the search box takes the rest (160px to 420px). `public/ext.js` hides the logo's "Web" and, below 1028px (where tabs would be cut), the clock (upstream hides it below 761px). `#navLinks` cannot shrink, so new fork UI goes in the ☰ menu or a page.

### Play modes

| Mode | Label | Index | Segments |
|---|---|---|---|
| `direct` | 直连 | browser to origin | browser to origin |
| `proxy-m3u8` without `sp` | 中转索引 | via server | browser to origin |
| `proxy-m3u8` with `sp`, `proxy` | 中转 | via server | via server |
| `local` | 本地 | via server to the jar's proxy | via server to the jar's proxy |

本地 is FongMi's only kind of proxy; 中转 exists because browsers enforce CORS and cannot set headers. 嗅探 finds a URL that then gets one of these modes.

### 换源 list

A source appears only if its site answered this search (or, when skipped as recently dead, answered within 12h) with the same title and year. 不可用 means the background test (first line, 10s) failed; the row can still be clicked, and playback then tries every line with a 50s timeout.

## FongMi-compatible API (port 9978)

Follows FongMi `server/process/Action.java`; `FONGMI_PORT=0` disables it. FongMi's LAN scan probes only `:9978` (`ScanTask.getUrl`).

- `GET /device`: a FongMi Device, `type: 1` (sync peer), `ip` = the Host the caller used.
- `POST /action?do=sync&type=history&mode=M[&force=true]` with `device`, `config`, `targets`: `mode=0` sends and receives (the callback must answer `OK`), and `1` receives. Other `do=` values answer `OK`; `type=keep` is unsupported.
- Unlike FongMi, TVBox Web returns JSON `{config, targets}` for `mode=2` even when `device` is present. It does not call the peer or write data. Unknown config URLs return an empty list without adding a config.
- Loopback `/proxy` and `/jp/` go to the jar runtime (jars hard-code `127.0.0.1:9978`).

Sync rules:
- History belongs to `FONGMI_USER`, or the first admin.
- `config.url` maps to a repo id like FongMi `Config.find`, without any network request: a config row with that URL (trailing `/` ignored), else a child of a multi-repo row's cached copy (`<id>.<i>`), else a new row is inserted. A dead or slow config never rejects or delays history; it shows as failed in the UI later.
- History is kept whatever the config holds now: rows whose site was removed stay, are listed, and are sent back.
- Key `siteKey@@@vodId@@@cid` maps to `site = "<repoId>|siteKey"`, `vod_id`; `vodFlag` to `flag`, `vodRemarks` to `ep_name`. Positions are ms in FongMi, seconds here; timestamps are ms on both.
- An incoming row wins only when its `createTime` is newer. `force=true` first deletes the config's history and is forwarded on send.
- A batch is one transaction; unusable entries are skipped; a bad `createTime` becomes now.
- Sent rows omit `opening`/`ending`/`speed`/`scale` (`C.TIME_UNSET` does not survive JS numbers).

Security: no authentication, as in FongMi. A caller can rewrite or delete the sync user's history, make the server POST it to a chosen host, and add config rows (not fetched at sync; loaded later like any config, redirects followed, and their jars may run). `fongmi.js` requires http(s) and refuses loopback, link-local, embedded-IPv4 IPv6 and metadata hosts for `device.ip` and new `config.url` (literal check, no DNS), does not follow peer redirects, never echoes response bodies, and validates before sending. Keep 9978 on the LAN.

## Ports

| Port | Process |
|---|---|
| 8686 | web UI |
| 9978 | FongMi-compatible API (the runtime's port upstream) |
| 9966 | jar runtime (`SPIDER_RUNTIME`) |
| 9975 | jar runtime `/proxy` alias (upstream) |
| 9980 | browser sniffer |

Jars put `127.0.0.1:9978|9975|<runtime port>` into play URLs; `server/ext/jp.js` `toJp()` rewrites them to `/jp/`.

## Running

- Docker: `.github/workflows/fork-image.yml` pushes `ghcr.io/<owner>/tvbox-web:latest` on push to main (arm64, `WITH_BROWSER=0`). Disable upstream's `docker.yml`. On a 1 GiB VM add 2 GiB swap; publish only 8686, behind HTTPS.
- Source: `./run.sh start|stop|restart|status|logs [web|spider|sniffer]` (Debian-like Linux, Termux; env in the script header). Needs Node 22.5+, a JDK 11+ for jars (builds the runtime into `DATA_DIR/run/runtime`; a JRE alone falls back to the tracked jar with a warning) and Chromium for the sniffer. Some spiders exec `/system/bin/sh`: `sudo mkdir -p /system/bin && sudo ln -sf /bin/sh /system/bin/sh`.
- `public/` edits need a browser reload; `server/` edits need a restart.

## Tests

Only the HTTP and browser checks need a running server.

| Command | Covers |
|---|---|
| `node test/smoke.js http://127.0.0.1:8686 admin <pw> <repo>` | upstream smoke test |
| `node test/fork-history-tx.cjs` | in-process: transaction, merge rule, config auto-add and URL checks, every `force=true` path |
| `node test/fork-sync.mjs http://127.0.0.1:8686 http://127.0.0.1:9978 <pw>` | sync over HTTP; never sends `force=true` |
| `node test/fork-catvod.cjs` | in-process, real JS worker: the new JS API (method mapping, storage per `siteId`, cache, proxy bytes, worker survives a failing `net.refresh`); old API rejected |
| `node test/fork-player-ext.cjs` | in-process: tab title, 1.75x option, and diagnostic log field allowlisting |
| `node test/fork-player-seek.cjs` | in-process: seek buffering, ordinary waiting, and the stall timeout |
| `node test/fork-ui.cjs http://127.0.0.1:8686 <pw> [cdp url]` | browser: config creation, `#/browse` waiting for the config, and the line picker |

Fake FongMi peers listen on `RELAY_HOST` (default: first non-internal IPv4). Over CDP, `fork-ui.cjs` uses its own browser context: never touch the user's tabs or close that browser.

## Known limits

- Jars that load Go-built native libraries (e.g. `GoProxy`) and cloud-drive sites (`Cloud-drive` ext, `csp_Duopan`; their play times out) are unsupported.
- Jars reach their backends on arbitrary ports (e.g. `csp_WexAppV7Guard` fetches its config from `:9595`), so the host needs unrestricted outbound TCP; with only 80/443 they fail with "config not found" or empty responses.
- CENC-encrypted MP4 (e.g. 紅果, played in FongMi through a ClearKey `drm` result) resolves but does not play in browsers.
- Native `.so` files in jars are ARM; Wex/fty-guarded sites need an arm64 host.
- Most `[call-error]` lines in the runtime log are single sites failing.
