'use strict';
// Plays FongMi `drm: {type: 'clearkey'}` results in any browser: the server decrypts progressive CENC (AES-CTR) MP4.
// Decryption keeps every byte offset, so a browser Range request maps to the same upstream Range.

const crypto = require('node:crypto');
const { Transform, pipeline } = require('node:stream');
const { request } = require('../net');
const { TTLCache, UA_PC } = require('../util');

const MAX_MOOV = 16 * 1024 * 1024;
const PLAN_TTL = 10 * 60e3;
const plans = new TTLCache(8); // token -> Promise of the decryption plan

// ---------- keys ----------
function parseKeys(raw) {
  const text = String(raw || '').trim();
  const keys = {};
  const add = (kid, key) => { if (kid.length === 32 && key.length === 32) keys[kid.toLowerCase()] = key.toLowerCase(); };
  if (text.startsWith('{')) {
    const hex = s => Buffer.from(String(s || ''), 'base64url').toString('hex');
    let set; try { set = JSON.parse(text).keys; } catch { set = null; }
    for (const k of set || []) add(hex(k.kid), hex(k.k));
  } else if (!/^https?:/i.test(text)) {
    for (const pair of text.split(',')) {
      const [kid, key = ''] = pair.split(':').map(s => s.trim().replace(/-/g, ''));
      add(kid, key);
    }
  }
  if (!Object.keys(keys).length) throw new Error('不支持的 ClearKey 密钥（需要内联密钥，不支持许可证地址）');
  return keys;
}

// ---------- MP4 ----------
// boxes in buf[start, end): {type, at, body, end}
function boxes(buf, start, end) {
  const out = [];
  for (let at = start; at + 8 <= end;) {
    let size = buf.readUInt32BE(at), head = 8;
    if (size === 1) { size = Number(buf.readBigUInt64BE(at + 8)); head = 16; }
    else if (size === 0) size = end - at;
    if (size < head || at + size > end) throw new Error('MP4 结构异常');
    out.push({ type: buf.toString('latin1', at + 4, at + 8), at, body: at + head, end: at + size });
    at += size;
  }
  return out;
}
const child = (buf, box, type) => box && boxes(buf, box.body, box.end).find(b => b.type === type);

// Sample offsets and sizes from the sample tables.
function sampleTable(buf, stbl) {
  const stsz = child(buf, stbl, 'stsz'), stsc = child(buf, stbl, 'stsc');
  const stco = child(buf, stbl, 'stco'), co64 = child(buf, stbl, 'co64');
  if (!stsz || !stsc || !(stco || co64)) throw new Error('MP4 缺少样本表');
  const fixed = buf.readUInt32BE(stsz.body + 4), count = buf.readUInt32BE(stsz.body + 8);
  if (count > buf.length / 8) throw new Error('MP4 样本数异常'); // every encrypted sample has an IV of 8+ bytes inside moov
  const sizes = Array.from({ length: count }, (_, i) => fixed || buf.readUInt32BE(stsz.body + 12 + i * 4));
  const chunkBox = stco || co64, chunks = buf.readUInt32BE(chunkBox.body + 4);
  const chunkAt = i => stco ? buf.readUInt32BE(chunkBox.body + 8 + i * 4) : Number(buf.readBigUInt64BE(chunkBox.body + 8 + i * 8));
  const runs = buf.readUInt32BE(stsc.body + 4);
  const offsets = [];
  for (let r = 0; r < runs; r++) {
    const entry = stsc.body + 8 + r * 12;
    const last = r + 1 < runs ? buf.readUInt32BE(entry + 12) - 1 : chunks;
    for (let c = buf.readUInt32BE(entry) - 1; c < last; c++) {
      let at = chunkAt(c);
      for (let n = buf.readUInt32BE(entry + 4); n > 0 && offsets.length < count; n--) { offsets.push(at); at += sizes[offsets.length - 1]; }
    }
  }
  if (offsets.length !== count) throw new Error('MP4 样本表不一致');
  return { offsets, sizes };
}

/** Marks the encrypted tracks of a moov box as clear (in place) and returns their samples sorted by file offset. */
function unlock(moov, keys) {
  const root = boxes(moov, 0, moov.length)[0];
  const tracks = boxes(moov, root.body, root.end);
  if (tracks.some(b => b.type === 'mvex')) throw new Error('不支持分片 MP4 的 DRM');
  const samples = [];
  for (const trak of tracks.filter(b => b.type === 'trak')) {
    const stbl = child(moov, child(moov, child(moov, trak, 'mdia'), 'minf'), 'stbl');
    const stsd = child(moov, stbl, 'stsd');
    if (!stsd) continue;
    let key;
    for (const entry of boxes(moov, stsd.body + 8, stsd.end)) {
      if (entry.type !== 'encv' && entry.type !== 'enca') continue;
      // fixed fields precede the child boxes: 78 bytes for video, 28 for audio (QuickTime versions add more)
      const version = entry.type === 'enca' ? moov.readUInt16BE(entry.body + 8) : 0;
      const skip = entry.type === 'encv' ? 78 : [28, 44, 64][version];
      const sinf = boxes(moov, entry.body + skip, entry.end).find(b => b.type === 'sinf');
      const frma = child(moov, sinf, 'frma'), schm = child(moov, sinf, 'schm'), tenc = child(moov, child(moov, sinf, 'schi'), 'tenc');
      if (!frma || !schm || !tenc) throw new Error('MP4 加密信息不完整');
      const scheme = moov.toString('latin1', schm.body + 4, schm.body + 8);
      const ivSize = moov[tenc.body + 7], kid = moov.toString('hex', tenc.body + 8, tenc.body + 24);
      if (scheme !== 'cenc' || (ivSize !== 8 && ivSize !== 16)) throw new Error('不支持的加密方式 ' + scheme);
      const hex = keys[kid] || (Object.keys(keys).length === 1 ? Object.values(keys)[0] : '');
      if (!hex) throw new Error('缺少 ClearKey 密钥');
      key = { bytes: Buffer.from(hex, 'hex'), ivSize };
      moov.copy(moov, entry.at + 4, frma.body, frma.body + 4);
      moov.write('free', sinf.at + 4, 'latin1');
    }
    if (!key) continue;
    const senc = child(moov, stbl, 'senc');
    if (!senc) throw new Error('MP4 缺少 senc');
    const { offsets, sizes } = sampleTable(moov, stbl);
    const hasSubsamples = moov.readUInt32BE(senc.body) & 2;
    if (moov.readUInt32BE(senc.body + 4) !== offsets.length) throw new Error('MP4 加密样本数不一致');
    let p = senc.body + 8;
    for (let i = 0; i < offsets.length; i++) {
      const iv = Buffer.alloc(16);
      moov.copy(iv, 0, p, p + key.ivSize); p += key.ivSize;
      let ranges = [[0, sizes[i]]]; // [start, length] of the encrypted bytes inside the sample
      if (hasSubsamples) {
        const n = moov.readUInt16BE(p); p += 2;
        ranges = [];
        for (let j = 0, at = 0; j < n; j++, p += 6) {
          at += moov.readUInt16BE(p);
          const length = moov.readUInt32BE(p + 2);
          ranges.push([at, length]); at += length;
        }
      }
      samples.push({ at: offsets[i], size: sizes[i], key: key.bytes, iv, ranges });
    }
  }
  return samples.sort((a, b) => a.at - b.at);
}

// AES-CTR starting `skip` bytes into the sample's encrypted stream.
function decrypt(data, key, iv, skip) {
  const counter = (BigInt('0x' + iv.toString('hex')) + BigInt(Math.floor(skip / 16))) % (1n << 128n);
  const cipher = crypto.createDecipheriv('aes-128-ctr', key, Buffer.from(counter.toString(16).padStart(32, '0'), 'hex'));
  if (skip % 16) cipher.update(Buffer.alloc(skip % 16));
  cipher.update(data).copy(data);
}

/** Rewrites, in place, the bytes of `chunk` that sit at file position `pos`. */
function patch(plan, chunk, pos) {
  const end = pos + chunk.length;
  const { moov, moovAt, samples } = plan;
  if (pos < moovAt + moov.length && end > moovAt) moov.copy(chunk, Math.max(0, moovAt - pos), Math.max(0, pos - moovAt));
  let lo = 0, hi = samples.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (samples[mid].at + samples[mid].size <= pos) lo = mid + 1; else hi = mid; }
  for (let i = lo; i < samples.length && samples[i].at < end; i++) {
    const s = samples[i];
    let used = 0;
    for (const [start, length] of s.ranges) {
      const from = Math.max(pos, s.at + start), to = Math.min(end, s.at + start + length);
      if (from < to) decrypt(chunk.subarray(from - pos, to - pos), s.key, s.iv, used + from - s.at - start);
      used += length;
    }
  }
}

// ---------- upstream ----------
async function open(url, headers, range) {
  const sent = { ...headers, Range: range };
  if (!Object.keys(sent).some(k => k.toLowerCase() === 'user-agent')) sent['User-Agent'] = UA_PC;
  // net.request does not follow redirects
  for (let u = new URL(url), hops = 0; ; hops++) {
    const res = await request(u, { headers: sent, timeout: 15000, acceptEncoding: false });
    if (res.statusCode === 206) return res;
    res.destroy();
    const next = [301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location;
    if (!next || hops >= 5) throw new Error('上游不支持分段读取 HTTP ' + res.statusCode);
    u = new URL(next, u);
  }
}

async function bytes(url, headers, from, length) {
  const res = await open(url, headers, `bytes=${from}-${from + length - 1}`);
  // net.request only times out up to the response headers; the video stream may idle while paused, these small reads may not
  res.socket.setTimeout(15000, () => res.destroy(new Error('上游超时')));
  const chunks = [];
  let n = 0;
  for await (const c of res) {
    chunks.push(c); n += c.length;
    if (n > length) { res.destroy(); throw new Error('上游返回了多余数据'); }
  }
  return { data: Buffer.concat(chunks), size: Number((/\/(\d+)\s*$/.exec(res.headers['content-range'] || '') || [])[1]) || 0 };
}

// Finds the moov box (at either end of the file) and prepares it.
async function load(url, headers, keys) {
  const first = await bytes(url, headers, 0, 64 * 1024);
  const size = first.size;
  if (!size) throw new Error('上游未给出文件大小');
  for (let at = 0; at + 8 <= size;) {
    const head = at + 16 <= first.data.length ? first.data.subarray(at, at + 16) : (await bytes(url, headers, at, Math.min(16, size - at))).data;
    let length = head.readUInt32BE(0);
    if (length === 1) length = Number(head.readBigUInt64BE(8));
    else if (length === 0) length = size - at;
    if (length < 8) break;
    const type = head.toString('latin1', 4, 8);
    if (type === 'moof') break;
    if (type === 'moov') {
      if (length > MAX_MOOV) throw new Error('MP4 索引过大');
      const moov = at + length <= first.data.length ? Buffer.from(first.data.subarray(at, at + length)) : (await bytes(url, headers, at, length)).data;
      const samples = unlock(moov, keys);
      return { size, moov, moovAt: at, samples };
    }
    at += length;
  }
  throw new Error('不支持的 MP4（找不到 moov 或为分片格式）');
}

function planFor(tok, t) {
  let plan = plans.get(tok);
  if (!plan) {
    plan = plans.set(tok, load(t.u, t.h || {}, t.k), PLAN_TTL);
    plan.catch(() => plans.del(tok));
  }
  return plan;
}

function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!m || (!m[1] && !m[2])) return null;
  const from = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const to = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return { from, to };
}

async function handle(req, res, tok) {
  const t = require('../play').untoken(tok);
  const fail = (code, msg) => { res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*' }); res.end(msg); };
  if (!t || !t.k) return fail(403, 'bad token');
  try {
    const plan = await planFor(tok, t);
    const range = parseRange(req.headers.range, plan.size);
    const { from, to } = range || { from: 0, to: plan.size - 1 };
    if (from > to) { res.writeHead(416, { 'Content-Range': `bytes */${plan.size}` }); return res.end(); }
    const up = await open(t.u, t.h || {}, `bytes=${from}-${to}`);
    if (res.destroyed) return up.destroy();
    res.writeHead(range ? 206 : 200, {
      'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': to - from + 1,
      'Access-Control-Allow-Origin': '*', ...(range ? { 'Content-Range': `bytes ${from}-${to}/${plan.size}` } : {}),
    });
    let pos = from;
    const clear = new Transform({
      transform(chunk, _, done) {
        try { patch(plan, chunk, pos); pos += chunk.length; done(null, chunk); } catch (e) { done(e); }
      },
    });
    pipeline(up, clear, res, () => {}); // destroys both ends when either side stops
  } catch (e) {
    if (res.headersSent) res.destroy();
    else fail(502, String(e.message || e));
  }
}

/** Turns a spider result carrying `drm` into a URL the browser can play. */
function resolve(drm, url, headers) {
  if (!/clearkey/i.test(drm.type || '')) throw new Error('不支持的 DRM 类型 ' + (drm.type || ''));
  if (/\.(m3u8|mpd)(\?|$)/i.test(url)) throw new Error('暂不支持 HLS/DASH 的 DRM');
  const tok = require('../play').token(url, headers, { k: parseKeys(drm.key) });
  return { url: `/ext/drm/${tok}/media.mp4`, type: 'file', mode: 'proxy', origin: url };
}

module.exports = {
  resolve,
  // the signed token is the credential, as for /px/
  register: ({ route }) => route('GET', '/ext/drm/([^/]+)/media\\.mp4', (req, res, u, q, m) => handle(req, res, m[1]), { public: true }),
};
