'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const https = require('node:https');
const { Readable } = require('node:stream');
const filter = require('../public/ext');
const { filterResponse } = require('../server/ext/hls-filter');
const { UA_PC } = require('../server/util');

const base = 'https://fixture.invalid/list.m3u8';
const disc = '#EXT-X-DISCONTINUITY\n';
const segment = (uri, duration = 4) => `#EXTINF:${duration},\n${uri}\n`;
const playlist = (...rows) => '#EXTM3U\n#EXT-X-TARGETDURATION:4\n' + rows.join('') + '#EXT-X-ENDLIST\n';
const before = segment('opening.ts');
const cue = '#EXT-X-CUE-OUT:8\n' + segment('ref-1.ts') + segment('ref-2.ts') + '#EXT-X-CUE-IN\n';
const after = disc + segment('programme.ts');
const tail = disc + segment('tail-1.ts') + segment('tail-2.ts');
const marked = playlist(before, cue, after, tail);
const known = new Map([['ref-1.ts', 'abc'], ['ref-2.ts', 'def'], ['tail-1.ts', 'abc'], ['tail-2.ts', 'def']]);

async function serve(body, upstreamHeaders = {}) {
  const headers = {};
  const output = await filterResponse(body, base, new EventEmitter(), headers, upstreamHeaders);
  return { output, report: JSON.parse(headers['X-TVB-HLS-Filter'] || 'null') };
}

test('server extends only a closed CUE to its exact terminal repeat', async t => {
  const fetched = [];
  t.mock.method(globalThis, 'fetch', async (url, { headers, redirect }) => {
    assert.equal(url.origin, new URL(base).origin);
    assert.equal(redirect, 'manual');
    assert.equal(headers.get('range'), 'bytes=0-8388607');
    const name = url.pathname.slice(1);
    fetched.push(name);
    assert.ok(known.has(name));
    return new Response(known.get(name), { status: 206, headers: { 'Content-Range': 'bytes 0-2/3', 'Content-Length': '3' } });
  });
  const { output, report } = await serve(marked);
  assert.equal(output, playlist(before, after));
  assert.equal(report.method, 'cue');
  assert.equal(report.ranges, 2);
  assert.equal(report.removed, 4);
  assert.deepEqual(fetched, ['ref-1.ts', 'tail-1.ts', 'ref-2.ts', 'tail-2.ts']);

  fetched.length = 0;
  assert.equal((await serve(marked, null)).output, playlist(before, after, tail), 'no full-file reads for a JAR relay');
  const browser = await filter(marked, base, new AbortController().signal, null);
  assert.equal(browser.text, playlist(before, after, tail), 'no browser-side full-file reads');
  const sent = [];
  t.mock.method(https, 'get', (url, options, callback) => {
    sent.push(options.headers);
    const res = Readable.from([known.get(url.pathname.slice(1))], { objectMode: false });
    res.statusCode = 206;
    res.headers = { 'content-range': 'bytes 0-2/3', 'content-length': '3' };
    process.nextTick(callback, res);
    return { on() {} };
  });
  const crossOrigin = marked.replaceAll('tail-', 'https://other.invalid/tail-');
  assert.equal((await serve(crossOrigin, { Authorization: 'secret' })).output, playlist(before, after));
  assert.deepEqual(fetched, ['ref-1.ts', 'ref-2.ts'], 'only the playlist origin goes through fetch');
  const bare = { 'User-Agent': UA_PC, Range: 'bytes=0-8388607' };
  assert.deepEqual(sent, [bare, bare], 'upstream headers never reach another origin');
});

test('terminal verification fails open without cancelling the original CUE cut', async t => {
  const cases = {
    different: () => new Response('deg'),
    partial: () => new Response('def', { status: 206, headers: { 'Content-Range': 'bytes 0-2/4' } }),
    wrongOffset: () => new Response('def', { status: 206, headers: { 'Content-Range': 'bytes 1-3/4' } }),
    short: () => new Response('de', { status: 206, headers: { 'Content-Range': 'bytes 0-2/3' } }),
    tooLarge: () => new Response('def', { headers: { 'Content-Length': '8388609' } }),
    unavailable: () => new Response(null, { status: 404 }),
    compressed: () => new Response('def', { headers: { 'Content-Encoding': 'gzip' } }),
    timeout: ({ signal }) => new Promise((_, reject) => {
      const hold = setTimeout(() => reject(new Error('probe did not abort')), 100);
      signal.addEventListener('abort', () => { clearTimeout(hold); reject(signal.reason); }, { once: true });
    })
  };
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', ms => timeout(ms === 1500 ? 10 : ms));
  let fallback, reads = 0, aborted = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    reads++;
    const name = url.pathname.slice(1);
    if (name !== 'tail-2.ts') return new Response(known.get(name));
    if (fallback === cases.timeout) options.signal.addEventListener('abort', () => { aborted = true; }, { once: true });
    return fallback(options);
  });
  for (const [label, simulate] of Object.entries(cases)) {
    fallback = simulate;
    const { output, report } = await serve(marked);
    assert.equal(output, playlist(before, after, tail), label);
    assert.equal(report.removed, 2, label);
  }
  assert.ok(aborted);
  reads = 0;
  const postCredit = tail + segment('post-credit.ts');
  assert.equal((await serve(playlist(before, cue, after, postCredit))).output, playlist(before, after, postCredit));
  const differentDuration = tail.replace('#EXTINF:4,', '#EXTINF:3,');
  assert.equal((await serve(playlist(before, cue, after, differentDuration))).output, playlist(before, after, differentDuration));
  const encrypted = marked.replace('#EXTM3U\n', '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key"\n');
  assert.equal((await serve(encrypted)).output, encrypted);
  const live = marked.replace('#EXT-X-ENDLIST\n', '');
  assert.equal((await serve(live)).output, live);
  assert.equal(reads, 0);
});

test('the terminal comparison stops at its total byte budget', async t => {
  const megabyte = new Uint8Array(1024 * 1024);
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    reads++;
    let chunks = 8;
    const stream = new ReadableStream({ pull(controller) {
      if (chunks-- > 0) controller.enqueue(megabyte);
      else controller.close();
    } });
    return new Response(stream, { headers: { 'Content-Length': String(8 * megabyte.length) } });
  });
  assert.equal((await serve(marked)).output, playlist(before, after, tail));
  assert.equal(reads, 3, 'a fourth 8 MiB response is not requested');
});

test('unmarked terminal repeats never trigger full-fragment reads', async t => {
  const unchanged = playlist(before, disc + segment('ref-1.ts') + segment('ref-2.ts'), after, tail);
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async (_url, { headers }) => {
    reads++;
    assert.equal(headers.get('range'), 'bytes=0-1023');
    return new Response(null, { status: 404 });
  });
  assert.equal((await serve(unchanged)).output, unchanged);
  assert.ok(reads > 0);
});
