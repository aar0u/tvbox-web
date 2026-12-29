'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createServer } = require('node:http');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'tvb-relay-'));
process.on('exit', () => rmSync(process.env.DATA_DIR, { recursive: true, force: true }));
const { handleProxy, resolve } = require('../server/play');

const UA = { 'User-Agent': 'okhttp/4.12.0' };
const cors = { 'Access-Control-Allow-Origin': '*' };

// Returns who downloads the segments when the CDN answers segment requests with segment(headers) -> [status, headers].
async function segmentRoute(segment, headers, client = {}) {
  const start = server => new Promise(done => server.listen(0, '127.0.0.1', () => done(`http://127.0.0.1:${server.address().port}`)));
  const cdn = createServer((req, res) => {
    if (req.url === '/index.m3u8') return res.end('#EXTM3U\n#EXTINF:4,\n/0.ts\n#EXT-X-ENDLIST\n');
    res.writeHead(...segment(req.headers)); res.end();
  });
  const relay = createServer((req, res) => void handleProxy(req, res, 'm', req.url.split('/')[3]));
  try {
    const src = await resolve({ cfg: {}, site: {}, flag: 'x', id: '', playRes: { url: `${await start(cdn)}/index.m3u8`, header: headers }, client });
    const playlist = await (await fetch(await start(relay) + src.url, { signal: AbortSignal.timeout(5000) })).text();
    const uri = playlist.split('\n').find(line => line && !line.startsWith('#'));
    return { sp: src.sp, segments: uri.startsWith('/px/f/') ? 'relay' : 'browser' };
  } finally {
    for (const server of [cdn, relay]) { server.closeAllConnections(); server.close(); }
  }
}

test('a declared User-Agent alone lets the browser download HLS segments', async () => {
  assert.deepEqual(await segmentRoute(() => [200, cors], UA), { sp: false, segments: 'browser' });
});

test('segments go to the browser when the CDN refuses the server itself', async () => {
  assert.deepEqual(await segmentRoute(() => [404], UA), { sp: false, segments: 'browser' });
});

test('only a player that asks for it gets the URL of a playlist the CDN refuses to the server', async () => {
  const cdn = createServer((_req, res) => { res.writeHead(404); res.end(); });
  await new Promise(done => cdn.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${cdn.address().port}/index.m3u8`;
  const play = client => resolve({ cfg: {}, site: {}, flag: 'x', id: '', playRes: { url }, client });
  try {
    assert.deepEqual(await play({ unverified: true }), { url, type: 'hls', mode: 'direct', unverified: true });
    await assert.rejects(play({}), /404/);
    await assert.rejects(play({ unverified: true, https: true }), /404/); // the browser blocks http on an https page
  } finally { cdn.closeAllConnections(); cdn.close(); }
});

test('segments stay on the relay when the browser cannot fetch them', async () => {
  const checksAgent = h => h['user-agent'] === UA['User-Agent'] ? [200, cors] : [403, cors];
  const relayed = async (...args) => assert.equal((await segmentRoute(...args)).segments, 'relay');
  await relayed(checksAgent, UA);
  await relayed(() => [200], UA);
  await relayed(() => [200, cors], { ...UA, Referer: 'https://example.com/' });
  await relayed(() => [200, cors], UA, { forceProxy: true });
  await relayed(() => [200, cors], UA, { https: true }); // http segments, and this CDN has no https
});
