'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createServer } = require('node:http');
const { execFileSync, spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const Module = require('node:module');
const { deserialize, serialize } = require('node:v8');
const { makeCandidate, makeReference, matchRecordings, promotionGate, replacement } = require('../server/ext/hls-ocr-worker');
const filter = require('../public/ext');

const hit = (text, mean = .97) => ({ text, mean });

test('the OCR gate requires repeated explicit gambling promotion and the same visible domain', () => {
  const promotion = frames => frames.some(promotionGate());
  assert.equal(promotion([[hit('sign.example.com'), hit('免费旋转')],
    [hit('sign.example.com'), hit('中大奖 ￥5000')], [hit('sign.example.com'), hit('娱乐资讯')]]), false,
    'a generic lucky-prize slogan does not count as a second promotion');
  const one = [hit('sign.example.com'), hit('免费旋转')];
  const two = [hit('sign.example.com'), hit('เกมสล็อต 奖池')];
  assert.equal(promotion([one, two, [hit('sign.example.com')]]), true);
  assert.equal(promotion([one.concat(one), two]), false, 'duplicate detections in a frame count once');
  assert.equal(promotion([one, two, [hit('else.example.com')]]), false);
  assert.equal(promotion([one, two.map(t => ({ ...t, mean: .2 })), [hit('sign.example.com')]]), false);
  assert.equal(promotion(Array.from({ length: 5 }, () => [hit('show.example.com'), hit('本节目下周播出')])), false);
});

test('a confirmed reference matches only a complete audiovisual repeat', () => {
  const fps = 25, samplesPerFrame = 160, length = 250;
  let seed = 314159;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 16;
  const window = () => ({ fps, frames: Array.from({ length: 400 }, () => Buffer.from(Uint8Array.from({ length: 144 }, () => next() >>> 8))),
    audio: Int16Array.from({ length: 400 * samplesPerFrame }, next) });
  const source = window(), candidate = window(), offset = 75, start = 60;
  const picture = source.frames.slice(start, start + length);
  candidate.frames.splice(offset, length, ...picture);
  const reference = deserialize(serialize(makeReference(source, [start, start + length])));
  assert.equal(reference.audio.length, length * samplesPerFrame * 2);
  const tentative = deserialize(serialize(makeCandidate(source)));
  for (const recording of [reference, tentative]) {
    assert.equal(matchRecordings(candidate, [recording]), null, 'matching video without matching audio');
  }
  candidate.audio.set(source.audio.subarray(start * samplesPerFrame, (start + length) * samplesPerFrame), offset * samplesPerFrame);
  for (const recording of [reference, tentative]) {
    assert.deepEqual(matchRecordings(candidate, [recording]), [offset, offset + length]);
  }
  candidate.frames.splice(offset + length - 12, 12, ...window().frames.slice(0, 12));
  assert.equal(matchRecordings(candidate, [reference]), null, 'a partial match cannot supply either cut point');
});

test('replacement SPS signals the frame rate without rounding the A/V offset', t => {
  const available = name => spawnSync(name, ['-version'], { timeout: 3000 }).status === 0;
  if (!available('ffmpeg') || !available('ffprobe')) return t.skip('FFmpeg is optional');
  const dir = mkdtempSync(join(tmpdir(), 'tvb-ocr-sps-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'source.ts');
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x96:rate=25:duration=2',
    '-itsoffset', '0.012', '-f', 'lavfi', '-i', 'sine=sample_rate=48000:duration=2', '-c:v', 'libx264',
    '-threads', '2', '-level:v', '3.0', '-c:a', 'aac', '-f', 'mpegts', source], { timeout: 8000 });
  const tracks = path => {
    const { streams } = JSON.parse(execFileSync('ffprobe', ['-v','error','-show_entries',
      'stream=codec_name,start_time,sample_rate,level','-of','json',path], { timeout: 5000 }));
    return ['aac','h264'].map(codec => streams.find(stream => stream.codec_name === codec));
  };
  const input = tracks(source);
  replacement(dir, { fps: 25, ids: [0], files: [source], starts: [0, 50], streams: [input] }, 25, true, 0);
  const clip = join(dir, 'clip-0.ts');
  const video = spawnSync('ffmpeg', ['-nostdin','-hide_banner','-i',clip,'-map','0:v:0','-c:v','copy',
    '-bsf:v','trace_headers','-frames:v','1','-f','null','-'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(video.status, 0);
  assert.match(video.stderr, /num_units_in_tick\s+\d+ = 1$/m);
  assert.match(video.stderr, /time_scale\s+\d+ = 50$/m);
  const output = tracks(clip), delta = ([a,v]) => v.start_time-a.start_time;
  assert.ok(Math.abs(delta(output) - 1024 / output[0].sample_rate - delta(input)) < .0001);
});

const pl = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\na.ts\n#EXTINF:4,\nb.ts\n#EXTINF:4,\nc.ts\n#EXT-X-ENDLIST\n';
const base = 'https://fixture.invalid/index.m3u8';

test('a rejected mixed candidate preserves the original before the PCR fallback', async () => {
  let pcr = 0;
  const proposed = async fragments => {
    assert.equal(fragments.length, 3);
    return { count: 0 };
  };
  const data = await filter(pl,base,new AbortController().signal,async () => { pcr++; },4000,null,proposed);
  assert.equal(data.text, undefined);
  assert.equal(data.report.outcome, 'ocr-unconfirmed');
  assert.equal(pcr, 0);
});

test('OCR is not consulted for explicit CUE, encryption, or live playlists', async () => {
  const never = async () => { throw new Error('Unsupported or explicitly marked playlist entered OCR'); };
  const call = text => filter(text,base,new AbortController().signal,async () => {},4000,null,never);
  const marked = pl.replace('#EXTINF:4,\nb.ts\n','#EXT-X-CUE-OUT:4\n#EXTINF:4,\nb.ts\n#EXT-X-CUE-IN\n');
  assert.equal((await call(marked)).report.method,'cue');
  assert.equal((await call(pl.replace('#EXTM3U\n','#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key"\n'))).report.outcome,'skip-tag');
  assert.equal((await call(pl.replace('#EXT-X-ENDLIST\n',''))).report.outcome,'skip-live');
});

function loadUnconfiguredOcr(t) {
  const id = require.resolve('../server/ext/hls-ocr'), previous = require.cache[id], resolve = Module._resolveFilename;
  delete require.cache[id];
  const stub = t.mock.method(Module, '_resolveFilename', (name, ...args) =>
    name === '@gutenye/ocr-node' ? __filename : resolve(name, ...args));
  t.after(() => { if (previous) require.cache[id] = previous; else delete require.cache[id]; });
  try { return require(id); } finally { stub.mock.restore(); }
}

test('a shared OCR job only aborts after its last caller disconnects', { timeout: 6000 }, async t => {
  const { prepare } = loadUnconfiguredOcr(t);
  const fragments = Array.from({ length: 6 }, (_, i) => ({ uri: `${i}.ts`, start: i * 10, duration: 10, tags: [] }));
  let started, work;
  const downloading = new Promise(resolve => { started = resolve; });
  const options = { body: '#EXT-X-TARGETDURATION:10\n', base, upstreamHeaders: {}, fragments, boundaries: [1, 3, 5],
    download(_uri, _limit, signal) {
      work = signal;
      started();
      return new Promise(resolve => {
        if (signal.aborted) resolve(null);
        else signal.addEventListener('abort', () => resolve(null), { once: true });
      });
    } };
  const first = new AbortController(), second = new AbortController();
  try {
    const a = prepare({ ...options, signal: first.signal });
    await downloading;
    const b = prepare({ ...options, signal: second.signal });
    first.abort();
    assert.equal(await a, null);
    assert.equal(work.aborted, false);
    second.abort();
    assert.equal(await b, null);
    assert.equal(work.aborted, true);
  } finally {
    first.abort();
    second.abort();
  }
});

test('the first lone candidate does not hold playback or count a refreshed URL twice', { timeout: 6000 }, async t => {
  const { prepare } = loadUnconfiguredOcr(t);
  let started, finish, work, reads = 0;
  const downloading = new Promise(resolve => { started = resolve; });
  const pending = new Promise(resolve => { finish = resolve; });
  const ctrl = new AbortController();
  const options = {
    body: '#EXT-X-TARGETDURATION:10\n', base: 'https://fixture.invalid/show/first.m3u8?sig=one', upstreamHeaders: {},
    fragments: Array.from({ length: 4 }, (_, i) => ({ uri: `${i}.ts`, start: i * 10, duration: 10, tags: [] })),
    boundaries: [1, 3], signal: ctrl.signal,
    onWait() { assert.fail('a first observation must not hold playback'); },
    download(_uri, _limit, signal) { reads++; work = signal; started(); return pending; },
  };
  try {
    assert.equal(await prepare(options), null);
    await downloading;
    ctrl.abort();
    assert.equal(work.aborted, false, 'closing the first request does not cancel background collection');
    assert.equal(await prepare({ ...options, base: 'https://mirror.invalid/show/first.m3u8?sig=two',
      signal: new AbortController().signal }), null);
    assert.equal(reads, 1);
  } finally { finish(null); }
});

test('only an unambiguous split span can replace missing ordinary candidates', () => {
  const { windows } = require('../server/ext/hls-ocr');
  let start = 0;
  const fragments = [4, 12, 15, 1, 12, 15, 4].map(duration => {
    const fragment = { start, duration };
    start += duration;
    return fragment;
  });
  assert.deepEqual(windows(fragments, [1, 2, 3]), [[1, 2]]);
  assert.deepEqual(windows(fragments, [1, 3, 4, 5, 6]), [[1, 2]], 'prefer ordinary candidates');
  assert.equal(windows(fragments, [1, 2, 3, 4, 5, 6]), null, 'do not guess between split spans');
  assert.equal(windows(fragments, [2, 3, 4]), null, 'keep the existing duration limits');
});

test('the ordinary filter URL streams comments while pending and the full original list on fallback', async () => {
  const hls = require('../server/ext/hls-filter');
  const dbModule = require.resolve('../server/db');
  const db = require.cache[dbModule];
  require.cache[dbModule] = { exports: { getSetting: () => 'fixture', setSetting: () => {} } };
  const { handleProxy, token } = require('../server/play');
  if (db) require.cache[dbModule] = db; else delete require.cache[dbModule];
  const original = hls.filterResponse;
  let complete;
  const pending = new Promise(resolve => { complete = resolve; });
  hls.filterResponse = async (body, _base, _res, headers, _upstream, { onWait }) => {
    onWait();
    await pending;
    headers['X-TVB-HLS-Filter'] = '{"outcome":"ocr-unconfirmed"}';
    return body;
  };
  const start = async server => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${server.address().port}`;
  };
  const origin = createServer((_req, res) => res.end(pl));
  let proxy;
  try {
    const upstream = await start(origin);
    const route = token(`${upstream}/index.m3u8`, {}, { sp: 1 });
    proxy = createServer((req, res) => void handleProxy(req, res, 'm', route, hls.optIn.test(req.url)));
    const address = await start(proxy);
    const res = await fetch(`${address}/px/m/${route}/index.m3u8?__tvb_filter=1`, { signal: AbortSignal.timeout(6500) });
    const reader = res.body.getReader(), decoder = new TextDecoder();
    let prefix = '';
    while (!prefix.endsWith('# TVB: filtering\n')) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      prefix += decoder.decode(chunk.value);
    }
    assert.equal(prefix, '#EXTM3U\n# TVB: filtering\n');
    complete();
    let output = prefix;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      output += decoder.decode(value);
    }
    assert.equal((output.match(/#EXTM3U/g) || []).length, 1);
    assert.deepEqual(output.match(/^#EXTINF:4,/gm), pl.match(/^#EXTINF:4,/gm));
    assert.equal((output.match(/^\/px\/f\//gm) || []).length, 3);
    assert.match(output, /#EXT-X-ENDLIST\n+\# TVB-Filter: \{"outcome":"ocr-unconfirmed"\}\n$/);
  } finally {
    complete();
    hls.filterResponse = original;
    for (const server of [origin, proxy]) if (server) { server.closeAllConnections(); server.close(); }
  }
});
