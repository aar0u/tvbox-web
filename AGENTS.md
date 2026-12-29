# Fork notes

Self-use fork of `zkn9797/tvbox-web`. It adds FongMi-style browsing, HLS ad filtering, and FongMi-compatible history sync.

## Rules

1. Add only requested or regularly used features.
2. Fix root causes. Do not use DOM rewriting, retry timers, or magic sizes to hide a bug.
3. Keep `git merge upstream/main` low-conflict.
   - Before editing an upstream file, use a fork-only file or an existing hook if possible.
   - Fork features live in `server/ext/*.js`, `public/ext.js`, `public/ext-player.js`, `public/ext.css`, `public/videojs.min.js`, `public/videojs.LICENSE.txt`, `public/favicon.svg`, `vendor/`, `test/fork-*`, `run.sh`, `.github/workflows/fork-image.yml`, `NOTES.zh.md`, and this file.
   - Add an upstream hook only when needed. Keep fork state and feature logic outside upstream files.
   - Fix upstream bugs in place with the smallest diff. Do not reformat or move upstream code.
   - Before finishing, inspect every upstream hunk. Keep only root-cause fixes and required hooks. Update the table below when an upstream-file change is retained.
   - Server extensions receive private `server/index.js` helpers only through `require('./ext').register({ route, json, readBody, jarProxy })`; require exported modules directly.
4. Never commit `spider-runtime/build/spider-runtime.jar` or change `sniffer/package-lock.json`.

## Source levels

`NOTES.zh.md` is the user's version of this section; update both together.

配置 (config) → 站点 / 片源 (site) → 线路 (line) → 集 (episode)

| Level | Meaning | In the UI | In code |
|---|---|---|---|
| 配置 | One config URL that lists many sites. A 多仓 URL holds several configs; each appears as its own entry. | Top-right dropdown | `repo` |
| 站点 / 片源 | One site in the config. 片源 means one title's entry on that site. | 换源 | `site`, `vod_id` |
| 线路 | One of the playlists a 片源 offers, such as 蓝光1 and 蓝光2. | 线路 tabs | `flag` |
| 集 | One playable item in a line. | Episode list | `ep_name`, `ep_index` |

直连, 中转索引, 中转 and 插件 are not levels. They only describe how the video reaches the browser, decided by `resolve` in `server/play.js` for each play and named by `modeName` in `public/app.js`:

| Label | `mode` | When |
|---|---|---|
| 直连 | `direct` | A plain file (mp4, flv) with no special headers, mixed content or, for flv, CORS problem. HLS only when the origin refuses the server's own request (`unverified`): the browser then tries alone, with ad filtering in the browser (hls.js only) and no relay retry. Only `playCurrent` asks for this; background checks still get the error. |
| 中转索引 | `proxy-m3u8`, `sp` false | The default for HLS: the playlist is relayed and the browser fetches the segments. If the CDN refuses CORS, `handleProxy` relays the segments too, and the label does not change. |
| 中转 | `proxy`, or `proxy-m3u8` with `sp` true | Required headers, mixed content, DRM, or a direct start that failed; that failure keeps the site on the relay for 20 minutes in that browser. |
| 插件 | `local` | The spider returned a URL on the server itself (`/jp/`, `/api/spproxy/`), so only the spider knows the origin. There is no relay retry. |

**A playback failure never switches to another config.** A source that has played is first resolved again; if that request fails, the player stays on it and offers a retry button. Otherwise the player retries a failed direct stream through the full relay when that applies, then tries the other lines of the same 片源, then other sites in the same config, then stops with an error.

The config in use is not always the one in the top-right dropdown:

- A title opened from history or favorites uses the config it was saved with.
- Changing the dropdown does not affect the title that is already open.
- If the selected config was removed or disabled, the next page load selects the first available one.

## Upstream files changed

| Scope | Purpose |
|---|---|
| `server/index.js`, `server/play.js` | Register extension routes; first-boot source defaults; history/playback fields; poster retries; send ordinary HLS playlists through `/px/m` and filter on opt-in, including external players without a session; let the browser fetch segments when a source declares only a User-Agent or the CDN refuses the server; keep local replacement clip URLs; local JAR URL routing; hand `drm` play results to `server/ext/drm.js`; `AUTH=off` login bypass. |
| `public/admin.html` | Hide logout, users and password controls when `AUTH=off`. |
| `server/config.js`, `server/sites.js`, `server/spider/worker.js`, `server/spider/host.js` | Config decode order; FongMi runtime and stale-source handling; current CatVod JS API, binary request bodies and proxy framing; a config refresh retires JS spider workers so updated scripts load. |
| `spider-runtime/lib`, `spider-runtime/src/tvbox/runtime/Main.java` | OkHttp 4 runtime compatibility and safe proxy response headers. |
| `Dockerfile`, `.dockerignore`, `docker/entrypoint.sh`, `docker-compose.yml` | Build the runtime from source, include optional Node.js HLS OCR tools, and expose FongMi sync on 9978. |
| `public/index.html`, `public/style.css` | Load fork UI, header/mobile layout fixes, and make episode-panel empty states span the grid. |
| `public/app.js` | Minimal player hooks for HLS bandwidth, loading state and the startup deadline; expose the home and history list loaders so `ext.js` can refresh them; pass the `ext.js` site choice to the search page's request; no automatic cross-site source probing when playback starts (a missing poster runs one search without testing the sources); `ext.js` filter rows in the 站点 view; hooks for `ext.js` to send history and flush it on leaving; the automatic source switch picks from the sources panel's rows; the home hero starts no timer for a stale request, keeps its slide on mouse-out and holds while out of view; player lifecycle, keyboard, touch gesture, seek/failover, source selection and accessibility fixes. Index-only HLS retries with full relay if startup fails. |

## Contracts

- `history.opening` and `history.ending` follow FongMi, in seconds: opening is a position, ending a length before the end, -1 follows the source. The player sends them only after the viewer sets them. `history.playback_rate` is FongMi's `speed`.
- `public/ext.js` depends on the existing player DOM and `public/app.js` hook names. Inspect both before changing upstream markup or hook behavior.
- `public/ext-player.js` builds the control bar from Video.js elements around the player's `<video>`; `public/app.js` and hls.js still drive playback. If the elements fail to load, the native controls and the upstream button row stay, so keep both paths working. `public/videojs.min.js` is generated: change `vendor/videojs.entry.js` and run the command in it. To add a page to the gear menu, extend `settings` in `public/ext-player.js`; the gear shows only while a page offers a choice.
- HLS filtering is opt-in. Ordinary HLS filters on the server, including index-only relay. JAR HLS can still use browser probing. Preserve unfiltered fallback and do not remap playback timelines. A confirmed cut also removes identical blocks (same segment URIs and durations) between discontinuities or at the end. Comparing the content of a tail with different URIs needs a closed CUE as reference.
- Ordinary relay requests may wait for bounded OCR after finding a candidate. Send HLS comments during the wait and send media entries only after deciding. Mixed cuts require repeated video, matching audio and visual evidence of gambling promotion. A first lone candidate can collect a temporary fingerprint without blocking playback. Only a different playlist with a repeat and OCR confirmation can turn that fingerprint into an ad reference. A confirmed reference can be reused only when the complete span matches.
- Port 9978 implements FongMi LAN history sync. A `mode=2` request without a config URL reads the sync account's selected web config (or its sole enabled config if unambiguous); choosing a config in the web UI records the selection. Keep URL validation, loopback/metadata-host rejection, no redirects, and the unauthenticated LAN assumption.
- `AUTH=off` makes every same-origin or non-browser request the first admin. Set it only where something else guards the host, such as Cloudflare Access.
- Ports: web `8686`, FongMi API `9978`, runtime `9966`, runtime proxy alias `9975`, sniffer `9980`.

## Checks

| Command | Covers |
|---|---|
| `node test/smoke.js http://127.0.0.1:8686 admin <pw> <repo>` | Upstream smoke flow. |
| `node test/fork-history-tx.cjs` | History transaction and merge rules. |
| `node test/fork-sync.mjs http://127.0.0.1:8686 http://127.0.0.1:9978` | FongMi sync over HTTP. Needs a server with `AUTH=off`. |
| `node test/fork-catvod.cjs` | CatVod JS worker API. |
| `node test/fork-drm.cjs` | ClearKey MP4 decryption and Range requests (needs ffmpeg). |
| `node test/fork-player-ext.cjs` | Player extension behavior. |
| `node test/fork-hls-terminal.cjs` | Exact terminal ad repeats and fail-open cases. |
| `node test/fork-hls-ocr.cjs` | OCR corroboration and manifest fallback. |
| `node test/fork-hls-relay.cjs` | Whether the browser or the relay downloads HLS segments. |
| `node test/fork-player-seek.cjs` | Seek buffering and failover guards. |
| `node test/fork-ui.cjs http://127.0.0.1:8686 [cdp url]` | Browser config, browse, line-picker, and player control flow. Needs a server with `AUTH=off` and `npm ci` in `sniffer/`. |

`public/` edits need a browser reload. `server/` edits need a restart. Docker builds the runtime itself.
