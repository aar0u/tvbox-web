'use strict';

const dns = require('node:dns');
const https = require('node:https');
const { BlockList, isIP, isIPv4 } = require('node:net');
const { Readable } = require('node:stream');
const filterPlaylist = require('../../public/ext');
const { UA_PC } = require('../util');
const optIn = /[?&]__tvb_filter=1$/;
const redirects = new Set([301, 302, 303, 307, 308]);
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
        resolve({ status: res.statusCode, body: Readable.toWeb(res) });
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

async function filterResponse(body, base, res, headers, upstreamHeaders) {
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
    const result = await filterPlaylist(body, base, controller.signal, probe || null, 4000);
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
