'use strict';

const { createHash } = require('node:crypto');
const dns = require('node:dns');
const https = require('node:https');
const { BlockList, isIP, isIPv4 } = require('node:net');
const { Readable } = require('node:stream');
const filterPlaylist = require('../../public/ext');
const { UA_PC } = require('../util');
const optIn = /[?&]__tvb_filter=1$/;
const redirects = new Set([301, 302, 303, 307, 308]);
const maxMatchBytes = 24 * 1024 * 1024;
const maxMatchSegment = 8 * 1024 * 1024;
const nonPublic = new BlockList();
for (const cidr of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3']) {
  const [ip, bits] = cidr.split('/');
  nonPublic.addSubnet(ip, Number(bits));
}
let active = 0;

function cdnRequest(url, range, signal) {
  return new Promise((resolve, reject) => {
    https.get(url, {
      agent: false, rejectUnauthorized: true, family: 4, autoSelectFamily: false, signal,
      headers: { 'User-Agent': UA_PC, Range: range },
      // Use the checked address for the connection, not a second DNS lookup.
      lookup(host, _options, done) {
        dns.lookup(host.replace(/\.?$/, '.'), { family: 4 }, (error, ip) => {
          if (error) return done(error);
          if (!isIPv4(ip) || nonPublic.check(ip)) return done(new Error('Non-public HLS CDN address'));
          done(null, ip, 4);
        });
      }
    }, res => {
      if (res.statusCode === 200 || res.statusCode === 206) {
        resolve({ status: res.statusCode, headers: new Headers(res.headers), body: Readable.toWeb(res) });
      } else {
        res.destroy();
        resolve({ status: res.statusCode });
      }
    }).on('error', reject);
  });
}

function segmentProbe(upstreamHeaders) {
  let requests = 64;
  return async (url, { headers: range, signal }) => {
    if (!requests || signal.aborted) return { status: 0 };
    requests--;
    const h = new Headers(upstreamHeaders);
    if (!h.has('user-agent')) h.set('user-agent', UA_PC);
    h.delete('host');
    h.delete('if-range');
    h.set('range', range.Range);
    const response = await fetch(url, { headers: h, signal, redirect: 'manual' });
    if (!redirects.has(response.status)) return response;
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location || !requests || signal.aborted) return { status: 0 };
    const next = new URL(location, url);
    if (next.protocol !== 'https:' || next.port || next.username || next.password ||
        !next.hostname.includes('.') || isIP(next.hostname.replace(/^\[|\]$/g, ''))) return { status: 0 };
    requests--;
    return cdnRequest(next, range.Range, signal);
  };
}

async function fullSegment(url, probe, limit, signal, consume) {
  if (limit <= 0 || signal.aborted) return null;
  const response = await probe(url, { headers: { Range: `bytes=0-${limit - 1}` }, signal });
  if (!response.body) return null;
  const reader = response.body.getReader();
  try {
    const encoding = response.headers.get('content-encoding');
    if (encoding && encoding !== 'identity') return null;
    const length = response.headers.get('content-length');
    let expected = length === null ? null : Number(length);
    if (response.status === 206) {
      // A matching prefix is not evidence that the rest of a fragment matches.
      const range = /^bytes 0-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '');
      if (!range || Number(range[1]) + 1 !== Number(range[2]) || (expected !== null && expected !== Number(range[2]))) return null;
      expected = Number(range[2]);
    } else if (response.status !== 200 || response.headers.has('content-range')) return null;
    if (expected !== null && (!Number.isSafeInteger(expected) || expected < 1 || expected > limit)) return null;
    let size = 0;
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) return !signal.aborted && size && (expected === null || size === expected) ? size : null;
      size += value.byteLength;
      if (size > limit || (expected !== null && size > expected)) return null;
      await consume(value);
    }
    return null;
  } finally { await reader.cancel(); }
}

async function matchTerminalSegments(reference, tail, base, probe, deadline) {
  let remaining = maxMatchBytes;
  async function digest(uri) {
    const hash = createHash('sha256');
    const signal = AbortSignal.any([deadline, AbortSignal.timeout(1500)]);
    const size = await fullSegment(new URL(uri, base), probe, Math.min(maxMatchSegment, remaining), signal, bytes => { hash.update(bytes); });
    if (!size) return null;
    remaining -= size;
    return hash.digest('hex');
  }
  try {
    for (let i = 0; i < reference.length; i++) {
      const known = await digest(reference[i]);
      if (!known || known !== await digest(tail[i])) return false;
    }
    return true;
  } catch { return false; }
}

async function filterResponse(body, base, res, headers, upstreamHeaders, ocr) {
  if (res.destroyed || active >= 2 || !/^#EXTINF:/m.test(body)) return body;
  const controller = new AbortController();
  const abort = () => controller.abort();
  res.once('close', abort);
  active++;
  try {
    const origin = new URL(base).origin;
    // Do not send upstream headers to another origin when probing a playlist.
    const sameOrigin = uri => {
      const url = new URL(uri, base);
      return url.origin === origin && !url.username && !url.password;
    };
    const probe = upstreamHeaders && body.split(/\r?\n/).every(line => {
      const uri = line.trim();
      return !uri || uri.startsWith('#') || sameOrigin(uri);
    }) && segmentProbe(upstreamHeaders);
    const matchTerminal = probe && ((reference, tail, signal) => matchTerminalSegments(reference, tail, base, probe, signal));
    const prepare = ocr && probe && ((fragments, boundaries, signal) => require('./hls-ocr').prepare({
      body, base, upstreamHeaders, fragments, boundaries, signal, onWait: ocr.onWait, uris: ocr.uris,
      download: (uri, limit, deadline, consume) => fullSegment(new URL(uri, base), probe, limit, deadline, consume)
    }));
    const result = await filterPlaylist(body, base, controller.signal, probe || null, 4000, matchTerminal, prepare);
    if (result?.report) {
      const { tag, ...report } = result.report;
      if (/^#EXT[A-Z0-9-]{0,32}$/.test(tag || '')) report.tag = tag;
      headers['X-TVB-HLS-Filter'] = JSON.stringify(report);
    }
    return result?.text || body;
  } catch {
    return body;
  } finally {
    active--;
    res.removeListener('close', abort);
  }
}

module.exports = { optIn, filterResponse };
