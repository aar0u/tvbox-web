'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const { EventEmitter } = require('node:events');
const dns = require('node:dns');
const https = require('node:https');
const { Readable } = require('node:stream');
const { register } = require('../server/ext/player-diagnostics');
const { filterResponse } = require('../server/ext/hls-filter');
const { UA_PC } = require('../server/util');
const extension = readFileSync(require.resolve('../public/ext.js'), 'utf8');

function tsSample(seconds) {
  const bytes = new Uint8Array(4 + 3 * 188);
  bytes.set([0x47, 0, 0, 0x20, 7, 0x10], 4);
  for (const offset of [192, 380]) bytes.set([0x47, 0x1f, 0xff, 0x10], offset);
  const ticks = BigInt(Math.round(seconds * 90000)) << 7n;
  for (let i = 0; i < 5; i++) bytes[10 + i] = Number((ticks >> BigInt(32 - i * 8)) & 255n);
  return bytes;
}

test('HLS receives confirmed ads removed before playback and unsupported lists unchanged', async t => {
  const source = extension.slice(extension.indexOf('  function readPcr('), extension.indexOf('  var detailPosters'));
  let requested, loaderConfig, startupTimeout;
  const window = { Hls: { DefaultConfig: { loader: class {
    load(ctx, config, callbacks) { requested = ctx.url; loaderConfig = config; callbacks.onSuccess({ data: ctx.text }, {}, ctx, ctx.network); }
  } } } };
  const clocks = [100, 104, 0, 4, 8, 108, 112];
  let action, restored = false, inFlight = 0, peak = 0;
  const player = { appendChild: notice => { action = notice.button; } };
  const location = new URL('https://tvbox.invalid/');
  runInNewContext('(function () {\n' + source + '\n})();', { window, URL, location, AbortController, AbortSignal, setTimeout() {}, clearTimeout() {},
    bindSyncRepo() {}, $() { return null; },
    document: { createElement: () => ({ appendChild(button) { this.button = button; }, remove() {} }) },
    fetch: async url => {
      if (url === '/api/player-diagnostics') return;
      peak = Math.max(peak, ++inFlight);
      await Promise.resolve();
      inFlight--;
      return new Response(tsSample(clocks[Number(url.pathname.split('/').pop())]), { status: 200 });
    } });
  const LocalLoader = window.tvbHlsPlaylistLoader(player, () => { restored = true; }, true);
  const ServerLoader = window.tvbHlsPlaylistLoader(player, () => { restored = true; }, false, ms => { startupTimeout = ms; });
  const load = (text, type = 'manifest', url = 'https://example.invalid/list', network, Loader = LocalLoader) => new Promise(resolve => new Loader().load({ text, type, url, network }, {}, {
    onSuccess: response => resolve(response.data)
  }));
  const disc = '#EXT-X-DISCONTINUITY\n';
  const playlist = tags => ['#EXTM3U\n#EXT-X-TARGETDURATION:4', ...clocks.map((_, i) => (tags[i] || '') + `#EXTINF:4,\n${i}`), '#EXT-X-ENDLIST\n'].join('\n');
  const clean = playlist({ 5: disc }).replace(/#EXTINF:4,\n[234]\n/g, '');
  const cue = playlist({ 2: '#EXT-X-CUE-OUT:12\n', 5: '#EXT-X-CUE-IN\n' });
  assert.equal(await load(cue), clean);
  action.onclick();
  assert.equal(restored, true);
  const unmarked = playlist({ 2: disc, 3: disc, 5: disc });
  assert.equal(await load(unmarked), clean);
  assert.ok(peak > 2, 'probe more than one boundary per network round trip');
  const headers = {};
  let probes = 0;
  const origins = new Set();
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    probes++;
    origins.add(url.origin);
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.get('range'), 'bytes=0-1023');
    assert.equal(options.headers.get('referer'), 'https://example.invalid/');
    assert.equal(options.headers.get('user-agent'), UA_PC);
    return new Response(tsSample(clocks[Number(url.pathname.slice(1))]));
  });
  const base = 'https://example.invalid/list';
  const proxied = await filterResponse(unmarked, base, new EventEmitter(), headers, { Referer: 'https://example.invalid/' });
  assert.equal(proxied, clean);
  assert.ok(probes > 0);
  assert.equal(JSON.parse(headers['X-TVB-HLS-Filter']).ranges, 1);
  assert.equal(await filterResponse(cue, base, new EventEmitter(), {}), clean, 'jar CUE needs no server-side probes');
  assert.equal(await filterResponse(unmarked, base, new EventEmitter(), {}), unmarked, 'jar PCR stays in the browser');
  const mixed = unmarked.replace('\n2\n', '\nhttps://elsewhere.invalid/2\n');
  assert.equal(await filterResponse(mixed, base, new EventEmitter(), {}, { Referer: 'https://example.invalid/' }), mixed);
  assert.deepEqual([...origins], ['https://example.invalid'], 'upstream headers never reach another origin');
  action = null;
  assert.equal(await load(proxied, 'manifest', '/px/m/token/index.m3u8', {
    getResponseHeader(name) { return headers[name]; }
  }, ServerLoader), clean);
  assert.equal(new URL(requested).search, '?__tvb_filter=1');
  assert.equal(loaderConfig.loadPolicy.maxLoadTimeMs, 60000);
  assert.equal(startupTimeout, 65000);
  assert.ok(action, 'a server-filtered response still offers undo');
  action = null;
  const streamed = clean.replace('#EXTM3U\n', '#EXTM3U\n# TVB: filtering\n') +
    '\n# TVB-Filter: {"outcome":"filtered","method":"ocr","ranges":1}\n';
  assert.equal(await load(streamed, 'manifest', '/px/m/token/index.m3u8', undefined, ServerLoader), streamed);
  assert.ok(action, 'the streamed filter report also offers undo without a response header');
  action = null;
  const serverFailure = { getResponseHeader() { return JSON.stringify({ outcome: 'probe-failed' }); } };
  assert.equal(await load(unmarked, 'manifest', '/px/m/token/index.m3u8', serverFailure, ServerLoader),
    unmarked, 'ordinary HLS keeps the server response when probing fails');
  assert.equal(await load(unmarked, 'manifest', 'https://example.invalid/legacy.m3u8', undefined, ServerLoader),
    unmarked, 'ordinary HLS does not probe an unexpected direct URL');
  assert.equal(action, null);
  assert.equal(await load(unmarked, 'manifest', '/jp/proxy'), clean, 'JAR HLS still has browser probing');
  assert.ok(action);
  clocks[5] = 200;
  assert.equal(await load(unmarked), unmarked, 'a clock reset alone is not an ad');
  const repeat = [10, 11, 12, 13, 20, 21, 22, 23, 11, 12, 24, 25, 11, 12];
  const repeated = ['#EXTM3U', ...repeat.map((uri, i) =>
    ([1, 3, 8, 10, 12].includes(i) ? disc : '') + (uri === 11 ? '#EXT-X-KEY:METHOD=NONE\n' : '') + `#EXTINF:4,\n${uri}`), '#EXT-X-ENDLIST\n'].join('\n');
  const filter = require('../public/ext');
  const pcr = { 10: 100, 11: 0, 12: 4, 13: 200, 20: 204, 23: 216, 24: 220, 25: 224 };
  const result = await filter(repeated, base, new AbortController().signal, async url =>
    new Response(tsSample(pcr[Number(url.pathname.slice(1))])));
  assert.equal(result.count, 3, 'extend a PCR-confirmed cut to identical discontinuity-bounded blocks, also at the end');
  assert.doesNotMatch(result.text, /^1[12]$/m);
  const withoutProof = await filter(repeated, base, new AbortController().signal, async () => new Response(null, { status: 403 }));
  assert.equal(withoutProof.text, undefined, 'repetition alone is not evidence');
  const encrypted = cue.replace('#EXT-X-TARGETDURATION:4', '#EXT-X-TARGETDURATION:4\n#EXT-X-KEY:METHOD=AES-128,URI="key"');
  assert.equal(await load(encrypted), encrypted);
  await load('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nlow\n#EXT-X-STREAM-INF:BANDWIDTH=2000\nhigh\n');
  assert.equal(await load(cue, 'level'), cue);
});

test('bounded server probes find a late ad behind changing public CDN hosts', async t => {
  const base = 'https://example.invalid/list';
  const cdns = ['edge1.example.invalid', 'edge2.example.invalid'];
  const ad = [6.88, 3.44, 2.76, 5.76, 0.92];
  const begin = 325, end = begin + ad.length;
  let program = 0, commercial = 0;
  const clocks = [];
  const media = Array.from({ length: 524 }, (_, i) => {
    const duration = ad[i - begin] || 4;
    const inside = i >= begin && i < end;
    clocks[i] = inside ? commercial : program;
    if (inside) commercial += duration;
    else program += duration;
    const boundary = i === begin + 3 || (!inside && i % 5 === 0) || i === begin;
    return (boundary ? '#EXT-X-DISCONTINUITY\n' : '') + `#EXTINF:${duration},\n${i}`;
  });
  const manifest = parts => ['#EXTM3U', ...parts, '#EXT-X-ENDLIST', ''].join('\n');
  const list = manifest(media);
  let override, ip = '8.8.8.8', status = 206;
  let requests = 0, cdnRequests = 0, connected = 0;
  const seen = new Set(), deadlines = [];
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', ms => {
    deadlines.push(ms);
    return timeout(ms);
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests++;
    assert.equal(url.origin, new URL(base).origin);
    assert.equal(options.headers.get('authorization'), 'source-only');
    assert.equal(options.redirect, 'manual');
    const target = override || 'https://' + cdns[Number(url.pathname.slice(1)) % cdns.length];
    return new Response(null, { status: 302, headers: { Location: target + url.pathname } });
  });
  t.mock.method(dns, 'lookup', (host, options, callback) => {
    assert.ok(cdns.some(cdn => host === cdn + '.'));
    assert.equal(options.family, 4);
    callback(null, ip, 4);
  });
  t.mock.method(https, 'get', (url, options, callback) => {
    requests++;
    cdnRequests++;
    assert.ok(cdns.includes(url.hostname));
    seen.add(url.hostname);
    assert.equal(options.rejectUnauthorized, true);
    assert.deepEqual(options.headers, { 'User-Agent': UA_PC, Range: 'bytes=0-1023' });
    assert.ok(options.signal);
    const req = new EventEmitter();
    queueMicrotask(() => options.lookup(url.hostname, {}, (error, address, family) => {
      if (error) return req.emit('error', error);
      connected++;
      assert.equal(address, ip);
      assert.equal(family, 4);
      const res = Readable.from([tsSample(clocks[Number(url.pathname.slice(1))])], { objectMode: false });
      res.statusCode = status;
      res.headers = { location: 'https://third.example.invalid/' };
      callback(res);
    }));
    return req;
  });
  const check = async () => {
    requests = cdnRequests = connected = 0;
    const headers = {};
    const output = await filterResponse(list, base, new EventEmitter(), headers, { Authorization: 'source-only', Cookie: 'source-only' });
    assert.ok(requests <= 64, 'the request cap includes redirect hops');
    return { output, report: JSON.parse(headers['X-TVB-HLS-Filter']) };
  };
  const { output, report } = await check();
  assert.equal(deadlines[0], 4000, 'server-side PCR has a four-second deadline');
  assert.ok(deadlines.slice(1).every(ms => ms === 1500), 'individual probe deadlines stay unchanged');
  assert.equal(output, manifest([...media.slice(0, begin), ...media.slice(end)]));
  assert.equal(report.removed, 5);
  assert.ok(connected > 0);
  assert.deepEqual(seen, new Set(cdns));
  ip = '192.168.1.20';
  assert.equal((await check()).output, list);
  assert.ok(cdnRequests > 0);
  assert.equal(connected, 0);
  ip = '8.8.8.8';
  status = 302;
  assert.equal((await check()).output, list, 'a second redirect is not followed');
  assert.ok(connected > 0);
  for (override of ['https://' + cdns[0] + ':8443', 'http://' + cdns[0], 'https://user@' + cdns[0], 'https://[::1]', 'https://8.8.8.8']) {
    assert.equal((await check()).output, list);
    assert.equal(cdnRequests, 0);
  }
});

test('a slow early PCR probe does not block checking a later ad', async () => {
  const media = Array.from({ length: 15 }, (_, i) =>
    (i >= 2 && i <= 12 && i % 2 === 0 ? '#EXT-X-DISCONTINUITY\n' : '') + `#EXTINF:4,\n${i}`);
  const manifest = parts => ['#EXTM3U', ...parts, '#EXT-X-ENDLIST', ''].join('\n');
  let release, passedSlow = false;
  const result = await require('../public/ext')(manifest(media), 'https://example.invalid/list', new AbortController().signal,
    async (url, { signal }) => {
      const i = Number(url.pathname.slice(1));
      if (i === 1) return new Promise(resolve => {
        release = () => resolve(new Response(tsSample(104)));
        signal.addEventListener('abort', () => {
          release = null;
          resolve(new Response(null, { status: 503 }));
        }, { once: true });
      });
      if (i === 13 && release) {
        passedSlow = true;
        release();
      }
      const clock = i < 10 ? 100 + i * 4 : i < 12 ? (i - 10) * 4 : 100 + (i - 2) * 4;
      return new Response(tsSample(clock));
    });
  assert.equal(passedSlow, true);
  assert.equal(result.text, manifest([...media.slice(0, 10), ...media.slice(12)]));
});

function playerPage() {
  const nodes = { '#app': {} }, listeners = {}, reports = [], posterWrites = [];
  const document = {
    title: 'TVBox Web', querySelector: s => nodes[s], querySelectorAll: () => [],
    addEventListener: (event, fn) => {
      const first = listeners[event];
      listeners[event] = first ? e => { first(e); fn(e); } : fn;
    },
    createElement: () => ({}), head: { appendChild() {} }
  };
  let render;
  const window = { addEventListener() {} };
  runInNewContext(extension, {
    window, document, setInterval() {}, MutationObserver: class { constructor(fn) { render = fn; } observe() {} },
    Option: class { constructor(text, value) { Object.assign(this, { text, value }); } },
    fetch(url, init) {
      if (url === '/api/player-diagnostics') reports.push(JSON.parse(init.body));
      if (url === '/api/history/poster') posterWrites.push(JSON.parse(init.body));
      return Promise.resolve({ ok: true, json: () => ({}) });
    }
  });
  return { window, document, nodes, render, listeners, reports, posterWrites };
}

test('show HLS throughput in the player badge when a fragment finishes', () => {
  const { nodes, listeners } = playerPage();
  nodes['#qbNet'] = { textContent: '直连 · 解析 119ms', title: '' };
  listeners['tvb:bandwidth']({ target: { id: 'vd' }, detail: { bitsPerSecond: 3_200_000 } });
  assert.equal(nodes['#qbNet'].textContent, '直连 · 400 KB/s');
  assert.equal(nodes['#qbNet'].title, '当前下载速度（hls.js 估算）');
});

test('image retries stay pending until the final failure', () => {
  const app = readFileSync(require.resolve('../public/app.js'), 'utf8');
  const handler = app.slice(app.indexOf('  window.__tvbImgErr ='), app.indexOf('  function img('));
  const window = {}, classes = new Set(['ld']), attributes = {}, delayed = [], events = [];
  const image = { src: '/poster.jpg', style: {}, classList: { add: c => classes.add(c), remove: c => classes.delete(c) },
    getAttribute: key => key === 'src' ? image.src : attributes[key], setAttribute: (key, value) => { attributes[key] = value; },
    dispatchEvent: event => events.push(event.type) };
  runInNewContext(handler, { window, IMG_V: '3', setTimeout: fn => delayed.push(fn), Event: class { constructor(type) { this.type = type; } } });
  window.__tvbImgErr(image);
  assert.match(image.src, /^\/img\?/);
  assert.equal(classes.has('ld'), false);
  window.__tvbImgErr(image);
  assert.equal(classes.size, 0);
  assert.deepEqual(events, []);
  assert.equal(delayed.length, 1);
  delayed[0]();
  window.__tvbImgErr(image);
  assert.deepEqual([...classes], ['ext-img-failed']);
  assert.deepEqual(events, ['tvb:poster-missing']);
});

test('detail and history use the same poster after trying saved, primary and matching sources', async () => {
  const { window, nodes, listeners, posterWrites } = playerPage();
  nodes['#dbg'] = { style: {} };
  let image, placeholder;
  const poster = {
    classList: { toggle(_class, value) { placeholder = value; } },
    querySelector: () => image,
    set innerHTML(url) {
      if (image) image.isConnected = false;
      image = { src: url, isConnected: true, closest: () => info, addEventListener(_event, fn) { this.load = fn; } };
    },
    set textContent(value) { if (image) image.isConnected = false; image = undefined; assert.equal(value, '暂无封面'); },
  };
  const elements = { h1: { textContent: 'Title' }, '.iposter': poster };
  const info = { querySelector: s => elements[s] };
  const sources = [{ s: 60, v: { vod_name: 'Title', vod_pic: '/low-score' } }];
  const vod = { vod_name: 'Title', vod_year: '2025', vod_pic: '/bad' };
  const initial = { name: 'Title', year: '2025', pic: '/bad' };
  const history = { site: '1|a', vod_id: '1', vod_name: 'Title', vod_year: '2025', vod_pic: '/saved' };
  let media = { site: '1|b', id: '2' };
  const update = () => window.tvbDetailPoster(info, vod, sources, url => url, history, media, s => String(s || '').toLowerCase(), initial);
  const fail = () => listeners['tvb:poster-missing']({ target: image });
  update();
  assert.equal(image.src, '/saved');
  const stale = image;
  fail();
  assert.equal(image.src, '/bad');
  fail();
  assert.equal(placeholder, true);
  assert.equal(history.vod_pic, '/saved', 'leave the history row intact when all images fail');
  sources.push(
    { s: 100, v: { vod_name: 'Unrelated title', vod_pic: '/wrong-title' } },
    { s: 100, v: { vod_name: 'Title', vod_year: '2010', vod_pic: '/wrong-year' } },
    { s: 100, v: { vod_name: 'Title', vod_year: '2025', vod_pic: '/outdated-summary' },
      d: { vod: { vod_name: 'Title', vod_year: '2010', vod_pic: '/wrong-detail' } } },
    { s: 100, v: { vod_name: 'Title', vod_year: '2025', vod_pic: '/good' } },
  );
  update();
  assert.equal(image.src, '/good');
  assert.equal(placeholder, false);
  stale.load();
  assert.deepEqual(posterWrites, []);

  const app = readFileSync(require.resolve('../public/app.js'), 'utf8');
  const saveHistory = app.slice(app.indexOf('    function saveHistory('), app.indexOf('    var onHide ='));
  const saved = [];
  const P = { repo: '1', site: 'b', id: '2', history, vod, lines: [{}], li: 0 };
  P.media = { site: '1|b', id: '2', vod: P.vod, flag: 'main', index: 0, name: '01' };
  const save = runInNewContext(saveHistory + '\nsaveHistory', {
    window: { ...window, tvbSendHistory: body => { const h = JSON.parse(body); assert.deepEqual([h.ep_name, h.position, h.playback_rate], ['01', 10, 1.5]); saved.push(h.vod_pic); } },
    $: s => s === '#bRate' ? { value: '1.5' } : info, q: {}, video: { currentTime: 10, playbackRate: 1 }, toast() {},
    P, normTitle: s => s.toLowerCase()
  });
  Object.assign(P, { ei: 1, lines: [{ flag: 'main', eps: [{ name: '01' }, { name: '02' }] }] });
  save(true);
  assert.deepEqual(saved, ['']);
  image.load();
  assert.equal(nodes['#dbg'].style.backgroundImage, 'url("/good")');
  assert.deepEqual(posterWrites, [{ site: '1|a', vod_id: '1', vod_name: 'Title', vod_pic: '/good' }]);
  await Promise.resolve();
  assert.equal(history.vod_pic, '/good');
  save(true);
  elements.h1 = { textContent: 'Other title' };
  Object.assign(vod, { vod_name: 'Other title', vod_pic: '' });
  update();
  assert.equal(image, undefined, 'do not try another title’s history, source, or route poster');
  assert.equal(placeholder, true);
  save(true);
  assert.deepEqual(saved, ['', '/good', ''], 'write only the cover that actually loaded');
  assert.equal(posterWrites.length, 1);

  Object.assign(initial, { name: 'Other title', pic: '/right-route' });
  update();
  assert.equal(image.src, '/right-route', 'still accept a route poster that belongs to the current title');

  elements.h1 = { textContent: 'Title' };
  Object.assign(vod, { vod_name: 'Title', vod_year: '2026', vod_pic: '/remake' });
  delete history.vod_year;
  update();
  assert.equal(image.src, '/remake', 'an undated history row for a different item cannot supply a poster');
  image.load();
  assert.equal(posterWrites.length, 1, 'do not write the remake poster back to the old history row');

  elements.h1 = { textContent: 'Title' };
  vod.vod_year = '2010';
  media = { site: '1|a', id: 1 };
  update();
  assert.equal(image.src, '/good', 'the exact history item can reuse its poster without a year');
});

test('a favorite saves the cover that loaded rather than the failed source URL', async () => {
  const app = readFileSync(require.resolve('../public/app.js'), 'utf8');
  const source = app.slice(app.indexOf('    // ---- favorites ----'), app.indexOf('    // ---- history ----'));
  const button = { dataset: {} }, covers = [];
  runInNewContext(source, {
    $: () => button, P: { repo: '1', site: 'a', id: '2', vod: { vod_name: 'Title', vod_pic: '/failed' } },
    window: { tvbHistoryPoster: () => '/loaded' },
    api(_path, options) { if (options) covers.push(options.body.vod_pic); return Promise.resolve({ list: [] }); },
  });
  button.onclick();
  await Promise.resolve();
  assert.deepEqual(covers, ['/loaded']);
});

test('a line without a match opens for manual selection, then stops the old episode and records the new one', () => {
  const app = readFileSync(require.resolve('../public/app.js'), 'utf8');
  const P = { repo: '1', site: 's', id: '9', vod: { vod_name: 'Title' }, li: 0, ei: 0, tried: {}, lines: [{ flag: 'A', eps: [{ name: '03' }] },
    { flag: 'B', eps: [{ name: '正片' }, { name: '花絮' }] }] };
  const { window, nodes } = playerPage(), events = [], listeners = {};
  runInNewContext(app.slice(app.indexOf('    var pickLine;'), app.indexOf('    // ---- favorites ----')) +
    app.slice(app.indexOf("    video.addEventListener('timeupdate',"), app.indexOf('    // a direct-play failure')), {
    P, $: s => nodes[s] ??= {}, esc: s => s, lineChip: () => '', renderSrcs() {}, reversed: false,
    resumeEpisode: (line, name) => window.tvbResumeEpisode(line.eps, name),
    video: { currentTime: 120, addEventListener: (type, cb) => { listeners[type] = cb; } },
    saveHistory(_force, chosen) { const m = chosen || P.media; if (m) events.push(['save', m.name]); },
    destroyEngine() { events.push(['stop']); P.media = null; },
    playCurrent: pos => events.push(['play', P.li, P.ei, pos])
  });
  const click = { target: { closest: () => ({ getAttribute: () => '1' }) } };
  nodes['#lines'].onclick(click);
  assert.match(nodes['#eps'].innerHTML, /正片.*花絮/);
  assert.doesNotMatch(nodes['#eps'].innerHTML, /class="ep on"/);
  assert.deepEqual(events, []);
  P.media = { name: '03' };
  nodes['#eps'].onclick({ target: { closest: () => ({ getAttribute: () => '0' }) } });
  listeners.ended();
  assert.deepEqual(events, [['stop'], ['save', '正片'], ['play', 1, 0, 0]]);
});

test('switching lines before the media loads keeps the resume position', () => {
  const app = readFileSync(require.resolve('../public/app.js'), 'utf8');
  const slice = (from, to) => app.slice(app.indexOf(from), app.indexOf(to));
  const eps = [{ name: '03' }, { name: '04' }];
  const P = { site: 's', id: '9', li: 0, ei: 0, tried: {}, playToken: 0, resumeAt: 0, lines: [{ flag: 'A', eps }, { flag: 'B', eps }] };
  const { window, nodes } = playerPage(), video = { readyState: 0, currentTime: 0 };
  const playCurrent = runInNewContext(slice('    var pickLine;', '    // ---- favorites ----') +
    slice('    function playPos(', '    // ---- automatic failover') + '\nplayCurrent', {
    P, video, $: s => nodes[s] ??= {}, esc: s => s, lineChip: () => '', renderSrcs() {}, reversed: false,
    resumeEpisode: (line, name) => window.tvbResumeEpisode(line.eps, name),
    destroyEngine() {}, saveHistory() {}, msg() {}, siteName: s => s, playQs: () => '', api: () => new Promise(() => {})
  });
  const pickLine = i => nodes['#lines'].onclick({ target: { closest: () => ({ getAttribute: () => String(i) }) } });
  playCurrent(1560);
  pickLine(1);
  pickLine(0);
  assert.equal(P.resumeAt, 1560, 'pending position survives repeated switches');
  Object.assign(video, { readyState: 4, currentTime: 1600 });
  pickLine(1);
  assert.equal(P.resumeAt, 1600, 'loaded media uses its real position');
  Object.assign(video, { readyState: 0, currentTime: 0 });
  nodes['#bNext'].onclick();
  pickLine(0);
  assert.equal(P.resumeAt, 0, 'a new episode starts from the beginning');
});

test('history resumes the saved source and speed before searching, and keeps progress if detail fails', async () => {
  const app = readFileSync(require.resolve('../public/app.js'), 'utf8');
  const slice = (from, to) => app.slice(app.indexOf(from), app.indexOf(to));
  let route;
  runInNewContext(slice('  function histGo(', '  function viewHistory(') +
    '\nhistGo({ getAttribute: key => data[key] })', {
    data: { 'data-repo': '2', 'data-site': 'saved', 'data-id': '7', 'data-name': 'Title' }, go: (_path, q) => { route = q; }
  });
  const item = { site: '2|saved', vod_id: '7', flag: 'saved line', ep_name: '02', ep_index: 1, position: 120, playback_rate: 1.5 };
  const lines = [{ flag: 'first', eps: [{}] }, { flag: item.flag, eps: [{ name: '01' }, { name: '第02集 [1080p]' }] }];
  for (const available of ['match', 'finished', 'single', 'missing']) {
    const P = { ...route, li: 0, ei: 0 }, calls = [];
    const { window, nodes, listeners } = playerPage();
    nodes['#bRate'] = { value: '1', querySelector: () => ({}) };
    const video = { id: 'vd', playbackRate: 1 };
    const histItem = available === 'finished' ? { ...item, duration: 125 } : item;
    await runInNewContext(slice('  function epMatch(', '  function viewDetail(') + slice('    // ---- boot ----', '    // douban pick:'), {
      P, q: route, window, $: () => ({ remove() {} }), esc: s => s, qs: data => new URLSearchParams(data).toString(),
      loadDetail: async (site, id) => {
        assert.deepEqual([site, id], ['saved', '7']);
        if (available === 'missing') throw new Error('unavailable');
        return { vod: {}, lines: available === 'single' ? [{ flag: item.flag, eps: [{ name: '01' }] }] : lines };
      },
      api: async () => ({ item: histItem }), autoFind: () => assert.fail('history must not race other sites first'),
      msg() {}, toast() {}, fmtTime() {}, renderInfo() {}, renderLines() {}, favState() {},
      playCurrent: pos => calls.push(['play', P.li, P.ei, pos]),
      crossSiteSwitch: (pos, _why, h) => calls.push(['fallback', h.ep_name, pos])
    });
    listeners.loadedmetadata({ target: video });
    assert.equal(video.playbackRate, 1.5);
    assert.deepEqual(calls, available === 'missing' ? [['fallback', '02', 120]] :
      available === 'match' ? [['play', 1, 1, 120]] :
      available === 'finished' ? [['play', 1, 1, 0]] : [['play', 0, 0, 120]]);
  }
});

test('a late source probe cannot render into the next detail page', () => {
  const app = readFileSync(require.resolve('../public/app.js'), 'utf8');
  const renderSrcs = app.slice(app.indexOf('    function renderSrcs('), app.indexOf("    $('#srcs').onclick"));
  runInNewContext(renderSrcs + '\nrenderSrcs()', {
    P: { destroyed: true }, $: () => assert.fail('stale probe queried the new page')
  });
});

test('a manual source result cannot render after leaving the detail page', async () => {
  const app = readFileSync(require.resolve('../public/app.js'), 'utf8');
  const handler = app.slice(app.indexOf("    $('#srcs').onclick"), app.indexOf('    // live download speed'));
  const source = { site: 'b', v: { vod_id: '2' } }, P = { site: 'a', srcs: [source] };
  const nodes = { '#srcs': {}, '#srcClose': { onclick() {} } };
  let resolve, reject;
  const updates = [];
  const click = runInNewContext(handler + "\n$('#srcs').onclick", {
    P, $: s => nodes[s], playPos: () => 0, curEpName() {}, proxyMap: () => ({}), proxyClear() {}, srcCur() {},
    loadDetail: () => new Promise((yes, no) => { resolve = yes; reject = no; }),
    msg: text => updates.push(text), toast: text => updates.push(text), renderSrcs: () => updates.push('sources')
  });
  const select = () => click({ target: { closest: () => ({ getAttribute: () => '0' }) } });
  select();
  P.destroyed = true;
  resolve({ vod: {}, lines: [{ eps: [] }] });
  await new Promise(setImmediate);
  assert.equal(P.site, 'a');
  P.destroyed = false;
  select();
  P.destroyed = true;
  reject(new Error('failed'));
  await new Promise(setImmediate);
  assert.equal(updates.length, 2, 'only the initial switching messages are shown');
});

test('automatic fallback skips sequels and short lists, matches episodes, and ignores late results after exit', async () => {
  const app = readFileSync(require.resolve('../public/app.js'), 'utf8');
  const handler = app.slice(app.indexOf('    function srcFind('), app.indexOf('    function dirOf(')) +
    app.slice(app.indexOf('    function crossSiteSwitch('), app.indexOf('    // manual source switch panel'));
  for (const [position, epCount, titles, exit, expected] of [
    [120, 10, ['第08集', '花絮'], false, ['第08集', 120]],
    [120, 10, ['正片'], false, ['正片', 120]],
    [120, 10, ['01', '02'], false, undefined],
    [120, 10, Array.from({ length: 10 }, (_, i) => '花絮' + String.fromCharCode(65 + i)), false, ['花絮A', 0]],
    [0, 1, ['01', '02'], true, undefined],
  ]) {
    const sequel = { vod_id: '3', vod_name: 'Title 2' };
    const P = { repo: '1', site: 'a', vod: { vod_name: 'Title' }, lines: [{ eps: Array(epCount).fill({}) }], li: 0, ei: 7, tried: {},
      srcs: [{ site: 'c', v: sequel }, { site: 'b', v: { vod_id: '2', vod_name: ' Title ' } }] };
    const { window } = playerPage();
    let found, resolve, closed = false, started;
    runInNewContext(handler + '\ncrossSiteSwitch(position, "failed")', {
      P, window, position, state: { siteMap: {} }, normTitle: s => String(s || '').toLowerCase().replace(/\s+/g, ''),
      epMatch: (eps, _name, idx) => Math.min(idx || 0, eps.length - 1),
      curEpName: () => '08', toast() {}, msg() {},
      $: () => ({ classList: { add() {}, remove() {} } }), siteName: s => s, renderSrcs() {},
      streamSearch: (_name, result) => { found = () => result({ site: 'c', list: [sequel] }); return { close() { closed = true; } }; },
      loadDetail: site => { assert.equal(site, 'b'); return new Promise(yes => { resolve = yes; }); },
      renderInfo() {}, renderLines() {}, favState() {},
      playCurrent: start => { started = [P.lines[P.li].eps[P.ei].name, start]; }
    });
    found();
    P.destroyed = exit;
    resolve({ vod: {}, lines: [{ flag: 'main', eps: titles.map(name => ({ name })) }] });
    await new Promise(setImmediate);
    assert.deepEqual(started, expected);
    assert.equal(P.site, expected ? 'b' : 'a');
    if (expected || exit) assert.equal(closed, true);
  }
});

test('show the selected episode in the tab and offer the extra speeds once', () => {
  const { document, nodes, render, listeners } = playerPage();
  const options = [{ value: '2' }];
  nodes['#bRate'] = {
    value: '1.75', options,
    querySelector: s => options.find(o => s === `option[value="${o.value}"]`),
    add: (option, before) => options.splice(before ? options.indexOf(before) : options.length, 0, option)
  };
  nodes['#nowp'] = { textContent: '终极名单 第二季' };
  nodes['#eps .ep.on'] = { textContent: '04', dataset: {} };
  render();
  assert.equal(document.title, '终极名单 第二季 第04集');
  nodes['#eps .ep.on'].textContent = '第05集';
  render();
  assert.equal(document.title, '终极名单 第二季 第05集');
  assert.deepEqual(options.map(o => o.value), ['1.75', '2', '2.25', '2.5', '2.75']);
  const video = { id: 'vd', playbackRate: 1 };
  listeners.loadedmetadata({ target: video });
  assert.equal(video.playbackRate, 1.75);
  Object.assign(video, { playbackRate: 0.5, readyState: 4 });
  listeners.ratechange({ target: video });
  assert.equal(nodes['#bRate'].value, '0.5');
  assert.ok(options.some(o => o.value === '0.5'));
  Object.assign(video, { playbackRate: 1, readyState: 0 });
  listeners.ratechange({ target: video });
  assert.equal(nodes['#bRate'].value, '0.5');
  listeners.loadedmetadata({ target: video });
  assert.equal(video.playbackRate, 0.5);
  delete nodes['#nowp'];
  render();
  assert.equal(document.title, 'TVBox Web');
});

test('the credits mark plays on to the next episode, but not after a seek or a resume', () => {
  const { window, nodes, listeners } = playerPage();
  let next = 0;
  nodes['#bNext'] = { click() { next++; } };
  const video = nodes['#vd'] = { id: 'vd', duration: 1200, paused: false, seeking: false };
  assert.equal(window.tvbStartPosition(0, { opening: 90, ending: 100 }, {}), 90, 'starts after the intro');
  const at = time => { video.currentTime = time; listeners.timeupdate({ target: video }); };
  const seek = time => { video.currentTime = time; listeners.seeking({ target: video }); at(time); };
  at(1150); at(1150.2); // resumed inside the credits
  seek(1099); at(1099.2); seek(1102); // dragged a little way into them
  assert.equal(next, 0);
  seek(1099.8); at(1100.1);
  assert.equal(next, 1);
});

test('only a player failure reports the seek, without logging client URLs or text', async t => {
  const { listeners, reports } = playerPage();
  const target = { tagName: 'VIDEO', id: 'vd', currentTime: 24 };
  listeners.timeupdate({ target });
  Object.assign(target, { currentTime: 180, seeking: true });
  listeners.seeking({ target });
  target.seeking = false;
  listeners.seeked({ target });
  assert.equal(reports.length, 0);
  listeners['tvb:play-failure']({ target, detail: { why: 'HLS untrusted-text' } });
  assert.equal(reports.length, 1);

  let post, payload;
  register({
    route: (_method, _path, handler) => { post = handler; },
    readBody: async () => payload,
    json() {}
  });
  const log = t.mock.method(console, 'log', () => {});
  payload = { ...reports[0], url: 'https://example.invalid/secret' };
  await post({ headers: { 'content-type': 'application/json' } }, {});
  assert.equal(log.mock.callCount(), 1);
  const [line] = log.mock.calls[0].arguments;
  const { seekFrom, seekTo } = JSON.parse(line.slice('[player] '.length));
  assert.deepEqual([seekFrom, seekTo], [24, 180]);
  assert.doesNotMatch(line, /untrusted-text|example\.invalid/);
  payload = { kind: 'ad-filter', outcome: 'skip-tag', tag: '#EXT-X-KEY', url: 'https://example.invalid/secret' };
  let lastCode = 200;
  register({
    route: (_method, _path, handler) => { post = handler; },
    readBody: async () => payload,
    json(_res, _body, code = 200) { lastCode = code; }
  });
  for (let i = 0; i < 20; i++) await post({ headers: { 'content-type': 'application/json' } }, {});
  const [adLine] = log.mock.calls[1].arguments;
  assert.equal(JSON.parse(adLine.slice('[ad-filter] '.length)).tag, '#EXT-X-KEY');
  assert.doesNotMatch(adLine, /example\.invalid/);
  await post({ headers: { 'content-type': 'application/json' } }, {});
  assert.equal(lastCode, 429);
  payload = reports[0];
  await post({ headers: { 'content-type': 'application/json' } }, {});
  assert.equal(lastCode, 200, 'ad-filter rate limit must not block player failure diagnostics');
});
