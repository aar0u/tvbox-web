# Fork notes

Self-use fork of `zkn9797/tvbox-web` (browser player for TVBox/FongMi configs, including Android jar spiders). It adds FongMi-style browsing, config adding, HLS ad filtering, and a FongMi-compatible history sync API. This is the only fork document.

## Rules

1. No low-frequency extras. Add only what is used regularly or was asked for.
2. Fix root causes, not symptoms: no DOM rewriting, retry timers or magic sizes to hide a bug.
3. Keep `git merge upstream/main` conflict-free.
   - Before editing an upstream file, check whether a fork-only file or an existing hook can handle the change.
   - Fork features live in fork-only files: `server/ext/*.js`, `public/ext.js`, `public/favicon.svg`, `test/fork-*`, `run.sh`, `.github/workflows/fork-image.yml`, this file.
   - Add an upstream hook only when no existing hook is sufficient. Keep fork logic and state in fork-only files.
   - Upstream bugs are fixed in place with the smallest edit (change existing lines; add one only when needed; never reformat or move). We maintain them; no upstream PRs.
   - Before finishing, review every upstream hunk in the staged and unstaged diffs. Keep only root-cause fixes and necessary hooks in your changes, and document each in the table below. Flag unrelated staged changes without modifying them.
   - Server fork code gets private helpers of `server/index.js` only through `require('./ext').register({ route, json, readBody, jarProxy })`; exported modules (`db`, `config`, `sites`) are required directly.
4. Never commit a rebuilt `spider-runtime/build/spider-runtime.jar` (Docker and `run.sh` build their own) or change `sniffer/package-lock.json` (install with `npm ci`).

## Upstream files changed

| File | Change | Why |
|---|---|---|
| `server/index.js` | call `require('./ext').register(...)` before `server.listen`; attach `siteMs` and `playbackHints` in `/api/play`; use `ext/history` deduplication and `playback_rate` in history routes; `imgProxy` retries 403/418 with origin `Referer` | fork hooks, history/playback resume, and hotlink-protected posters (douban returns 418) |
| `server/play.js` | local-proxy regex lines call `toJp` | rewrite loopback runtime URLs to `/jp/` |
| `server/config.js` | `decodeConfigText` tries `tryAes` before `tryB64` | AES hex is valid base64 and its garbage decode passed the `{` check (肥猫) |
| `server/sites.js` | `runtimeUrl` treats saved `127.0.0.1:9978` like `tvbox-spider`; `searchAll` returns 12h stale results for recently dead sites | 9978 is the FongMi API here; skipping dead sites dropped sources found minutes earlier |
| `server/spider/worker.js` | sandbox `console` implements all methods; `import "catvod"` loads `server/ext/catvod.js` (`Spider` default export adapted by `adapt()`); old `cat.js` shim removed; `proxy` byte bodies use `base64:` | logging libs call `console.debug`; follow FongMi's current JS API only |
| `spider-runtime/lib` | OkHttp 4.12.0, okio-jvm 3.6.0, kotlin-stdlib 1.9.10 replace OkHttp 3.14.9 and okio 1.17.6 | jars calling 4.x APIs failed with `NoSuchMethodError`; 4.x keeps 3.x Java compatibility |
| `spider-runtime/src/tvbox/runtime/Main.java` | `proxy` strips jar `Content-Length`, `Transfer-Encoding`, `Connection` | runtime frames the body itself; duplicate length headers made Node reject 本地 segments |
| `Dockerfile`, `.dockerignore` | add a `runtime` build stage to compile the jar from source | keep tracked jar untouched to avoid binary merge conflicts |
| `Dockerfile`, `docker/entrypoint.sh`, `docker-compose.yml` | move runtime to 9966; expose and map 9978 | see Ports |
| `public/index.html` | load `ext.js`; link `favicon.svg`; `#repoSel` starts with "加载中…" without "首选源" label | fork hook, icon, and header width |
| `public/style.css` | `html,body{overflow-x:clip}`; phone rule targets `#repoSel`; `#topCats a:after{display:none}`; remove `translateY` from `button:hover`; desktop `#topCats`/`#searchForm` flex rules | prevent 4px desktop overflow, 3-row phone header, Android idle underline, and hover jitter; see Header layout |
| `public/app.js` | player hooks: `tvbHlsPlaylistLoader` + Undo + `LEVEL_UPDATED` end-of-VOD guard, `tvb:play-failure`, poster hooks, `tvbResumeEpisode`/`tvbFindEpisode`/`tvbRestoreHistory`/`tvbStartPosition`; visible line picker; `modeName()`/`dirOf`/`siteMs`; seek-safe stall/waiting checks; stop and record new episode on switch, unmatched line picker, `P.media` identity + `playback_rate`, token guards; history opens saved site first and defers probes until start; `crossSiteSwitch` requires exact `normTitle`; `probeSrcs` reruns on 换源 open; `viewSearch` appends cards; `state.ready` gates `#/browse`; Space leaves focused buttons alone | fork player features and upstream player/UI bug fixes (see Features) |
| `public/app.js` | handle Space once before native media controls, and re-resolve the current episode without cache on a failure after pause | avoid double toggles and try a fresh address before switching sources |
| `public/app.js` | wrap the title and source badge, mark the badge idle instead of applying `mini`, and omit its entry animation | show both without overlapping and prevent the animation from restarting when the idle badge reappears |

`public/ext.js` depends on: `#app`, `#topCats a` (`data-k`), `#menu #pwBtn`, `#repoSel`, `#clock`, `#toast`, `#loginView`, `#info`, `#pl`, `#vd`, `#bFs`, `#bRate`, `#nowp`, `#eps .ep.on`, `.vod[data-hist]` (`.pic`, `.site`), `.hitem` (`.t > div`) with `data-repo`/`data-site`, `localStorage['repo']`, `window.Hls`, `/api/me` `user.is_admin`.

Merging: `git fetch upstream && git merge upstream/main` (remote `https://github.com/zkn9797/tvbox-web.git`), then verify the table above and run the tests.

## Features

- **站点**: last category tab opens `#/browse`. Detail pages show the 线路 picker.
- **添加配置 / 刷新配置** (admins, ☰ menu): `POST /api/configs` (`server/ext/configs.js`) names configs after the URL host by default, selects it, and opens 站点; `POST /api/configs/<id>/refresh` re-fetches the selected config and reloads.
- **History & resume**: history cards and rows show the source site name. Opening history tries the saved site and episode first, restores Web `playback_rate`, applies source `position`/`skips` and synced `opening`, skips seeking past `duration - 8`, and defers background probes until playback starts. Deduplication inherits `opening` and `playback_rate` when durations are positive and within 10 minutes.
- **Player controls**: tab title shows current title and episode; `public/ext.js` adds 1.75x, syncs native rate changes, and reapplies rate on `#vd` metadata load. The source badge sits below the title when both are visible and hides when idle. The cursor hides after 2.5 seconds of inactivity over the player. Web fullscreen expands the player and controls to the viewport (Escape exits); both page fullscreen modes show the local clock and playback progress as plain text.
- **HLS ad filtering**: `public/ext.js` filters confirmed ad segments before hls.js parses simple single-rendition VOD playlists, using complete cue tags or TS PCR probes that confirm a return to the program clock (2s deadline, max 8 probes/candidate, 64/playlist). An in-player notice offers Undo (reloads unfiltered at the playback's start position; timelines are not remapped). Encrypted, init-map, byte-range, multi-variant, external-track, and native HLS playlists pass through unchanged.
- **Selects**: custom arrows and dark option popups (Linux Chrome).
- Hierarchy: 配置 (config URL) > 站点 (spider) > 线路 (line) > 集.

### FongMi new JS API

`server/ext/catvod.js`, modeled on FongMi `quickjs/src/main/assets/js/lib/{catvod,net}.js`. Non-drpy JS spiders `import {Spider} from "catvod"` and default-export a subclass; the old `__jsEvalReturn` API is removed. drpy is unchanged.

- Implemented: `net.req/json/cached/refresh/peek/clearCache/map/batch/sleep`, `local`, `proxyUrl`, `joinUrl`, `md5X`, `sha256X`, `randomX`, `link`, `page`. Cached values return copies. Unimplemented APIs (`net.session`, streams, sockets, downloads, wasm, dialogs, `js.eval`, `aesX`/`desX`/`rsaX`, `htmlQuery`, `s2t`/`t2s`, cookies, danmaku, `postType: 'form-data'`, byte request bodies) throw "not supported in tvbox-web".
- `local` and `net.cached` are scoped by `siteId` (`repoId|siteKey`); `Spider.siteKey` is the plain key.
- `net.req` uses the worker's synchronous `Atomics.wait` bridge, so `net.map`/`net.batch` run sequentially.

### Header layout

Desktop (>=761px) stays on one row: category tabs take space first and scroll sideways when clipped; the search box takes the rest (160–420px). `public/ext.js` hides the logo's "Web" and hides `#clock` below 1028px. `#navLinks` cannot shrink, so new fork UI goes in the ☰ menu or a page.

### Play modes

| Mode | Label | Index | Segments |
|---|---|---|---|
| `direct` | 直连 | browser to origin | browser to origin |
| `proxy-m3u8` without `sp` | 中转索引 | via server | browser to origin |
| `proxy-m3u8` with `sp`, `proxy` | 中转 | via server | via server |
| `local` | 本地 | via server to jar proxy | via server to jar proxy |

本地 is FongMi's only proxy; 中转 handles browser CORS and custom headers. 嗅探 resolves a URL that then gets one of these modes.

### 换源 list

Lists sites that answered the current search (or 12h stale cache if recently dead) with the same normalized title and year. 不可用 means the background probe (first line, 10s) failed; clicking the row still tries every line with a 50s timeout.

## FongMi-compatible API (port 9978)

Follows FongMi `server/process/Action.java`; `FONGMI_PORT=0` disables it. FongMi's LAN scan probes `:9978` only.

- `GET /device`: FongMi Device, `type: 1` (sync peer), `ip` = caller's `Host`.
- `POST /action?do=sync&type=history&mode=M[&force=true]` with `device`, `config`, `targets`: `mode=0` sends and receives (peer must reply `OK`); `mode=1` receives; `mode=2` returns JSON `{config, targets}` without calling peers or writing data (unknown config URLs return an empty list). Other `do=` values answer `OK`; `type=keep` is unsupported.
- Loopback `/proxy` and `/jp/` forward to the jar runtime (jars hard-code `127.0.0.1:9978`).

Sync rules:
- History belongs to `FONGMI_USER`, or the first admin.
- `config.url` maps to a repo id without network requests: exact URL match (ignoring trailing `/`), cached multi-repo child (`<id>.<i>`), or a newly inserted config row.
- History rows stay even if their site is later removed from the config.
- Key `siteKey@@@vodId@@@cid` maps to `site = "<repoId>|siteKey"`, `vod_id`; `vodFlag` to `flag`, `vodRemarks` to `ep_name`. Positions are ms in FongMi, seconds here; timestamps are ms on both.
- Incoming rows win only when `createTime` is newer (`force=true` deletes the config's history first and forwards `force`). Batches run in one transaction; bad entries are skipped; bad `createTime` becomes now.
- Nonnegative `opening` syncs in ms; `-1` syncs unchanged (explicit auto). Absent `opening` uses source `skips` and inherits during deduplication if both durations are positive and within 10 minutes. Sent rows omit `ending`/`speed`/`scale` (`C.TIME_UNSET` does not survive JS numbers).

Security: unauthenticated as in FongMi. `fongmi.js` requires http(s), refuses loopback, link-local, embedded-IPv4 IPv6, and metadata hosts for `device.ip` and new `config.url` (literal check, no DNS), disables redirects, never echoes peer bodies, and validates before sending. Keep 9978 on the LAN.

## Ports

| Port | Process |
|---|---|
| 8686 | web UI |
| 9978 | FongMi-compatible API (upstream runtime port) |
| 9966 | jar runtime (`SPIDER_RUNTIME`) |
| 9975 | jar runtime `/proxy` alias (upstream) |
| 9980 | browser sniffer |

Jars embed `127.0.0.1:9978|9975|<runtime port>` in play URLs; `server/ext/jp.js` `toJp()` rewrites them to `/jp/`.

## Running

- Docker: `.github/workflows/fork-image.yml` pushes `ghcr.io/<owner>/tvbox-web:latest` on push to main (arm64, `WITH_BROWSER=0`). Disable upstream's `docker.yml`. On a 1 GiB VM add 2 GiB swap; publish only 8686 behind HTTPS.
- Source: `./run.sh start|stop|restart|status|logs [web|spider|sniffer]` (Debian-like Linux, Termux). Needs Node 22.5+, JDK 11+ (builds runtime into `DATA_DIR/run/runtime`; JRE falls back to the tracked jar), and Chromium for the sniffer. Some spiders exec `/system/bin/sh`: `sudo mkdir -p /system/bin && sudo ln -sf /bin/sh /system/bin/sh`.
- `public/` edits need a browser reload; `server/` edits need a restart.

## Tests

Add small regression tests for critical business behavior and user flows. Reuse existing scenarios and assert observable results. Do not add a test for every helper, branch, or intermediate value just to raise coverage.

Only the HTTP and browser checks need a running server.

| Command | Covers |
|---|---|
| `node test/smoke.js http://127.0.0.1:8686 admin <pw> <repo>` | upstream smoke test |
| `node test/fork-history-tx.cjs` | in-process: transaction, merge rule, dedupe inheritance, config auto-add/URL checks, `force=true` |
| `node test/fork-sync.mjs http://127.0.0.1:8686 http://127.0.0.1:9978 <pw>` | sync over HTTP; never sends `force=true` |
| `node test/fork-catvod.cjs` | in-process, real JS worker: new JS API (mapping, `siteId` storage, cache, proxy bytes, surviving failed `net.refresh`); old API rejected |
| `node test/fork-player-ext.cjs` | in-process: history resume, HLS ad ranges/Undo, poster fallback, episode/fallback selection, player controls, diagnostic allowlist |
| `node test/fork-player-seek.cjs` | in-process: seek buffering, waiting/stall timeout, `loadedmetadata` identity/end guard, hls.js out-of-range start reset |
| `node test/fork-ui.cjs http://127.0.0.1:8686 <pw> [cdp url]` | browser: config creation, `#/browse` waiting for config, line picker |

Fake FongMi peers listen on `RELAY_HOST` (default: first non-internal IPv4). Over CDP, `fork-ui.cjs` uses its own browser context: never touch the user's tabs or close that browser.

## Known limits

- Go native libs in jars (e.g. `GoProxy`) and cloud-drive sites (`Cloud-drive` ext, `csp_Duopan`) are unsupported.
- Jars connect to arbitrary ports (e.g. `csp_WexAppV7Guard` uses `:9595`); host needs unrestricted outbound TCP.
- CENC-encrypted MP4 (e.g. 紅果) resolves but does not play in browsers.
- Native `.so` files in jars are ARM; Wex/fty-guarded sites need an arm64 host.
- Most `[call-error]` lines in the runtime log are single sites failing.
