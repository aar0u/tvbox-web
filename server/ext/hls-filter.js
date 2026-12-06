'use strict';

const filterPlaylist = require('../../public/ext');
const { UA_PC } = require('../util');
const optIn = /[?&]__tvb_filter=1$/;
let active = 0;

async function filterResponse(body, base, res, headers, upstreamHeaders) {
  if (res.destroyed || active >= 2 || !/^#EXTINF:/m.test(body)) return body;
  const controller = new AbortController();
  const abort = () => controller.abort();
  res.once('close', abort);
  active++;
  try {
    const origin = new URL(base).origin;
    // Leave mixed-origin probing to the browser rather than sending upstream headers to another origin.
    const sameOrigin = uri => {
      const url = new URL(uri, base);
      return url.origin === origin && !url.username && !url.password;
    };
    const probe = upstreamHeaders && body.split(/\r?\n/).every(line => {
      const uri = line.trim();
      return !uri || uri.startsWith('#') || sameOrigin(uri);
    }) && ((url, { headers: range, signal }) => {
      const h = new Headers(upstreamHeaders);
      if (!h.has('user-agent')) h.set('user-agent', UA_PC);
      h.delete('host');
      h.delete('if-range');
      h.set('range', range.Range);
      return fetch(url, { headers: h, signal, redirect: 'error' });
    });
    const result = await filterPlaylist(body, base, controller.signal, probe || null);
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
