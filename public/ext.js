// Fork UI features, added to app.js's DOM at runtime so they stay out of upstream files; see AGENTS.md.
(function () {
  'use strict';
  var $ = function (s, r) { return (r || document).querySelector(s); };

  function readPcr(bytes) {
    var packet = 188, i = 0;
    // A lone sync byte can appear in a non-TS response or before the first packet.
    for (; i + 2 * packet < bytes.length; i++) {
      if (bytes[i] === 0x47 && bytes[i + packet] === 0x47 && bytes[i + 2 * packet] === 0x47) break;
    }
    if (i + 2 * packet >= bytes.length) return NaN;
    for (; i + packet <= bytes.length && bytes[i] === 0x47; i += packet) {
      if ((bytes[i + 3] & 0x20) && bytes[i + 4] >= 7 && bytes[i + 4] <= 183 && (bytes[i + 5] & 0x10)) {
        return (((((bytes[i + 6] * 256 + bytes[i + 7]) * 256 + bytes[i + 8]) * 256 + bytes[i + 9]) * 2) + (bytes[i + 10] >> 7)) / 90000;
      }
    }
    return NaN;
  }

  async function probePcr(fragment, base, signal, request) {
    var url = new URL(fragment.uri, base);
    if (!/^https?:$/.test(url.protocol)) return NaN;
    var response = await request(url, { headers: { Range: 'bytes=0-1023' }, signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]) });
    if ((response.status !== 200 && response.status !== 206) || !response.body) { if (response.body) await response.body.cancel(); return NaN; }
    var reader = response.body.getReader(), bytes = new Uint8Array(1024), size = 0;
    try {
      while (size < bytes.length) {
        var part = await reader.read();
        if (part.done) break;
        var head = part.value.subarray(0, bytes.length - size);
        bytes.set(head, size); size += head.length;
      }
      return readPcr(bytes.subarray(0, size));
    } finally { await reader.cancel(); }
  }

  // FanTaiYing uses a 3-second PCR offset tolerance and a 3–75 second ad window.
  async function pcrRange(fragments, begin, boundaries, probe) {
    var first = fragments[begin], before = fragments[begin - 1];
    if (!boundaries.some(function (end) {
      var duration = fragments[end].start - first.start;
      return end > begin && end + 1 < fragments.length && duration >= 3 && duration <= 75;
    })) return;
    var [program, ad] = await Promise.all([probe(begin - 1), probe(begin)]);
    if (!Number.isFinite(program) || !Number.isFinite(ad) || Math.abs(ad - program - before.duration) <= 3) return;
    for (var end of boundaries) {
      var next = fragments[end], duration = next.start - first.start;
      if (end <= begin) continue;
      if (duration > 75 || end + 1 >= fragments.length) return;
      var resumed = await probe(end);
      if (!Number.isFinite(resumed)) return;
      if (Math.abs(resumed - ad - duration) <= 3) continue;
      if (duration < 3 || Math.abs(resumed - program - before.duration) > 3) return;
      var [last, after] = await Promise.all([probe(end - 1), probe(end + 1)]);
      if (Math.abs(last - ad - (fragments[end - 1].start - first.start)) <= 3 && Math.abs(after - resumed - next.duration) <= 3) return [begin, end];
      return;
    }
  }

  function reportAdFilter(detail) {
    if (typeof location === 'undefined') return;
    fetch('/api/player-diagnostics', { method: 'POST', credentials: 'same-origin', keepalive: true,
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ kind: 'ad-filter' }, detail)) }).catch(function () {});
  }

  function pcrCandidates(fragments, boundaries) {
    if (boundaries.length <= 32) return boundaries;
    // Short intervals are worth checking first, but ordinary-length ads still need coverage across the episode.
    var short = boundaries.slice(0, -1).map(function (begin, i) {
      return [begin, fragments[boundaries[i + 1]].start - fragments[begin].start];
    }).filter(function (entry) { return entry[1] >= 3 && entry[1] <= 75; }).sort(function (a, b) { return a[1] - b[1]; });
    var intervals = [[0, boundaries.length]], order = new Set();
    for (var i = 0; i < intervals.length; i++) {
      var [lo, hi] = intervals[i], mid = Math.floor((lo + hi) / 2);
      if (short[i]) order.add(short[i][0]);
      order.add(boundaries[mid]);
      if (lo < mid) intervals.push([lo, mid]);
      if (mid + 1 < hi) intervals.push([mid + 1, hi]);
    }
    return Array.from(order);
  }

  async function pcrRanges(fragments, boundaries, base, signal, request, timeout) {
    if (boundaries.length < 2) return { ranges: [], probes: 0, failed: 0, stopped: null };
    var deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    var ranges = [], probes = new Map(), budget = 64, probeCount = 0, failedProbes = 0;
    var candidates = pcrCandidates(fragments, boundaries), next = 0;
    async function scan() {
      while (next < candidates.length && budget && !deadline.aborted) {
        var begin = candidates[next++];
        if (ranges.some(function (range) { return begin >= range[0] && begin < range[1]; })) continue;
        var candidateBudget = 8;
        var range = await pcrRange(fragments, begin, boundaries, function (index) {
          if (!probes.has(index)) {
            if (!candidateBudget || !budget || deadline.aborted) return Promise.resolve(NaN);
            candidateBudget--; budget--; probeCount++;
            probes.set(index, probePcr(fragments[index], base, deadline, request).catch(function () { return NaN; }).then(function (v) {
              if (!Number.isFinite(v)) failedProbes++;
              return v;
            }));
          }
          return probes.get(index);
        });
        if (range && !ranges.some(function (other) { return range[0] < other[1] && other[0] < range[1]; })) ranges.push(range);
      }
    }
    // Keep scanning when another candidate is waiting on a slow segment.
    await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, scan));
    return { ranges: ranges, probes: probeCount, failed: failedProbes,
      stopped: deadline.aborted ? 'timeout' : !budget ? 'budget' : failedProbes ? 'probe-failed' : null };
  }

  function repeatConfirmedRanges(fragments, boundaries, ranges) {
    var ends = new Set(boundaries);
    var confirmed = new Map();
    for (var [start, end] of ranges) {
      if (end - start < 2) continue;
      var uri = fragments[start].uri;
      if (!confirmed.has(uri)) confirmed.set(uri, []);
      confirmed.get(uri).push([start, end]);
    }
    for (var begin of boundaries) {
      for (var [first, last] of confirmed.get(fragments[begin].uri) || []) {
        var length = last - first, stop = begin + length;
        if (!ends.has(stop) || ranges.some(function (range) { return begin < range[1] && stop > range[0]; })) continue;
        var i = 0;
        while (i < length && fragments[begin + i].uri === fragments[first + i].uri && fragments[begin + i].duration === fragments[first + i].duration) i++;
        if (i === length) { ranges.push([begin, stop]); break; }
      }
    }
    return ranges.sort(function (a, b) { return a[0] - b[0]; });
  }

  async function repeatCueAtEnd(fragments, boundaries, cues, matchTerminal, signal, timeout) {
    var start = boundaries.at(-1), end = fragments.length;
    if (start === undefined || end - start < 2 || end - start > 8 || cues.some(range => range[1] >= start)) return;
    var tail = fragments.slice(start);
    var reference = cues.find(([first, stop]) => stop < start && stop - first === tail.length &&
      tail.every((fragment, i) => fragment.duration === fragments[first + i].duration));
    if (!reference) return;
    // PCR breaks can also bracket program footage, so only a closed CUE can supply a reference here.
    var deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    if (await matchTerminal(fragments.slice(...reference).map(f => f.uri), tail.map(f => f.uri), deadline) && !deadline.aborted) {
      cues.push([start, end]);
    }
  }

  async function filterPlaylist(text, base, signal, request = fetch, timeout = 2000, matchTerminal = null, prepare = null) {
    var t0 = Date.now();
    if (!/^#EXT-X-ENDLIST\s*$/m.test(text)) return /^#EXTINF:/m.test(text) ? { report: { outcome: 'skip-live' } } : undefined;
    var header = [], fragments = [], boundaries = [], pending = [], cues = null;
    var start = 0, duration, cueStart = -1;
    for (var line of text.split(/\r?\n/)) {
      line = line.trim();
      if (!line || line === '#EXT-X-ENDLIST') continue;
      var tag = line.split(':', 1)[0];
      if (/^#EXT-X-CUE-(OUT|IN|OUT-CONT)$/.test(tag)) {
        if (!cues) cues = [];
        if (tag === '#EXT-X-CUE-OUT' && cueStart < 0) cueStart = fragments.length;
        else if (tag === '#EXT-X-CUE-IN' && cueStart >= 0 && fragments.length > cueStart) {
          cues.push([cueStart, fragments.length]); cueStart = -1;
        } else if (tag !== '#EXT-X-CUE-OUT-CONT' || cueStart < 0) return { report: { outcome: 'skip-tag', tag: tag } };
      } else if (/^#(EXTM3U|EXT-X-(VERSION|TARGETDURATION|MEDIA-SEQUENCE|DISCONTINUITY-SEQUENCE|PLAYLIST-TYPE|INDEPENDENT-SEGMENTS|ALLOW-CACHE))$/.test(tag)) {
        header.push(line);
      } else if (/^#(EXTINF|EXT-X-(DISCONTINUITY|PROGRAM-DATE-TIME|BITRATE))$/.test(tag)) {
        if (tag === '#EXTINF') duration = Number(line.slice(8).split(',', 1)[0]);
        pending.push(line);
      } else if (line.startsWith('#EXT')) {
        // Do not cut tags with state across segments, such as KEY, MAP and BYTERANGE.
        return { report: { outcome: 'skip-tag', tag: tag } };
      } else if (!line.startsWith('#')) {
        if (!Number.isFinite(duration) || duration <= 0) return;
        if (fragments.length && pending.includes('#EXT-X-DISCONTINUITY')) boundaries.push(fragments.length);
        fragments.push({ uri: line, tags: pending, start: start, duration: duration });
        start += duration; duration = undefined; pending = [];
      }
    }
    if (cueStart >= 0 || pending.length || !fragments.length) return;
    if (!cues && prepare) {
      var plan = await prepare(fragments, boundaries, signal);
      if (signal.aborted) return;
      if (plan) {
        var report = { outcome: plan.count ? 'filtered' : 'ocr-unconfirmed', method: 'ocr', fragments: fragments.length,
          boundaries: boundaries.length, ranges: plan.count, ms: Date.now() - t0 };
        if (!plan.count) return { report: report };
        var rewritten = header.slice();
        for (var item of plan.output) rewritten.push(...item.tags, item.uri);
        return { text: rewritten.concat('#EXT-X-ENDLIST', '').join('\n'), count: plan.count, report: report };
      }
    }
    if (!cues && request === null) return;
    var pcr = cues ? { ranges: cues, probes: 0, failed: 0, stopped: null } : await pcrRanges(fragments, boundaries, base, signal, request, timeout);
    var ranges = pcr.ranges;
    if (cues && matchTerminal) await repeatCueAtEnd(fragments, boundaries, cues, matchTerminal, signal, timeout);
    var ms = Date.now() - t0;
    if (signal.aborted) return;
    if (!ranges.length) {
      return { report: { outcome: pcr.stopped || 'clean', method: cues ? 'cue' : boundaries.length >= 2 ? 'pcr' : null,
        fragments: fragments.length, boundaries: boundaries.length, probes: pcr.probes, failed: pcr.failed, removed: 0, ranges: 0, ms: ms } };
    }
    if (!cues) ranges = repeatConfirmedRanges(fragments, boundaries, ranges);
    var output = header.slice(), end = 0, n = 0, kept = 0;
    for (var i = 0; i < fragments.length; i++) {
      if (ranges[n] && i === ranges[n][0]) { end = ranges[n++][1]; }
      if (i < end) continue;
      var f = fragments[i];
      if (kept && i === end && !f.tags.includes('#EXT-X-DISCONTINUITY')) output.push('#EXT-X-DISCONTINUITY');
      output.push(...f.tags, f.uri); kept++;
    }
    if (kept) return {
      text: output.concat('#EXT-X-ENDLIST', '').join('\n'), count: ranges.length,
      report: { outcome: 'filtered', method: cues ? 'cue' : 'pcr', fragments: fragments.length,
        boundaries: boundaries.length, probes: pcr.probes, removed: fragments.length - kept, ranges: ranges.length, ms: ms }
    };
  }

  // Node uses the same playlist filter before writing a proxy response.
  if (typeof module !== 'undefined' && module.exports) { module.exports = filterPlaylist; return; }

  bindSyncRepo($('#repoSel'));

  window.tvbPlayerLoading = function (player, loading) {
    var spinner = player.querySelector('.ext-startup-spinner');
    if (loading && !spinner) {
      spinner = document.createElement('span');
      spinner.className = 'spin ext-startup-spinner';
      spinner.setAttribute('aria-hidden', 'true');
      player.appendChild(spinner);
    }
    if (spinner) spinner.hidden = !loading;
  };

  window.tvbHlsPlaylistLoader = function (player, playOriginal, local, extendStartup) {
    var singleTimeline = true, notice, noticeTimer;
    function dismissNotice() {
      clearTimeout(noticeTimer);
      if (notice) { notice.remove(); notice = null; }
    }
    return class extends window.Hls.DefaultConfig.loader {
      static dismissNotice() { dismissNotice(); }
      abort() { if (this.filterSignal) this.filterSignal.abort(); super.abort(); }
      destroy() { if (this.filterSignal) this.filterSignal.abort(); super.destroy(); }
      load(context, config, callbacks) {
        if (context.type !== 'manifest' && context.type !== 'level') return super.load(context, config, callbacks);
        var serverFilter = false;
        if (singleTimeline && typeof location !== 'undefined') {
          var url = new URL(context.url, location.href);
          if (url.origin === location.origin && /^\/(?:px\/m|jp)\//.test(url.pathname)) {
            if (!local && /^\/px\/m\//.test(url.pathname)) {
              var timeout = 60_000;
              extendStartup?.(timeout + 5000);
              config = { ...config, timeout: timeout, loadPolicy: { ...config.loadPolicy,
                maxTimeToFirstByteMs: timeout, maxLoadTimeMs: timeout } };
            }
            if (!/[?&]__tvb_filter=1$/.test(url.search)) url.search += (url.search ? '&' : '?') + '__tvb_filter=1';
            context.url = url.href;
            serverFilter = true;
          }
        }
        var controller = this.filterSignal = new AbortController();
        super.load(context, config, Object.assign({}, callbacks, { onSuccess: async function (response, stats, ctx, networkDetails) {
          var text = response.data, filtered;
          if (typeof text === 'string' && context.type === 'manifest') {
            // Do not shorten one track independently of another track or variant.
            singleTimeline = (text.match(/^#EXT-X-STREAM-INF:/gm) || []).length <= 1 && !/^#EXT-X-MEDIA:.*(?:,|:)URI=/m.test(text);
            if (!singleTimeline) reportAdFilter({ outcome: 'skip-multi' });
          }
          var report = serverFilter && networkDetails && networkDetails.getResponseHeader && networkDetails.getResponseHeader('X-TVB-HLS-Filter');
          if (!report && serverFilter && typeof text === 'string' && text.startsWith('#EXTM3U\n# TVB: filtering\n')) {
            report = /\n# TVB-Filter: ([^\r\n]+)\n$/.exec(text)?.[1];
          }
          if (report) try { report = JSON.parse(report); } catch (_) { report = null; }
          if (report && report.outcome) {
            filtered = { report: report, count: report.outcome === 'filtered' ? report.ranges : 0 };
          }
          if (local && singleTimeline && typeof text === 'string' && !filtered) {
            var base = response.url || ctx.url;
            if (typeof location !== 'undefined') base = new URL(base, location.href).href;
            filtered = await filterPlaylist(text, base, controller.signal).catch(function () {});
          }
          if (controller.signal.aborted) return;
          if (filtered && filtered.report) reportAdFilter(filtered.report);
          if (filtered && filtered.count) {
            if (filtered.text) response.data = filtered.text;
            dismissNotice();
            notice = document.createElement('div');
            notice.className = 'ext-ad-notice';
            notice.textContent = '已过滤视频中广告(' + filtered.count + '条)';
            var button = document.createElement('button');
            button.type = 'button'; button.textContent = '撤销';
            button.onclick = function () { dismissNotice(); reportAdFilter({ outcome: 'undo' }); playOriginal(); };
            notice.appendChild(button);
            player.appendChild(notice);
            noticeTimer = setTimeout(dismissNotice, 10000);
          }
          callbacks.onSuccess(response, stats, ctx, networkDetails);
        } }));
      }
    };
  };

  var detailPosters = new WeakMap();
  function posterBackground(image) {
    var bg = $('#dbg'), url = image && (image.currentSrc || image.src);
    if (bg) bg.style.backgroundImage = url ? 'url(' + JSON.stringify(url) + ')' : '';
  }
  window.tvbHistoryPoster = function (info) {
    var state = detailPosters.get(info);
    return state && state.heading === $('h1', info) ? state.loaded || '' : '';
  };
  document.addEventListener('tvb:poster-missing', function (e) {
    var state = detailPosters.get(e.target.closest('#info'));
    if (!state || state.image !== e.target) return;
    if (state.current === state.previous) state.previous = '';
    state.image = null;
    state.loaded = '';
    posterBackground(null);
    state.useNext();
  });
  window.tvbDetailPoster = function (info, primary, sources, img, history, repo, normTitle) {
    if (!info) return;
    var heading = $('h1', info), title = normTitle(heading?.textContent), state = detailPosters.get(info);
    if (!state || state.heading !== heading) {
      var previous = state && title && state.title === title && state.repo === repo ? state.loaded || state.previous : '';
      state = { heading: heading, title: title, repo: repo, previous: previous, tried: new Set() };
      detailPosters.set(info, state);
      posterBackground(null);
    }
    if (!(history?.site?.split('|')[0] === String(repo) && title && title === normTitle(history.vod_name))) history = null;
    state.useNext = function () {
      if (state.image) return;
      function untried(urls) {
        return urls.map(url => String(url || '').trim()).find(url => url && !state.tried.has(url));
      }
      var pic = untried([state.previous, history?.vod_pic, primary]);
      if (!pic) sources.some(function (c) {
        if (c.s < 100) return false;
        pic = untried([c.d?.vod?.vod_pic, c.v.vod_pic]);
        return !!pic;
      });
      var poster = $('.iposter', info);
      if (!poster) { poster = document.createElement('div'); poster.className = 'iposter'; info.prepend(poster); }
      poster.classList.toggle('ext-poster-empty', !pic);
      if (!pic) { poster.textContent = '暂无封面'; return; }
      state.tried.add(pic);
      state.current = pic;
      poster.innerHTML = img(pic);
      var image = state.image = $('img', poster);
      if (!image) return;
      function loaded() {
        if (detailPosters.get(info) !== state || state.image !== image || !image.isConnected) return;
        state.loaded = pic;
        posterBackground(image);
        if (history?.vod_id == null || history.vod_pic === pic) return;
        void fetch('/api/history/poster', {
          method: 'POST', credentials: 'same-origin', keepalive: true, headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ site: history.site, vod_id: String(history.vod_id), vod_name: heading?.textContent, vod_pic: pic })
        }).then(function (response) { if (response.ok) history.vod_pic = pic; }).catch(function () {});
      }
      if (image.complete && image.naturalWidth) loaded();
      else image.addEventListener('load', loaded, { once: true });
    };
    state.useNext();
  };

  document.addEventListener('tvb:bandwidth', function (e) {
    var video = e.target, bits = e.detail && e.detail.bitsPerSecond;
    if (!video || video.id !== 'vd' || !Number.isFinite(bits) || bits <= 0) return;
    var net = $('#qbNet'); if (!net) return;
    var mode = net.textContent.split(' · ')[0];
    net.textContent = mode + ' · ' + (bits >= 8e6 ? (bits / 8e6).toFixed(1) + ' MB/s' : Math.round(bits / 8e3) + ' KB/s');
    net.title = '当前下载速度（hls.js 估算）';
  });

  // Track media events in capture phase because they do not bubble.
  var playTrace = new WeakMap();
  var playReasons = { '频繁卡顿': 'frequent-waiting', '播放卡住': 'stalled', '加载超时': 'startup-timeout', 'flv 播放器加载失败': 'flv-script' };
  ['emptied', 'timeupdate', 'seeking', 'seeked', 'tvb:play-failure'].forEach(function (event) {
    document.addEventListener(event, function (e) {
      var v = e.target;
      if (v.tagName !== 'VIDEO' || v.id !== 'vd') return;
      var s = playTrace.get(v);
      if (!s || event === 'emptied') { s = { position: null, seek: null }; playTrace.set(v, s); }
      if (event === 'timeupdate' && !v.seeking && !(s.seek && s.seek.active)) s.position = v.currentTime;
      if (event === 'seeking') s.seek = { from: s.position, to: v.currentTime, at: Date.now(), active: true };
      if (event === 'seeked') {
        if (s.seek) s.seek.active = false;
        s.position = v.currentTime;
      }
      if (event === 'emptied' || event === 'timeupdate' || event === 'seeked') syncFullscreenClock();
      if (event !== 'tvb:play-failure') return;
      var seek = s.seek, d = e.detail, why = d.why;
      var reason = playReasons[why] || (why.indexOf('HLS ') === 0 ? 'hls' : why.indexOf('FLV ') === 0 ? 'flv' : 'media-error');
      var payload = { reason: reason, hlsDetail: reason === 'hls' ? why.slice(4) : null,
        transport: d.transport, proxySegments: d.proxySegments, mediaType: d.mediaType, started: d.started, waits: d.waits,
        position: v.currentTime, seeking: v.seeking, readyState: v.readyState, mediaError: v.error && v.error.code,
        seekFrom: seek && seek.from, seekTo: seek && seek.to, seekAgeMs: seek && Date.now() - seek.at
      };
      fetch('/api/player-diagnostics', { method: 'POST', credentials: 'same-origin', keepalive: true,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }).catch(function () {});
    }, true);
  });

  // 站点 is a content view like 电影, so it is a category tab; app.js markNav highlights it by data-k.
  var lastCat = $('#topCats a:last-of-type');
  if (lastCat) {
    var a = document.createElement('a');
    a.href = '#/browse'; a.setAttribute('data-k', 'browse'); a.textContent = '站点';
    lastCat.after(a);
  }

  var css = document.createElement('style');
  css.textContent = '.ext-cfg textarea{min-height:80px;resize:vertical;font:12px monospace}' +
    // native arrows overlap the pill border and long text
    '#repoSel,.pbtns select,.bar select{-webkit-appearance:none;appearance:none;padding-right:28px;text-overflow:ellipsis;' +
    'background-image:url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 10 6%27%3E%3Cpath d=%27M1 1l4 4 4-4%27 fill=%27none%27 stroke=%27%23a4a8b3%27 stroke-width=%271.5%27/%3E%3C/svg%3E");' +
    'background-repeat:no-repeat;background-position:right 11px center;background-size:10px 6px}' +
    '.pbtns select{padding-left:14px}' +
    // logo text is just "TVBox": the header row has no width to spare
    '.logo span{display:none}' +
    // below 1028px the one-row header cuts category tabs; the clock's 53px goes to them (upstream hides it below 761px)
    '@media(max-width:1027px){#clock{display:none}}' +
    '.hitem .ext-src{display:inline-block;margin-right:6px;padding:0 6px;border-radius:6px;font-size:11px;background:var(--grad,#2f7cf6);color:#fff;vertical-align:1px}' +
    'html:has(.ext-web-fs){overflow:hidden}#app:has(.ext-web-fs){animation:none}' +
    'html:has(.ext-web-fs) #top,.detail:has(>.ext-web-fs)>.side{visibility:hidden}' +
    '#app .detail>.ext-web-fs{position:fixed;inset:0;z-index:50;display:flex;flex-direction:column;background:#000}' +
    '.ext-web-fs>#pl{flex:1;min-height:0;height:auto;aspect-ratio:auto;margin:0;padding:0;border-radius:0;box-shadow:none}' +
    '.ext-web-fs>#pl video{object-fit:contain}' +
    '.ext-web-fs>.pbtns{justify-content:center;margin:0;padding:8px 8px max(8px,env(safe-area-inset-bottom))}' +
    '.ext-web-fs>:not(#pl):not(.pbtns),.ext-web-fs #bSwitch,.ext-web-fs #bFav{display:none}' +
    '.ext-fs-clock{display:none;position:absolute;z-index:5;top:calc(12px + env(safe-area-inset-top));right:calc(12px + env(safe-area-inset-right));color:rgba(255,255,255,.8);font-size:12px;font-variant-numeric:tabular-nums;text-shadow:0 1px 3px #000;pointer-events:none}' +
    '.ext-ad-notice{position:absolute;z-index:5;left:50%;bottom:52px;transform:translateX(-50%);display:flex;align-items:center;gap:8px;width:max-content;max-width:95%;padding:5px 10px;border-radius:8px;background:rgba(0,0,0,.82);color:#fff;font-size:13px;pointer-events:none}' +
    '.ext-ad-notice button{pointer-events:auto;background:rgba(255,255,255,.2);box-shadow:none;padding:4px 8px;white-space:nowrap}' +
    '#pl>.ext-startup-spinner{position:absolute;z-index:2;top:calc(50% - 38px);inset-inline:0;margin-inline:auto;pointer-events:none}' +
    '.iposter.ext-poster-empty{display:grid;place-items:center;background:#1d2025;color:#aeb3bf;font-size:13px}' +
    '.ext-player-overlays{position:absolute;inset:0 0 auto;pointer-events:none}' +
    '#pl .ext-player-overlays>.ov{position:static}' +
    '#pl .ext-player-overlays>#qb{position:relative;width:fit-content}' +
    '#pl:is(:hover,.show):not(:is(:fullscreen,:-webkit-full-screen,.ext-web-fs>#pl):not(.ext-pointer-active,.show)) #qb{top:0}' +
    'body.watching #qb .qb-dot{display:none}' +
    '#pl:not(:hover):not(.show) .ext-player-overlays>.ov,' +
    ':is(#pl:fullscreen,#pl:-webkit-full-screen,.ext-web-fs>#pl):not(.ext-pointer-active):not(.show) .ext-player-overlays>.ov,' +
    '#pl:not(.ext-pointer-active) #qb.ext-badge-idle{display:none}' +
    '#pl.ext-cursor-idle:hover,#pl.ext-cursor-idle:hover>video{cursor:none}' +
    ':is(#pl:fullscreen,#pl:-webkit-full-screen,.ext-web-fs>#pl)>.ext-fs-clock{display:block}' +
    // Linux Chrome styles the option popup from page CSS: light text on a light popup without this
    'select{color-scheme:dark}select option{background-color:#1d2025;color:#f2f3f5}select option:disabled{color:#6b6f78}';
  document.head.appendChild(css);

  var siteNames = {}; // repo -> Promise of {siteKey: name}
  function siteName(repo, key) {
    siteNames[repo] = siteNames[repo] || fetch('/api/sites?repo=' + encodeURIComponent(repo), { credentials: 'same-origin' })
      .then(function (r) { return r.json(); })
      .then(function (j) { var m = {}; (j.sites || []).forEach(function (s) { m[s.key] = s.name; }); return m; })
      .catch(function () { return {}; });
    return siteNames[repo].then(function (m) { return m[key] || key; });
  }
  function markSources() {
    [].forEach.call(document.querySelectorAll('#app .vod[data-hist]:not([data-ext-src]), #app .hitem:not([data-ext-src])'), function (el) {
      el.setAttribute('data-ext-src', '1');
      var repo = el.getAttribute('data-repo'), key = el.getAttribute('data-site');
      if (!repo || !key) return;
      siteName(repo, key).then(function (name) {
        var tag = document.createElement('span');
        tag.textContent = name;
        if (el.classList.contains('hitem')) {
          var t = $('.t > div', el); if (!t) return;
          tag.className = 'ext-src'; t.insertBefore(tag, t.firstChild);
        } else {
          var pic = $('.pic', el); if (!pic || $('.site', pic)) return;
          tag.className = 'site'; pic.appendChild(tag);
        }
      });
    });
  }

  var defaultTitle = document.title;
  var headerClock = $('#clock');
  function fmtClockTime(s) {
    s = Math.max(0, Math.floor(s || 0));
    var h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
    return (h ? h + ':' : '') + String(m).padStart(2, '0') + ':' + String(x).padStart(2, '0');
  }
  function syncFullscreenClock() {
    var clock = $('.ext-fs-clock');
    if (!clock) return;
    var now = new Date();
    var time = (headerClock && headerClock.textContent) || String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
    var v = $('#vd'), prog = v && Number.isFinite(v.duration) && v.duration > 0 ? fmtClockTime(v.currentTime) + ' / ' + fmtClockTime(v.duration) + ' · ' : '';
    var text = prog + time;
    if (clock.textContent !== text) clock.textContent = text;
  }
  if (headerClock) new MutationObserver(syncFullscreenClock).observe(headerClock, { childList: true });
  document.addEventListener('loadedmetadata', function (e) {
    if (e.target.id !== 'vd') return;
    syncFullscreenClock();
    var rate = $('#bRate');
    if (rate) try { e.target.playbackRate = Number(rate.value); } catch (_) { rate.value = String(e.target.playbackRate); }
  }, true);
  function episodeNumber(name) {
    var text = name.replace(/\[.*?\]|\(.*?\)/g, '').replace(/\b(?:19|20)\d{2}\b/g, '')
      .replace(/2160p|1080p|720p|480p|4k|h26[45]|x26[45]|mp4/g, '');
    var match = text.match(/(?:ep|第|e|[-.\s])\s?(\d{1,4})/);
    var digits = match ? match[1] : text.replace(/\D+/g, '');
    return digits && Number(digits) <= 2147483647 ? Number(digits) : -1;
  }
  function resumeEpisode(eps, name) {
    if (eps.length === 1) return 0;
    name = String(name || '').toLowerCase();
    var number = episodeNumber(name), best = 0, selected = -1;
    eps.forEach(function (ep, i) {
      var title = String(ep.name || '').toLowerCase();
      var score = title === name ? 100 : number !== -1 && episodeNumber(title) === number ? 80 :
        number === -1 && name.length >= 2 && title.includes(name) ? 70 :
        number === -1 && title.length >= 2 && name.includes(title) ? 60 : 0;
      if (score > best) { best = score; selected = i; }
    });
    return selected;
  }
  function findLineEpisode(lines, name) {
    for (var i = 0; i < lines.length; i++) {
      var ei = resumeEpisode(lines[i].eps, name);
      if (ei >= 0) return { li: i, ei: ei };
    }
    return null;
  }
  window.tvbResumeEpisode = resumeEpisode;
  window.tvbFindEpisode = findLineEpisode;
  window.tvbRestoreHistory = function (player, history) {
    if (!history) return 0;
    window.tvbSetRatePicker(history.playback_rate || 1);
    if (history.site === player.repo + '|' + player.site && String(history.vod_id) === String(player.id)) {
      var line = player.lines.findIndex(function (line) { return line.flag === history.flag; });
      if (line >= 0) player.li = line;
    }
    var episode = resumeEpisode(player.lines[player.li].eps, history.ep_name);
    if (episode < 0) {
      var found = findLineEpisode(player.lines, history.ep_name);
      if (found) { player.li = found.li; episode = found.ei; }
    }
    player.ei = Math.max(0, episode);
    if (episode < 0) return 0;
    var pos = history.position || 0;
    return history.duration > 0 && pos >= history.duration - 8 ? 0 : pos;
  };
  window.tvbStartPosition = function (position, history, source) {
    var opening = history && history.opening;
    return Math.max(0, source.resumePosition ?? position ?? 0, opening >= 0 && opening != null ? opening : source.autoOpening || 0);
  };
  window.tvbSetRatePicker = function (speed) {
    var rate = $('#bRate');
    if (!rate || !Number.isFinite(speed) || speed <= 0) return;
    var value = String(speed);
    if (!rate.querySelector('option[value="' + value + '"]')) rate.add(new Option(value + 'x', value));
    rate.value = value;
  };
  document.addEventListener('ratechange', function (e) {
    var video = e.target;
    // Loading a new source can reset playbackRate before metadata is available.
    if (video.id === 'vd' && video.readyState) window.tvbSetRatePicker(video.playbackRate);
  }, true);
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' || document.fullscreenElement || document.webkitFullscreenElement) return;
    var exit = $('.ext-web-fs .ext-web-fs-btn');
    if (exit) { e.preventDefault(); exit.click(); }
  });
  function playerActivity(player) {
    var idle;
    function hide() { clearTimeout(idle); player.classList.remove('ext-pointer-active', 'ext-cursor-idle'); }
    function show(e) {
      var hasCursor = e && (e.pointerType === 'mouse' || e.pointerType === 'pen');
      player.classList.add('ext-pointer-active');
      player.classList.remove('ext-cursor-idle');
      clearTimeout(idle);
      idle = setTimeout(function () {
        player.classList.remove('ext-pointer-active');
        if (hasCursor) player.classList.add('ext-cursor-idle');
      }, 2500);
    }
    player.addEventListener('pointerenter', show);
    player.addEventListener('pointermove', show);
    player.addEventListener('pointerdown', show);
    player.addEventListener('pointerleave', hide);
    function focus() { player.focus({ preventScroll: true }); hide(); show(); }
    function changed() { if ((document.fullscreenElement || document.webkitFullscreenElement) === player) focus(); else hide(); }
    player.addEventListener('fullscreenchange', changed);
    player.addEventListener('webkitfullscreenchange', changed);
    return focus;
  }
  function updatePlayerControls() {
    var name = $('#nowp'), ep = $('#eps .ep.on');
    var title = name ? name.textContent.trim() : '';
    var episode = ep ? ep.textContent.trim() : '';
    if (/^\d+$/.test(episode)) episode = '第' + episode.padStart(2, '0') + '集';
    if (title && episode && episode !== title) title += ' ' + episode;
    if (document.title !== (title || defaultTitle)) document.title = title || defaultTitle;

    var rate = $('#bRate');
    if (rate && !rate.querySelector('option[value="1.75"]')) {
      rate.add(new Option('1.75x', '1.75'), rate.querySelector('option[value="2"]'));
    }
    var player = $('#pl'), fullscreen = $('#bFs');
    if (player && !$('.ext-fs-clock', player)) {
      var clock = document.createElement('span');
      clock.className = 'ext-fs-clock'; clock.setAttribute('aria-hidden', 'true');
      player.appendChild(clock);
      syncFullscreenClock();
    }
    if (player && fullscreen && !$('.ext-web-fs-btn', fullscreen.parentElement)) {
      player.tabIndex = -1;
      var focusPlayer = playerActivity(player);
      var button = document.createElement('button');
      button.type = 'button'; button.className = 'ext-web-fs-btn'; button.textContent = '网页全屏';
      button.onclick = function () {
        var active = player.parentElement.classList.toggle('ext-web-fs');
        button.textContent = active ? '退出网页全屏' : '网页全屏';
        focusPlayer();
      };
      fullscreen.after(button);
    }
  }
  new MutationObserver(function () { markSources(); updatePlayerControls(); }).observe($('#app'), { childList: true, subtree: true }); // app.js rebuilds #app on every navigation
  updatePlayerControls();

  // Admin items in the ☰ menu: #navLinks cannot shrink, and on phones .pref must fit upstream's 110px slot.
  function addButton() { // rechecked when the login dialog closes: app.js logs in without a reload
    if ($('.ext-add')) return;
    fetch('/api/me', { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (j) {
      var pw = $('#pwBtn');
      if (!j.user || !j.user.is_admin || !pw || $('.ext-add')) return;
      [['ext-add', '添加配置', openAdd], ['ext-refresh', '刷新配置', refreshConfig]].forEach(function (d) {
        var item = document.createElement('a');
        item.href = 'javascript:void 0'; item.className = d[0]; item.textContent = d[1];
        pw.parentNode.insertBefore(item, pw);
        item.onclick = function () { $('#menu').classList.add('hidden'); d[2](); };
      });
    }).catch(function () { });
  }

  function note(msg, ms) { // same look as app.js toast()
    var d = document.createElement('div'); d.textContent = msg; $('#toast').appendChild(d);
    setTimeout(function () { d.remove(); }, ms || 4000);
    return d;
  }

  function bindSyncRepo(select) {
    if (!select) return;
    var pending = Promise.resolve();
    function remember() {
      var repo = select.value;
      if (!repo) return;
      pending = pending.then(function () {
        return fetch('/api/history/active-config', {
          method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ repo: repo })
        }).then(function (response) { if (!response.ok) throw new Error('active config'); });
      }).catch(function () { note('未能保存历史同步用的当前配置'); });
    }
    select.addEventListener('change', remember);
    new MutationObserver(remember).observe(select, { childList: true });
    remember();
  }

  // Re-fetches the selected config (same as the admin page's 刷新), then reloads so sites and views use it.
  function refreshConfig() {
    var repo = $('#repoSel').value; // "" while the list loads or after it failed
    if (!repo) { note('配置列表还在加载，请稍后再试'); return; }
    var busy = note('刷新配置中…', 60000);
    fetch('/api/configs/' + encodeURIComponent(repo) + '/refresh', { method: 'POST', credentials: 'same-origin' })
      .then(function (r) { return r.json(); })
      .then(function (j) { if (j.error) throw new Error(j.error); location.reload(); })
      .catch(function (e) { busy.remove(); note('刷新失败：' + e.message); });
  }
  addButton();
  var login = $('#loginView');
  if (login) new MutationObserver(function () { if (login.classList.contains('hidden')) addButton(); }).observe(login, { attributes: true, attributeFilter: ['class'] });

  function openAdd() {
    if ($('.ext-cfg')) return;
    var m = document.createElement('div');
    m.className = 'modal ext-cfg';
    m.innerHTML = '<form class="card"><h2>添加配置</h2>' +
      '<input name="url" placeholder="配置地址（TVBox / FongMi 接口）">' +
      '<input name="name" placeholder="名称（可选）">' +
      '<textarea name="content" placeholder="或粘贴配置 JSON（可选）"></textarea>' +
      '<div class="row"><button type="submit">添加</button><button type="button" class="ghost" data-close>取消</button></div>' +
      '<p class="err"></p></form>';
    document.body.appendChild(m);
    var f = $('form', m), err = $('.err', m);
    var closed = false; // cancelled mid-request: do not switch
    $('[data-close]', m).onclick = function () { closed = true; m.remove(); };
    var submit = $('button[type=submit]', m);
    f.onsubmit = function (e) {
      e.preventDefault();
      if (submit.disabled) return;
      var b = { url: f.url.value.trim(), name: f.name.value.trim(), content: f.content.value.trim() };
      err.textContent = '加载配置中…';
      submit.disabled = true;
      fetch('/api/configs', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          if (j.error) { err.textContent = j.error; submit.disabled = false; return; }
          if (closed) return;
          // switch like FongMi; app.js reads the selected repo from localStorage 'repo'
          err.textContent = '已添加并切换：' + j.info;
          try { localStorage.setItem('repo', j.repo); } catch (e2) { }
          setTimeout(function () { location.hash = '#/browse'; location.reload(); }, 800);
        })
        .catch(function (e2) { err.textContent = e2.message; submit.disabled = false; });
    };
  }
})();
