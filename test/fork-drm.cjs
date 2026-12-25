// node test/fork-drm.cjs: ClearKey CENC MP4 playback (server/ext/drm.js) against files encrypted by ffmpeg; see AGENTS.md.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tvbox-fork-drm-'));
process.env.DATA_DIR = tmp; // must be set before server/db.js loads

const KID = '00112233445566778899aabbccddeeff', KEY = 'ffeeddccbbaa99887766554433221100';
const b64 = hex => Buffer.from(hex, 'hex').toString('base64url');
const ffmpeg = args => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
// decoded frames of both tracks: equal only when every sample decrypts to the original bytes
const frames = file => execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0', '-c', 'copy', '-f', 'framemd5', '-']).toString().replace(/^#.*\n/gm, '');

const listen = handler => new Promise(resolve => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => resolve(s)); });

async function main() {
  const play = require('../server/play');
  const drm = require('../server/ext/drm');
  const routes = [];
  drm.register({ route: (method, pattern, handler) => routes.push({ re: new RegExp('^' + pattern + '$'), handler }) });

  const input = ['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25:duration=4', '-f', 'lavfi', '-i', 'sine=duration=4',
    '-c:v', 'libx264', '-g', '25', '-c:a', 'aac', '-shortest', '-flags', '+bitexact', '-fflags', '+bitexact'];
  const files = {};
  // "start": moov before mdat; "end": moov after mdat
  for (const [name, flags] of [['start', ['-movflags', '+faststart']], ['end', []]]) {
    const plain = path.join(tmp, `${name}.mp4`), enc = path.join(tmp, `${name}.enc.mp4`);
    ffmpeg([...input, ...flags, plain]);
    ffmpeg(['-i', plain, '-c', 'copy', ...flags, '-encryption_scheme', 'cenc-aes-ctr', '-encryption_key', KEY, '-encryption_kid', KID, enc]);
    files[name] = { plain, enc };
  }

  const upstream = await listen((req, res) => {
    if (req.url.startsWith('/moved/')) return res.writeHead(302, { Location: req.url.slice('/moved'.length) }).end();
    const data = fs.readFileSync(files[req.url.slice(1)].enc);
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (!m) return res.writeHead(200).end(data);
    const from = +m[1], to = m[2] ? Math.min(+m[2], data.length - 1) : data.length - 1;
    res.writeHead(206, { 'Content-Range': `bytes ${from}-${to}/${data.length}` });
    res.end(data.subarray(from, to + 1));
  });
  const app = await listen((req, res) => {
    for (const r of routes) { const m = r.re.exec(req.url); if (m) return r.handler(req, res, null, null, m); }
    res.writeHead(404).end();
  });
  const base = `http://127.0.0.1:${app.address().port}`;
  const get = async (url, range) => {
    const r = await fetch(base + url, range ? { headers: { Range: range } } : {});
    return { status: r.status, range: r.headers.get('content-range'), data: Buffer.from(await r.arrayBuffer()) };
  };

  try {
    const keys = { keys: [{ kty: 'oct', kid: b64(KID), k: b64(KEY) }], type: 'temporary' };
    for (const [name, key] of [['start', JSON.stringify(keys)], ['end', `${KID}:${KEY}`]]) {
      const playRes = { url: `http://127.0.0.1:${upstream.address().port}/${name === 'end' ? 'moved/' : ''}${name}`, drm: { type: 'clearkey', key } };
      const r = await play.resolve({ cfg: {}, site: {}, flag: '', id: '', playRes, client: {} });
      assert.equal(r.type, 'file');
      const whole = await get(r.url);
      assert.equal(whole.status, 200);
      assert.equal(whole.data.length, fs.statSync(files[name].enc).size);
      const out = path.join(tmp, `${name}.out.mp4`);
      fs.writeFileSync(out, whole.data);
      assert.equal(frames(out), frames(files[name].plain), `${name}: decrypted frames`);
      // any Range is the same bytes as that slice of the whole file, including mid-sample starts
      for (const [from, to] of [[0, 99], [37, 5000], [12345, 23456], [whole.data.length - 3001, whole.data.length - 1]]) {
        const part = await get(r.url, `bytes=${from}-${to}`);
        assert.equal(part.status, 206);
        assert.equal(part.range, `bytes ${from}-${to}/${whole.data.length}`);
        assert.ok(part.data.equals(whole.data.subarray(from, to + 1)), `${name}: range ${from}-${to}`);
      }
    }
    assert.equal((await get('/ext/drm/bad.token/media.mp4')).status, 403);
    const resolve = playRes => play.resolve({ cfg: {}, site: {}, flag: '', id: '', playRes, client: {} });
    await assert.rejects(resolve({ url: 'https://example.com/a.mp4', drm: { type: 'widevine', key: 'x' } }), /DRM/);
    await assert.rejects(resolve({ url: 'https://example.com/a.mp4', drm: { type: 'clearkey', key: 'https://example.com/license' } }), /ClearKey/);
    await assert.rejects(resolve({ url: 'https://example.com/a.mpd', drm: { type: 'clearkey', key: `${KID}:${KEY}` } }), /DASH/);
  } finally {
    upstream.close(); app.close();
  }
  console.log('fork-drm: ok');
}

main().then(() => { fs.rmSync(tmp, { recursive: true, force: true }); process.exit(0); },
  e => { console.error(e); fs.rmSync(tmp, { recursive: true, force: true }); process.exit(1); });
