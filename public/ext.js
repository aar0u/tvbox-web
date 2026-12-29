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
    var ends = new Set(boundaries).add(fragments.length);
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
      } else if (/^#(EXTINF|EXT-X-(DISCONTINUITY|PROGRAM-DATE-TIME|BITRATE))$/.test(tag) || line === '#EXT-X-KEY:METHOD=NONE') {
        if (tag === '#EXTINF') duration = Number(line.slice(8).split(',', 1)[0]);
        pending.push(line);
      } else if (line.startsWith('#EXT')) {
        // Do not cut tags with state across segments, such as MAP, BYTERANGE and a KEY that encrypts.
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

  // Startup waits for the source config: say so in the empty page, or as a toast when the page already has content.
  window.tvbConfigWait = function (ready, inPage) {
    var box = document.createElement('div'), start = Date.now();
    box.className = 'ext-wait'; box.setAttribute('role', 'status');
    box.innerHTML = '<span class="spin"></span>正在加载源配置…<span class="muted" aria-hidden="true"></span>';
    var show = setTimeout(function () { $(inPage ? '#app' : '#toast').appendChild(box); }, 300); // no flash when cached
    var tick = setInterval(function () { box.lastChild.textContent = Math.round((Date.now() - start) / 1000) + ' 秒'; }, 1000);
    ready.then(function () { clearTimeout(show); clearInterval(tick); box.remove(); $('.pref').classList.add('ext-ready'); });
  };

  window.tvbPlayerLoading = function (player, loading) {
    player.querySelector('.ext-startup-spinner')?.remove();
    if (!loading) return;
    var spinner = document.createElement('span');
    spinner.className = 'spin ext-startup-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    player.querySelector('#pmsg').prepend(spinner);
  };

  // Called for every hls.js before it attaches; without a filtering loader once the viewer has undone the filter.
  window.tvbFollowHls = function (hls, video, playlistLoader) {
    if (playlistLoader) hls.once(window.Hls.Events.DESTROYING, playlistLoader.dismissNotice);
    window.tvbAudioTracks?.(hls, video);
    window.tvbSubtitleTracks?.(hls, video);
    showBitrate(hls);
    askForRanges(hls);
  };
  // Ask for segments the way FongMi does: some CDNs skip their cache, and are many times slower, without a Range header.
  // The relay passes it on.
  function askForRanges(hls) {
    hls.config.fLoader = class extends window.Hls.DefaultConfig.loader {
      load(context, config, callbacks) {
        if (!context.rangeEnd) context.headers = { ...context.headers, Range: 'bytes=0-' };
        super.load(context, config, callbacks);
      }
    };
  }
  // Adds the measured bitrate to the resolution badge. Not graded: how well a source was encoded matters as much as its bitrate.
  function showBitrate(hls) {
    var Events = window.Hls.Events, badge = $('#qbRes'), level, bits, seconds;
    hls.on(Events.FRAG_LOADED, function (_, data) {
      var frag = data.frag;
      // the logos an episode opens with are nearly still and take hardly any data
      if (frag.type !== 'main' || frag.sn === 'initSegment' || frag.start < 30) return;
      if (frag.level !== level) { level = frag.level; bits = seconds = 0; delete badge.dataset.extRate; }
      bits += frag.stats.loaded * 8; seconds += frag.duration;
      var mbps = bits / seconds / 1e6;
      if (seconds >= 20) badge.dataset.extRate = mbps.toFixed(mbps < 10 ? 1 : 0) + 'Mbps';
    });
    hls.once(Events.DESTROYING, function () { delete badge.dataset.extRate; });
  }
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
  window.tvbDetailPoster = function (info, vod, sources, img, history, media, normTitle, initial) {
    if (!info) return;
    var heading = $('h1', info), title = normTitle(heading?.textContent), state = detailPosters.get(info);
    var yearOf = value => /^\d{4}/.exec(String(value || '').trim())?.[0];
    var year = yearOf(vod.vod_year), repo = media.site.split('|', 1)[0];
    var sameYear = other => !year || !other || year === other;
    function canReuse(site, id, otherYear) {
      if (site?.split('|', 1)[0] !== repo || !sameYear(otherYear)) return false;
      return (site === media.site && id != null && media.id != null && String(id) === String(media.id)) ||
        (!!year && year === otherYear);
    }
    function matches(other) {
      return !!title && !!other && title === normTitle(other.vod_name) && sameYear(yearOf(other.vod_year));
    }
    if (!state || state.heading !== heading) {
      var previous = state && title && state.title === title && canReuse(state.site, state.id, state.year) ? state.loaded || state.previous : '';
      state = { heading: heading, title: title, year: year, site: media.site, id: media.id, previous: previous, tried: new Set() };
      detailPosters.set(info, state);
      posterBackground(null);
    }
    if (!(matches(history) && canReuse(history.site, history.vod_id, yearOf(history.vod_year)))) history = null;
    var initialPic = initial && matches({ vod_name: initial.name, vod_year: initial.year }) ? initial.pic : '';
    state.useNext = function () {
      if (state.image) return;
      function untried(urls) {
        return urls.map(url => String(url || '').trim()).find(url => url && !state.tried.has(url));
      }
      var pic = untried([state.previous, history?.vod_pic, vod.vod_pic, initialPic]);
      if (!pic) sources.some(function (c) {
        var detail = c.d?.vod;
        if (c.s < 100 || !matches(detail || c.v)) return false;
        pic = untried([detail?.vod_pic, matches(c.v) ? c.v.vod_pic : '']);
        return !!pic;
      });
      var poster = $('.iposter', info);
      if (!poster) { poster = document.createElement('div'); poster.className = 'iposter'; info.prepend(poster); }
      poster.classList.toggle('ext-poster-empty', !pic);
      if (!pic) {
        poster.textContent = '暂无封面';
        if (info.dispatchEvent) info.dispatchEvent(new Event('tvb:poster-wanted')); // app.js searches other sites once
        return;
      }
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
      if (event === 'emptied' || event === 'timeupdate' || event === 'seeked') syncPlayerTime();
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

  // 配置 opens the sites of the config picked beside it; app.js markNav highlights it by data-k.
  var pref = $('#navLinks .pref');
  if (pref) {
    var a = document.createElement('a');
    a.href = '#/browse'; a.className = 'ext-sites'; a.setAttribute('data-k', 'browse'); a.textContent = '配置';
    pref.before(a);
    if ($('#repoSel')) {
      pref.after(picker($('#repoSel'), pref.title));
      pref.classList.add('ext-native'); // only once something stands in for it
    }
  }

  // A button with a grid of choices under it, shared by the search scope and the config and site pickers.
  // `closed(target)` gets the outside element that was clicked or tabbed to, if that is how it closed.
  function dropdown(opened, closed) {
    var host = document.createElement('span'), btn = document.createElement('button'), list = document.createElement('div');
    host.className = 'ext-dd';
    btn.type = 'button';
    btn.setAttribute('aria-expanded', 'false');
    list.className = 'ext-dd-list hidden';
    host.append(btn, list);
    function toggle(open, target) {
      if (open === !list.classList.contains('hidden')) return;
      list.classList.toggle('hidden', !open);
      btn.setAttribute('aria-expanded', String(open));
      if (!open) return closed && closed(target);
      layout();
      if (opened) opened();
    }
    // the button shows only the value, so the name has to say what it picks
    function name(text) {
      btn.setAttribute('data-tip', text);
      btn.setAttribute('aria-label', text);
    }
    // also called after a refill, as the list may open before its choices arrive
    function layout() {
      if (list.classList.contains('hidden')) return;
      // about ten rows to a column, as many columns as the screen holds, moved left to stay on it
      var cols = Math.max(1, Math.min(4, Math.floor((window.innerWidth - 30) / 150), Math.ceil(list.children.length / 10)));
      list.style.gridTemplateColumns = 'repeat(' + cols + ',150px)';
      list.style.left = '0px';
      var box = list.getBoundingClientRect(), over = box.right - (document.documentElement.clientWidth - 8);
      if (over > 0) list.style.left = -Math.min(over, box.left - 8) + 'px';
    }
    btn.onclick = function () { toggle(list.classList.contains('hidden')); };
    document.addEventListener('click', function away(e) {
      if (host.isConnected === false) return document.removeEventListener('click', away); // app.js rebuilt the page
      if (!host.contains(e.target)) toggle(false, e.target);
    });
    // No page hotkeys while the picker has focus or its list is open, as app.js only exempts native selects. Window
    // capture runs before its document listeners.
    window.addEventListener('keydown', function keys(e) {
      if (host.isConnected === false) return window.removeEventListener('keydown', keys, true);
      if (!host.contains(e.target) && list.classList.contains('hidden')) return;
      // arrows are how a TV remote moves on
      var pass = /^Arrow/.test(e.key) && list.classList.contains('hidden');
      // Not focusout: that fires on mousedown, and the click handler above already covers the pointer.
      if (pass || e.key === 'Tab') setTimeout(function () { if (!host.contains(document.activeElement)) toggle(false, document.activeElement); });
      if (pass) return;
      e.stopPropagation();
      if (e.key === 'Escape') { toggle(false); btn.focus(); }
    }, true);
    return { host: host, btn: btn, list: list, close: toggle.bind(null, false), name: name, layout: layout };
  }

  // Shows an app.js select in the shared style; the hidden select stays what app.js fills and reads.
  function picker(select, hint) {
    var dd = dropdown();
    function show() {
      var picked = select.options[select.selectedIndex];
      dd.btn.textContent = picked ? picked.text : '';
      dd.name(hint + (picked ? '：' + picked.text : ''));
      [].forEach.call(dd.list.children, function (item) { item.setAttribute('aria-current', String(item.value === select.value)); });
    }
    function fill() {
      dd.list.textContent = '';
      [].forEach.call(select.options, function (o) {
        var item = document.createElement('button');
        item.type = 'button'; item.value = o.value; item.textContent = o.text; item.disabled = o.disabled;
        item.setAttribute('data-tip', o.text);
        item.onclick = function (e) {
          dd.close();
          // a focused picker swallows the player hotkeys, so only a keyboard pick keeps focus
          if (e.detail) item.blur(); else dd.btn.focus();
          if (select.value === item.value) return;
          select.value = item.value;
          select.dispatchEvent(new Event('change'));
        };
        dd.list.append(item);
      });
      show();
      dd.layout();
    }
    select.tabIndex = -1;
    select.setAttribute('aria-hidden', 'true');
    select.addEventListener('change', show);
    new MutationObserver(fill).observe(select, { childList: true });
    fill();
    return dd.host;
  }

  // Filter rows of the 站点 view (TVBox `filters`). The returned load(tid, request) shows the rows of category `tid` and passes the
  // chosen values to `request` as the api's `ext`; a response those values have since replaced never settles.
  window.tvbFilters = function (cats, home, reload) {
    var box = document.createElement('div'), chosen = {}, shown, open = false;
    cats.after(box);
    // Picking a category unfolds its rows; clicking it again folds them, as they push the posters down.
    // A category with filters carries a funnel (as in FongMi) and the number of choices made.
    function rowsOf(tid) { return [].concat((home.filters || {})[tid] || []); } // a site may send one filter unwrapped, as FongMi allows
    function update() {
      [].forEach.call(cats.querySelectorAll('.tab'), function (tab) {
        var tid = tab.getAttribute('data-tid'), rows = rowsOf(tid);
        tab.tabIndex = 0; // app.js leaves these out of keyboard and remote focus, and they open the filters
        if (!rows.length) return;
        var count = rows.filter(function (f) { var v = values(tid)[f.key]; return v !== undefined && v !== ''; }).length;
        tab.setAttribute('data-filters', count || '');
        tab.setAttribute('aria-expanded', String(open && tid === shown));
      });
      [].forEach.call(box.querySelectorAll('.ext-filter'), function (row) { row.hidden = !open; });
    }
    // Capture, so that app.js does not reload the category that is only being unfolded.
    cats.addEventListener('click', function (e) {
      var tab = e.target.closest('.tab');
      if (!tab) return;
      if (!tab.getAttribute('data-tid')) show(''); // 推荐 loads nothing, so the last category's rows go here
      if (!tab.hasAttribute('data-filters')) return;
      if (!tab.classList.contains('on')) { open = true; return; }
      e.stopPropagation();
      open = !open;
      update();
    }, true);
    function values(tid) {
      return chosen[tid] = chosen[tid] || rowsOf(tid).reduce(function (all, f) { if (f.init) all[f.key] = f.init; return all; }, {});
    }
    function ext(tid) {
      var picked = values(tid), out = {};
      Object.keys(picked).forEach(function (k) { if (picked[k] !== '') out[k] = picked[k]; });
      return Object.keys(out).length ? JSON.stringify(out) : '';
    }
    update(); // app.js calls load only when a category is fetched
    function show(tid) {
      if (tid !== shown) {
        shown = tid;
        box.textContent = '';
        rowsOf(tid).forEach(function (f) {
          var row = document.createElement('div'), label = document.createElement('span');
          row.className = 'tabs ext-filter'; label.className = 'muted'; label.textContent = f.name; row.appendChild(label);
          var current = values(tid)[f.key];
          (f.value || []).forEach(function (option, i) {
            var item = document.createElement('span');
            item.textContent = option.n; item.tabIndex = 0;
            item.className = 'tab' + ((current === undefined ? i === 0 : String(option.v) === String(current)) ? ' on' : '');
            item.onclick = function () {
              values(tid)[f.key] = option.v;
              [].forEach.call(row.querySelectorAll('.tab'), function (x) { x.classList.toggle('on', x === item); });
              update();
              reload();
            };
            row.appendChild(item);
          });
          box.appendChild(row);
        });
        update();
      }
    }
    return function (tid, request) {
      show(tid);
      var sent = ext(tid);
      function current() { return ext(tid) === sent; }
      return request(sent).then(
        function (j) { return current() ? j : new Promise(function () { }); },
        function (e) { if (current()) throw e; return new Promise(function () { }); });
    };
  };

  // Search scope inside the header search box, so it is chosen before anything is sent; remembered per config.
  // Any number of sites, comma-joined as /api/search takes them; none ticked searches them all.
  var scopeKey = function (repo) { return 'searchSite:' + repo; };
  window.tvbSearchSite = function (repo) { return localStorage.getItem(scopeKey(repo)) || ''; };
  function addScope(form, repoSel) {
    var scopeRepo = '', failed = false, before = '';
    // One search when the list closes, not one per tick: sites may block a client that keeps searching.
    var dd = dropdown(function () { before = window.tvbSearchSite(scopeRepo); }, function (target) {
      // in the search box a new query or the submit button follows, so do not search the old one first
      if (target && form.contains(target)) return;
      if (window.tvbSearchSite(scopeRepo) !== before) rerun();
    });
    var btn = dd.btn, list = dd.list;
    dd.host.classList.add('ext-scope');
    form.prepend(dd.host);
    // Enter in the search box submits with the list still open
    form.addEventListener('submit', function () { before = window.tvbSearchSite(scopeRepo); dd.close(); });

    function row(key, name) {
      var label = document.createElement('label'), box = document.createElement('input'), text = document.createElement('span');
      box.type = 'checkbox';
      box.value = key;
      text.textContent = name;
      label.setAttribute('data-tip', name);
      label.append(box, text);
      list.append(label);
    }
    function boxes() { return [].slice.call(list.querySelectorAll('input')); }
    function ticked() { return boxes().filter(function (b) { return b.checked && b.value; }); }
    function show() {
      var on = ticked();
      boxes()[0].checked = !on.length; // 全部
      btn.textContent = !on.length ? '全部' : on.length === 1 ? on[0].parentNode.textContent : '已选 ' + on.length;
      dd.name('搜索范围：' + (on.length ? on.map(function (b) { return b.parentNode.textContent; }).join('、') : '全部'));
    }
    function fill(sites, saved) {
      list.textContent = '';
      row('', '全部');
      sites.forEach(function (s) { row(s.key, s.name); });
      var keys = saved.split(',');
      boxes().forEach(function (b) { b.checked = !!b.value && keys.indexOf(b.value) >= 0; });
      show();
      dd.layout();
    }
    function save() { localStorage.setItem(scopeKey(scopeRepo), ticked().map(function (b) { return b.value; }).join(',')); }
    function rerun() {
      if (/^#\/search/.test(location.hash)) window.dispatchEvent(new Event('hashchange')); // app.js reruns the search
    }
    list.onchange = function (e) {
      if (!e.target.value) boxes().forEach(function (b) { b.checked = false; });
      show();
      save();
    };

    function loadScope() {
      var repo = repoSel.value;
      if (!repo || (repo === scopeRepo && !failed)) return;
      var switched = !!scopeRepo && repo !== scopeRepo;
      scopeRepo = repo;
      failed = false;
      fill([], '');
      fetch('/api/sites?repo=' + encodeURIComponent(repo), { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (j) {
        if (repo !== scopeRepo) return;
        var saved = window.tvbSearchSite(repo);
        fill(j.sites.filter(function (s) { return s.supported && s.searchable !== 0; }), saved);
        save(); // drops remembered sites that left the config
        // a search still showing the previous config's or a gone site's results reruns
        if (switched || window.tvbSearchSite(repo) !== saved) rerun();
      }).catch(function () {
        if (repo !== scopeRepo) return;
        failed = true;
        // searches still use the remembered sites, so show them by key rather than 全部
        var saved = window.tvbSearchSite(repo);
        fill(saved ? saved.split(',').map(function (k) { return { key: k, name: k }; }) : [], saved);
      });
    }
    repoSel.addEventListener('change', loadScope);
    new MutationObserver(loadScope).observe(repoSel, { childList: true });
    fill([], '');
    loadScope();
  }
  var searchForm = $('#searchForm'), repoSelect = $('#repoSel');
  if (searchForm && repoSelect) addScope(searchForm, repoSelect);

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
      var cover = !el.classList.contains('hitem') && $('.pic', el);
      if (cover) {
        var del = document.createElement('button');
        del.type = 'button'; del.className = 'ext-del'; del.textContent = '✕';
        del.setAttribute('aria-label', '删除观看记录');
        cover.appendChild(del);
      }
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

  // History saves that report failure (app.js sends through here). `failedIn` is the player whose latest save failed.
  var saveSeq = 0, failedIn = null, heldURL = null, closing = false;
  // a closing page is still 'visible' at pagehide; this listener runs before the player's, which saves there
  window.addEventListener('pagehide', function () { closing = true; });
  window.addEventListener('pageshow', function () { closing = false; });
  window.tvbSendHistory = function (body, force, toast) {
    var marks = skipState().set;
    if (Object.keys(marks).length) body = JSON.stringify(Object.assign(JSON.parse(body), marks));
    // a hidden or closing page cannot read the answer; the beacon is the sturdier send there
    if (force && (closing || document.visibilityState === 'hidden') && navigator.sendBeacon) {
      try { navigator.sendBeacon('/api/history', new Blob([body], { type: 'text/plain' })); return; } catch (e) { }
    }
    var seq = ++saveSeq, player = window.tvbFlushHistory, ctl = window.AbortController ? new AbortController() : null;
    if (ctl) setTimeout(function () { ctl.abort(); }, 5000);
    return fetch('/api/history', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: body, keepalive: true, signal: ctl && ctl.signal })
      .then(function (r) { return r.text().then(function () { return r.ok; }); }) // an unread answer stays open until the abort
      .catch(function () { return false; })
      .then(function (ok) {
        if (seq !== saveSeq) return ok; // an older answer must not overrule a newer one
        // During playback the next save makes up for a single failure; a forced one, as on pause, may be the last.
        if (!ok && (force || failedIn === player)) toast('观看记录保存失败，请检查网络或刷新页面', 5000);
        failedIn = ok ? null : player;
        return ok;
      });
  };
  // Leaving the player waits for its last save, and a failed one can keep the player open.
  // app.js does not turn the page while this returns true.
  window.tvbHoldPage = function (e) {
    var flush = window.tvbFlushHistory;
    if (!flush || e.tvbSaved) return false;
    var from = heldURL || e.oldURL, to = location.href;
    if (to === from) { heldURL = null; return true; }
    heldURL = from;
    Promise.resolve(flush()).then(function (ok) {
      if (location.href !== to) return; // a later navigation decides
      heldURL = null;
      // ok is undefined when there was nothing new to send
      if ((ok === false || (ok === undefined && failedIn === flush)) && !confirm('观看记录保存失败，仍要离开吗？\n取消则留在播放页。')) return window.history.replaceState(null, '', from);
      var go = new Event('hashchange');
      go.tvbSaved = true;
      window.dispatchEvent(go);
    });
    return true;
  };
  window.addEventListener('beforeunload', function (e) {
    if (failedIn && failedIn === window.tvbFlushHistory) { e.preventDefault(); e.returnValue = ''; }
  });

  // The player's message box with a button; app.js's next message replaces both.
  window.tvbOfferRetry = function (msg, why, retry) {
    msg('重新解析失败：' + why);
    var button = document.createElement('button');
    button.type = 'button'; button.className = 'ext-retry'; button.textContent = '重试';
    button.onclick = retry;
    $('#pmsg').appendChild(button);
  };

  // capture, so the card under the button does not open
  document.addEventListener('click', function (e) {
    var del = e.target.closest && e.target.closest('.ext-del');
    if (!del) return;
    e.stopPropagation();
    var card = del.closest('.vod');
    var query = new URLSearchParams({ site: card.getAttribute('data-repo') + '|' + card.getAttribute('data-site'), id: card.getAttribute('data-id') });
    fetch('/api/history?' + query, { method: 'DELETE', credentials: 'same-origin' })
      .then(function (r) { if (!r.ok) throw new Error(); return window.tvbLoadHistory(); })
      .catch(function () { note('删除失败'); });
  }, true);

  // Which ends of a home row are reached, for its arrows: after a scroll, a resize, and when its cards change.
  function markEnds(row) {
    row.parentNode.classList.toggle('ext-scrolled', row.scrollLeft > 4);
    row.parentNode.classList.toggle('ext-at-end', row.scrollLeft >= row.scrollWidth - row.clientWidth - 4);
  }
  function markAllEnds() { [].forEach.call(document.querySelectorAll('.sw>.strip'), markEnds); }
  window.addEventListener('resize', markAllEnds);
  // scroll does not bubble, hence capture
  document.addEventListener('scroll', function (e) {
    if (e.target.classList && e.target.classList.contains('strip')) markEnds(e.target);
  }, true);

  // a mouse wheel only scrolls vertically: turn it sideways over a row that overflows. The page stays put even at the
  // row's ends, as scrolling it would move the row from under the pointer.
  document.addEventListener('wheel', function (e) {
    var row = e.target.closest && e.target.closest('.tabs,#topCats,.hero-q');
    if (!row || e.ctrlKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
    if (row.scrollWidth <= row.clientWidth) return;
    e.preventDefault();
    row.scrollLeft += e.deltaY * (e.deltaMode === 1 ? 32 : 1); // Firefox counts lines
  }, { passive: false });

  var defaultTitle = document.title;
  var headerClock = $('#clock');
  function fmtClockTime(s) {
    s = Math.max(0, Math.floor(s || 0));
    var h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
    return (h ? h + ':' : '') + String(m).padStart(2, '0') + ':' + String(x).padStart(2, '0');
  }
  function syncPlayerTime() {
    var label = $('.ext-player-time');
    if (!label) return;
    var text = wallTime();
    var v = $('#vd');
    if (v && Number.isFinite(v.duration) && v.duration > 0) {
      var left = (v.duration - v.currentTime) / (v.playbackRate || 1);
      text = fmtClockTime(v.currentTime) + ' / ' + fmtClockTime(v.duration) + ' (−' + fmtClockTime(left) + ') · ' + text;
    }
    if (label.textContent !== text) label.textContent = text;
  }
  function wallTime() {
    var now = new Date();
    return String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
  }
  if (headerClock) {
    headerClock.textContent = wallTime(); // app.js first fills it after 10s
    new MutationObserver(syncPlayerTime).observe(headerClock, { childList: true });
  }
  document.addEventListener('loadedmetadata', function (e) {
    if (e.target.id !== 'vd') return;
    syncPlayerTime();
    var rate = $('#bRate');
    if (rate) try { e.target.playbackRate = Number(rate.value); } catch (_) { window.tvbSetRatePicker(e.target.playbackRate); }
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
    skipState().history = history;
    var opening = skipValue('opening');
    showSkips();
    return Math.max(0, source.resumePosition ?? position ?? 0, opening >= 0 && opening != null ? opening : source.autoOpening || 0);
  };

  // Intro and credits marks of the title on this player page, FongMi's fields in seconds: opening is a position, ending
  // a length before the end, -1 follows the source. `set` holds what the viewer changed here and goes with each save.
  var skip = { set: {} };
  function skipState() {
    var video = $('#vd');
    if (skip.video !== video) skip = { video: video, set: {} }; // another page, maybe another title
    return skip;
  }
  function skipValue(key) { var s = skipState(); return s.set[key] ?? s.history?.[key]; }
  var skipNames = { opening: '片头', ending: '片尾' };
  function showSkips() {
    [].forEach.call(document.querySelectorAll('.ext-skip'), function (button) {
      var key = button.getAttribute('data-skip'), value = skipValue(key), set = value > 0;
      var text = set ? Math.floor(value / 60) + ':' + String(Math.floor(value % 60)).padStart(2, '0') : skipNames[key];
      if (button.textContent !== text) button.textContent = text; // the #app observer would see a rewrite
      // a bare time does not say which mark it is, so the title does
      var tip = set ? skipNames[key] + ' ' + text + '，点击取消' : key === 'opening' ? '把当前位置设为片头结束处' : '把当前位置设为片尾开始处';
      button.setAttribute('data-tip', tip);
      button.setAttribute('aria-label', set ? tip : skipNames[key]);
      button.classList.toggle('ext-set', set);
    });
  }
  function toggleSkip(key) {
    var s = skipState(), video = s.video;
    if (skipValue(key) > 0) {
      s.set[key] = -1;
      note('已取消' + skipNames[key], 2000, $('.ext-osd'));
    } else {
      var length = video.duration, mark = key === 'opening' ? video.currentTime : length - video.currentTime;
      // FongMi's limits, so a press in the middle of an episode does not count
      var limit = length < 900 ? 180 : length < 1800 ? 360 : 600;
      if (!(video.currentTime > 0 && isFinite(length) && mark > 0 && mark <= limit))
        return note('只能在' + (key === 'opening' ? '开头' : '结尾') + ' ' + limit / 60 + ' 分钟内设置' + skipNames[key], 3000, $('.ext-osd'));
      s.set[key] = mark;
    }
    s.last = Infinity; // setting 片尾 must not end the episode under the viewer's finger
    showSkips();
    window.tvbFlushHistory?.();
  }
  // Play on to the next episode where the credits start; seeking or resuming into them does not.
  document.addEventListener('timeupdate', function (e) {
    var video = e.target;
    if (video.id !== 'vd') return;
    var s = skipState(), last = s.last, now = s.last = video.currentTime, ending = skipValue('ending');
    var start = video.duration - ending;
    if (ending > 0 && !video.paused && !video.seeking && last < start && now >= start) $('#bNext').click();
  }, true);
  document.addEventListener('seeking', function (e) { if (e.target.id === 'vd') skipState().last = Infinity; }, true);
  function skipButton(key) {
    var button = document.createElement('button');
    button.type = 'button'; button.className = 'ext-skip'; button.setAttribute('data-skip', key);
    button.onclick = function () { toggleSkip(key); };
    return button;
  }
  // One pair in the control bar and one under the player for screens too narrow for that; CSS shows one of them.
  function skipPair() {
    var pair = document.createElement('span');
    pair.className = 'ext-skips'; // wraps as a whole: two bare times must stay in order
    pair.append(skipButton('opening'), skipButton('ending'));
    return pair;
  }
  // The tip of whichever [data-tip] element the mouse or the keyboard is on.
  var tipBox;
  // none over an open list, and a list entry only needs one when its text is cut off
  function tipText(el) {
    if (!el || el.getAttribute('aria-expanded') === 'true') return '';
    var cut = el.closest('.ext-dd-list') && (el.querySelector('span') || el);
    return cut && cut.scrollWidth <= cut.clientWidth ? '' : el.getAttribute('data-tip');
  }
  function showTip(el) {
    var text = tipText(el);
    if (!text) return tipBox?.classList.add('hidden');
    if (!tipBox) { tipBox = document.createElement('div'); tipBox.className = 'ext-tip'; document.body.appendChild(tipBox); }
    tipBox.textContent = text;
    tipBox.classList.remove('hidden');
    var box = el.getBoundingClientRect(), half = tipBox.offsetWidth / 2;
    tipBox.style.left = Math.max(half + 4, Math.min(box.left + box.width / 2, document.documentElement.clientWidth - half - 4)) + 'px';
    var below = box.top < tipBox.offsetHeight + 12; // no room above, as in the header
    tipBox.classList.toggle('ext-below', below);
    tipBox.style.top = (below ? box.bottom + 8 : box.top - 8) + 'px';
  }
  function tipped(node) { return node && node.closest ? node.closest('[data-tip]') : null; }
  // a tap also fires pointer events, and would leave the tip up
  document.addEventListener('pointerover', function (e) { if (e.pointerType === 'mouse') showTip(tipped(e.target)); });
  document.addEventListener('focusin', function (e) { var el = tipped(e.target); if (el && el.matches(':focus-visible')) showTip(el); });
  document.addEventListener('focusout', function () { showTip(null); });
  // a click may change the text, so read it again after the button's own handler
  document.addEventListener('pointerup', function (e) { var el = e.pointerType === 'mouse' && tipped(e.target); if (el) setTimeout(function () { showTip(el.isConnected ? el : null); }); });
  window.addEventListener('scroll', function () { showTip(null); }, true);
  window.addEventListener('hashchange', function () { showTip(null); });
  // The button keeps its text as its name; CSS shows an icon instead.
  function iconButton(button, kind, tip) {
    button.classList.add('ext-icon', kind);
    button.setAttribute('aria-label', tip);
    button.setAttribute('data-tip', tip);
  }
  // The control bar's two fullscreen buttons say what a click does now; CSS changes their icons.
  function nameFullscreen(player) {
    var button = $('.ext-bar .ext-web-fs-btn'), web = player.parentElement.classList.contains('ext-web-fs');
    if (!button) return;
    iconButton(button, 'ext-i-web', web ? '退出网页全屏' : '网页全屏');
    iconButton($('#bFs'), 'ext-i-full', !web && player.classList.contains('ext-fs') ? '退出全屏' : '全屏');
  }
  // Keeps the speeds ascending; adding an option already listed moves it.
  function placeRate(rate, option) {
    rate.add(option, [].find.call(rate.options, function (o) { return Number(o.value) > Number(option.value); }) || null);
  }
  window.tvbSetRatePicker = function (speed) {
    var rate = $('#bRate');
    if (!rate || !Number.isFinite(speed) || speed <= 0) return;
    var value = String(speed);
    if (!rate.querySelector('option[value="' + value + '"]')) {
      placeRate(rate, new Option(value + 'x', value));
      var menu = $('#extRateMenu media-playback-rate-radio-group');
      if (menu) menu.rates = rateList(rate);
    }
    rate.value = value;
    showRate();
  };
  function rateList(rate) { return Array.from(rate.options, function (o) { return o.value; }).join(' '); }
  document.addEventListener('ratechange', function (e) {
    var video = e.target;
    // Loading a new source can reset playbackRate before metadata is available.
    if (video.id === 'vd' && video.readyState) window.tvbSetRatePicker(video.playbackRate);
    syncPlayerTime();
  }, true);
  function showRate() {
    var label = $('.ext-rate'), rate = $('#bRate');
    if (label && rate) label.textContent = rate.value + 'x';
  }
  document.addEventListener('keydown', function (e) {
    // an open menu of the control bar takes this Escape
    if (e.key !== 'Escape' || document.fullscreenElement || document.webkitFullscreenElement || $('.ext-bar-menu[data-open]')) return;
    var exit = $('.ext-web-fs .ext-web-fs-btn');
    if (exit) { e.preventDefault(); exit.click(); }
  });
  // Player hotkeys beside app.js's own (space, arrows, f): n next episode, w web fullscreen, c close to the home page.
  document.addEventListener('keydown', function (e) {
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    var next = $('#bNext'), a = document.activeElement;
    if (!next || (a.id !== 'bRate' && /INPUT|TEXTAREA|SELECT/.test(a.tagName))) return;
    if (e.key === 'n') next.click();
    else if (e.key === 'c') location.hash = '#/home';
    else if (e.key === 'w') $('.ext-web-fs-btn')?.click();
  });
  // `held()` is true while the control bar has to stay, as when paused.
  function playerActivity(player, held) {
    var idle, touching = false;
    function hide() {
      if (held()) return; // the running idle timer hides it later
      clearTimeout(idle);
      player.classList.remove('ext-pointer-active', 'ext-cursor-idle');
    }
    function rest() {
      idle = setTimeout(function () {
        if (held()) return rest();
        player.classList.replace('ext-pointer-active', 'ext-cursor-idle');
      }, 2500);
    }
    function show(e) {
      if (e && e.pointerType) player.classList.remove('ext-cursor-idle');
      player.classList.add('ext-pointer-active');
      clearTimeout(idle);
      if (!touching) rest();
    }
    player.addEventListener('pointerenter', show);
    player.addEventListener('pointermove', show);
    player.addEventListener('pointerdown', show);
    // Touch pointers also "leave" on every finger lift; let the idle timer hide the controls then.
    player.addEventListener('pointerleave', function (e) { if (e.pointerType === 'mouse') hide(); });
    function touch(e) { touching = e.targetTouches.length > 0; show(); }
    player.addEventListener('touchstart', touch, { passive: true });
    player.addEventListener('touchend', touch);
    player.addEventListener('touchcancel', touch);
    player.addEventListener('focusin', function (e) { if (e.target !== player) show(); });
    player.addEventListener('play', show, true);
    player.addEventListener('pause', show, true);
    player.addEventListener('ratechange', show, true);
    function focus() { player.focus({ preventScroll: true }); hide(); show(); }
    function changed() {
      var element = document.fullscreenElement || document.webkitFullscreenElement, native = element === player;
      // Native fullscreen replaces web fullscreen, so every way out returns to the normal page.
      if (element) player.parentElement.classList.remove('ext-web-fs');
      player.classList.toggle('ext-fs', native);
      nameFullscreen(player);
      if (native) focus(); else hide();
    }
    player.addEventListener('fullscreenchange', changed);
    player.addEventListener('webkitfullscreenchange', changed);
    if (held()) show(); // the video has yet to load
    return focus;
  }
  // Scrolls the list only when the current episode or the list's size changes, so it stays where the viewer browses to.
  function showCurrentEpisode() {
    var list = $('#eps'), ep = $('#eps .ep.on'), index = ep ? ep.dataset.i : '';
    if (!list || list.dataset.extAt === index) return;
    // Fullscreen makes the list taller, which pulls back a list scrolled to its end, and leaving it does not undo that.
    if (list.dataset.extAt === undefined) new ResizeObserver(function () { scrollToEpisode(list); }).observe(list);
    list.dataset.extAt = index;
    scrollToEpisode(list);
  }
  function scrollToEpisode(list) {
    var ep = $('.ep.on', list);
    if (!ep) return;
    var box = list.getBoundingClientRect(), at = ep.getBoundingClientRect();
    // scrollIntoView would also move the page away from the video
    if (at.top < box.top || at.bottom > box.bottom) list.scrollTop += (at.top + at.bottom - box.top - box.bottom) / 2;
  }
  function updatePlayerControls() {
    var name = $('#nowp'), ep = $('#eps .ep.on');
    var title = name ? name.textContent.trim() : '';
    var episode = ep ? ep.textContent.trim() : '';
    if (/^\d+$/.test(episode)) episode = '第' + episode.padStart(2, '0') + '集';
    if (episode === title) episode = '';
    var titleBar = $('#pl .ov');
    if (titleBar) titleBar.dataset.extEpisode = episode;
    if (title && episode) title += ' ' + episode;
    if (document.title !== (title || defaultTitle)) document.title = title || defaultTitle;

    var player = $('#pl'), rate = $('#bRate');
    if (rate && !rate.querySelector('option[value="1.75"]')) ['1.75', '2.25', '2.5', '2.75'].forEach(function (v) { placeRate(rate, new Option(v + 'x', v)); });
    // The rest sets a new player up once; .ext-keys is the last thing it adds to the page.
    if (!player || $('.ext-keys', player.parentElement)) return;
    placeRate(rate, rate.querySelector('option[value="0.75"]')); // app.js lists it last
    var time = document.createElement('span');
    time.className = 'ext-player-time'; time.setAttribute('aria-hidden', 'true');
    player.appendChild(time);
    syncPlayerTime();
    player.tabIndex = -1;
    var fullscreen = $('#bFs'), row = fullscreen.parentElement;
    var button = document.createElement('button');
    button.type = 'button'; button.className = 'ext-web-fs-btn'; button.textContent = '网页全屏';
    button.onclick = function () {
      if (document.fullscreenElement || document.webkitFullscreenElement) {
        // only after the player has handled leaving fullscreen, or it would undo the web fullscreen look
        document.addEventListener(document.exitFullscreen ? 'fullscreenchange' : 'webkitfullscreenchange', function () { button.click(); }, { once: true });
        return (document.exitFullscreen || document.webkitExitFullscreen).call(document);
      }
      var active = player.parentElement.classList.toggle('ext-web-fs');
      player.classList.toggle('ext-fs', active);
      nameFullscreen(player);
      focusPlayer();
    };
    row.append(skipPair());
    var previous = $('#bPrev'), next = $('#bNext');
    var bar = window.tvbControlBar?.(player, $('#vd'), { previous: previous, next: next, skips: skipPair(), web: button, fullscreen: fullscreen,
      rates: rateList(rate), pickRate: window.tvbSetRatePicker });
    if (bar) {
      iconButton(previous, 'ext-i-previous', '上一集');
      iconButton(next, 'ext-i-next', '下一集');
      nameFullscreen(player);
      row.classList.add('ext-below-bar');
      // Right-aligned, near the bar's own buttons, the most used one last; moved so that Tab follows.
      row.append($('#bFav'), $('#bSwitch'));
      showRate();
    }
    var keys = document.createElement('span');
    keys.className = 'ext-keys';
    keys.innerHTML = '<span tabindex="0" role="note" aria-label="快捷键">?</span><dl>' +
      [['空格', '暂停'], ['← →', '快退/快进'], ['f', '全屏'], bar && ['w', '网页全屏'], ['n', '下一集'], ['c', '关闭播放']].filter(Boolean)
        .map(function (k) { return '<dt>' + k[0] + '</dt><dd>' + k[1] + '</dd>'; }).join('') + '</dl>';
    row.append(keys);
    var focusPlayer = playerActivity(player, bar ? bar.held : function () { return false; });
    showSkips();
  }
  new MutationObserver(function () { pollHistory(true); }).observe($('#app'), { childList: true });
  function wrapSitePicker() {
    var select = $('#siteSel');
    if (!select || select.classList.contains('ext-native')) return;
    select.classList.add('ext-native');
    select.after(picker(select, '站点'));
  }
  // Scrolls the hero thumbnails to the slide on show, only when it changes so a manual scroll is left alone.
  var followed = null;
  function followHero() {
    var row = $('.hero-q'), on = row && $('.hq.on', row);
    if (!on || on === followed) return;
    followed = on;
    row.scrollBy({ left: on.getBoundingClientRect().left - row.getBoundingClientRect().left - (row.clientWidth - on.offsetWidth) / 2, behavior: 'smooth' });
  }
  // A finger swipes the hero to the next or previous slide, by way of app.js's dots, which restart its timer.
  var swipeFrom = null;
  document.addEventListener('touchstart', function (e) {
    var at = e.target.closest ? e.target : null;
    // the thumbnail row scrolls sideways itself
    swipeFrom = at && e.touches.length === 1 && at.closest('#hero') && !at.closest('.hero-q') ? e.touches[0] : null;
  }, { passive: true });
  document.addEventListener('touchend', function (e) {
    var from = swipeFrom, to = e.changedTouches && e.changedTouches[0];
    swipeFrom = null;
    if (!from || !to) return;
    var dx = to.clientX - from.clientX;
    if (Math.abs(dx) < 40 || Math.abs(dx) < 1.5 * Math.abs(to.clientY - from.clientY)) return;
    var dots = [].slice.call(document.querySelectorAll('#heroDots i'));
    var on = dots.findIndex(function (dot) { return dot.classList.contains('on'); });
    if (on >= 0) dots[(on + (dx < 0 ? 1 : dots.length - 1)) % dots.length].click();
  });
  new MutationObserver(function () { wrapSitePicker(); markSources(); updatePlayerControls(); showCurrentEpisode(); followHero(); markAllEnds(); }).observe($('#app'), { childList: true, subtree: true }); // app.js rebuilds #app on every navigation
  updatePlayerControls();

  // Esc closes the ☰ menu, as it does our dropdowns.
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') $('#menu').classList.add('hidden'); });

  // Admin items in the ☰ menu.
  function addButton() { // rechecked when the login dialog closes: app.js logs in without a reload
    if ($('.ext-admin')) return;
    fetch('/api/me', { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (j) {
      var pw = $('#pwBtn');
      if (!j.user || !j.user.is_admin || !pw || $('.ext-admin')) return;
      // /admin is the default ADMIN_PATH
      [['ext-refresh', '刷新配置', refreshConfig], ['ext-admin', '管理后台', function () { location.href = '/admin'; }]].forEach(function (d) {
        var item = document.createElement('a');
        item.href = 'javascript:void 0'; item.className = d[0]; item.textContent = d[1];
        pw.parentNode.insertBefore(item, pw);
        item.onclick = function () { $('#menu').classList.add('hidden'); d[2](); };
      });
      if (j.auth === false) [pw, $('#logoutBtn'), $('#menuUser')].forEach(function (item) { item.classList.add('hidden'); });
    }).catch(function () { });
  }

  function note(msg, ms, box) { // same look as app.js toast()
    var d = document.createElement('div'); d.textContent = msg; (box || $('#toast')).appendChild(d);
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

  // Reloads the home or history list (the only pages with these ids) when another device changes it.
  var historyText;
  function pollHistory(opened) {
    var load = window.tvbLoadHistory;
    if (!load || !$('#contStrip,#clr') || (document.hidden && opened !== true)) return;
    fetch('/api/history', { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.text() : historyText; })
      .then(function (text) {
        if (text === historyText || window.tvbLoadHistory !== load || !$('#contStrip,#clr')) return;
        historyText = text;
        if (opened === true) return; // app.js is loading the same list for the new page
        var focused = document.activeElement;
        return Promise.resolve(load()).then(function () {
          // a card that moves to the front loses the focus
          if (document.activeElement === document.body) focused.focus({ preventScroll: true });
        });
      }).catch(function () {}); // the next poll retries
  }
  // Draws a history list by changing only the cards that differ: a full redraw replays their entrance and flickers.
  window.tvbPatchList = function (list, html) {
    var fresh = document.createElement('template'), old = new Map();
    function key(el) { return JSON.stringify(['repo', 'site', 'id', 'name', 'pic'].map(function (k) { return el.dataset[k]; })); }
    fresh.innerHTML = html;
    [].forEach.call(list.children, function (el) { old.set(key(el), el); });
    var cards = Array.from(fresh.content.children, function (el) {
      var card = el.dataset.id && old.get(key(el));
      if (!card) return el;
      var parts = '.rm,.prog,.muted,.progress', now = card.querySelectorAll(parts);
      [].forEach.call(el.querySelectorAll(parts), function (part, i) { if (now[i].innerHTML !== part.innerHTML) now[i].innerHTML = part.innerHTML; });
      return card;
    });
    Array.from(list.children).forEach(function (el) { if (!cards.includes(el)) el.remove(); });
    cards.forEach(function (el, i) { if (list.children[i] !== el) list.insertBefore(el, list.children[i] || null); });
  };
  setInterval(pollHistory, 10000);
  document.addEventListener('visibilitychange', pollHistory);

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
})();
