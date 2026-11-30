# Fork notes

Self-use fork of `zkn9797/tvbox-web` (browser player for TVBox/FongMi configs, including Android jar spiders). It adds FongMi-style browsing, config adding and a FongMi-compatible history sync API. This is the only fork document.

## Rules

1. No low-frequency extras. Add only what is used regularly or was asked for.
2. Fix root causes, not symptoms: no DOM rewriting, retry timers or magic sizes to hide a bug.
3. Keep `git merge upstream/main` conflict-free.
   - Fork features live in fork-only files: `server/ext/*.js`, `public/ext.js`, `test/fork-*`, `run.sh`, `.github/workflows/fork-image.yml`, this file.
   - Upstream bugs are fixed in place with the smallest edit (change existing lines; add one only when needed; never reformat or move). We maintain them; no upstream PRs.
   - List every upstream-file change in the table below.
   - Server fork code gets private helpers of `server/index.js` only through `require('./ext').register({ route, json, readBody, jarProxy })`; exported modules (`db`, `config`, `sites`) are required directly.
4. Never commit a rebuilt `spider-runtime/build/spider-runtime.jar` (Docker and `run.sh` build their own) or change `sniffer/package-lock.json` (install with `npm ci`).

## Upstream files changed

| File | Change | Why |
|---|---|---|
| `server/index.js`, `server/play.js` | `register(...)` before `server.listen`; the local-proxy regex lines call `toJp` | fork hooks |
| `server/index.js` | `imgProxy` retries a 403 with the image's own origin as `Referer` | hotlink-protected posters |
| `server/config.js` | `decodeConfigText` tries `tryAes` before `tryB64` | AES hex is valid base64 too; its garbage decode passed the `{` check (肥猫) |
| `server/sites.js` | `runtimeUrl` treats a saved `127.0.0.1:9978` like the old `tvbox-spider` value | 9978 is the FongMi API here |
| `server/sites.js` | `searchAll` returns the 12h stale answer of sites it skips as recently dead | they dropped sources found minutes earlier (slow live sites already fall back after 4s in `siteCall0`; search stale is memory-only) |
| `spider-runtime/src/tvbox/runtime/Main.java` | `proxy` drops the jar's `Content-Length`, `Transfer-Encoding`, `Connection` | it frames the body itself; both length headers made Node reject every 本地 segment |
| `Dockerfile`, `.dockerignore` | a `runtime` stage builds the jar from source | the tracked jar stays upstream's, so merges never conflict on a binary |
| `Dockerfile`, `docker/entrypoint.sh`, `docker-compose.yml` | runtime on 9966; expose and map 9978 | see Ports |
| `public/app.js` | `modeName()` is the one play-mode label (player bar, source rows, line info); `dirOf` ranks 本地 with 中转; times come from the server's `r.ms` | three label copies disagreed; 本地 was shown as 中转索引; browser timing showed cache hits as 4ms |
| `public/app.js` | `probeSrcs` reruns on every 换源 open: searches again, retests failed and other-episode sources, shows 搜索中… then timeouts and skipped sites | the list was built once per page; sites that missed the first search never appeared |
| `public/app.js` | `viewSearch` appends each site's cards; it re-renders only on filter changes | every result rewrote the grid (flicker) |
| `public/app.js` | `state.ready` holds the repo/site load; `#/browse` waits for it | `#/browse` opened early stayed empty |
| `public/app.js` | the line picker is a visible `.epbox` | fork feature (upstream hides it) |
| `public/app.js`, `public/index.html` | "首选源" reads "配置"; `index.html` loads `ext.js` | fork terminology, fork hook |
| `public/style.css` | `#topCats a:after{display:none}` | idle tabs kept a 0-width underline, drawn as a 1px line on Android |
| `public/style.css` | desktop `#topCats`: `flex:1000 1 0; min-width:178px; max-width:max-content` (`none` on phones); `#searchForm`: `flex-basis:0` | see Header layout |

`public/ext.js` depends on: `#app`, `#topCats a` with `markNav` matching `data-k`, `#menu #pwBtn`, `#loginView`, `.vod[data-hist]` (`.pic`, `.site`) and `.hitem` (`.t > div`) with `data-repo`/`data-site`, `localStorage['repo']`, `/api/me` `user.is_admin`.

Merging: `git fetch upstream && git merge upstream/main` (remote `https://github.com/zkn9797/tvbox-web.git`), then check the above and run the tests.

## Features

- **站点**: the last category tab opens `#/browse`, upstream's per-site view that it does not link to. The detail page shows the 线路 picker.
- **添加配置** (admins, ☰ menu): `POST /api/configs` (`server/ext/configs.js`, the admin page's checks), named after the URL host by default, then selected and opened in 站点.
- **History source**: history cards and rows show the source site name.
- **Selects**: custom arrows; dark option popups (Linux Chrome styles them from page CSS).
- Hierarchy: 配置 (config URL) > 站点 (spider) > 线路 (line) > 集.

### Header layout

Desktop (761px and wider) is one row while 3 category tabs and a 160px search box fit: tabs take space first (all of them, else scrolling), search takes the rest (up to 420px). Narrower, `#navLinks` wraps to a second row, as upstream. `#navLinks` cannot shrink, so new fork UI goes in the ☰ menu or a page.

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
- `POST /action?do=sync&type=history&mode=M[&force=true]` with `device`, `config`, `targets`: `mode=0` sends and receives, `1` receives, `2` sends; the peer must answer `OK`. Other `do=` values answer `OK`; `type=keep` is unsupported.
- Loopback `/proxy` and `/jp/` go to the jar runtime (jars hard-code `127.0.0.1:9978`).

Sync rules:
- History belongs to `FONGMI_USER`, or the first admin.
- `config.url` matches a config URL (trailing `/` ignored); an unknown one is added first (once, like FongMi `Config.find`), and the sync fails if it cannot load.
- Key `siteKey@@@vodId@@@cid` maps to `site = "<repoId>|siteKey"`, `vod_id`; `vodFlag` to `flag`, `vodRemarks` to `ep_name`. Positions are ms in FongMi, seconds here; timestamps are ms on both.
- An incoming row wins only when its `createTime` is newer. `force=true` first deletes the config's history and is forwarded on send.
- A batch is one transaction; unusable entries are skipped; a bad `createTime` becomes now.
- Sent rows omit `opening`/`ending`/`speed`/`scale` (`C.TIME_UNSET` does not survive JS numbers).

Security: no authentication, as in FongMi. A caller can rewrite or delete the sync user's history, make the server POST it to a chosen host, and add configs (fetched, and their jars may run later). `fongmi.js` requires http(s) and refuses loopback, link-local, embedded-IPv4 IPv6 and metadata hosts for `device.ip` and new `config.url` (literal check, no DNS), checks every config redirect hop, does not follow peer redirects, never echoes response bodies, and validates before sending. Keep 9978 on the LAN.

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

Run against a running server; each cleans up after itself.

| Command | Covers |
|---|---|
| `node test/smoke.js http://127.0.0.1:8686 admin <pw> <repo>` | upstream smoke test |
| `node test/fork-history-tx.cjs` | in-process: transaction, merge rule, config auto-add and URL checks, every `force=true` path |
| `node test/fork-sync.mjs http://127.0.0.1:8686 http://127.0.0.1:9978 <pw>` | sync over HTTP; never sends `force=true` |
| `node test/fork-ui.cjs http://127.0.0.1:8686 <pw> [cdp url]` | browser: 添加配置, `#/browse` waiting, 配置 wording (needs 2+ configs), add config, line picker |

Fake FongMi peers listen on `RELAY_HOST` (default: first non-internal IPv4). Over CDP, `fork-ui.cjs` uses its own browser context: never touch the user's tabs or close that browser.

## Known limits

- Jars that load Go-built native libraries (e.g. `GoProxy`) and cloud-drive QR logins are unsupported.
- Native `.so` files in jars are ARM; Wex/fty-guarded sites need an arm64 host.
- Most `[call-error]` lines in the runtime log are single sites failing.
