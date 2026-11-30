'use strict';
// Jar local-proxy URLs use 9978 (TVBox default), 9975 (forks) or the runtime's injected port; whole=true for playlists.
function toJp(text, whole = false) {
  const runtime = require('../sites').runtimeUrl();
  const ports = ['9978', '9975', (/:(\d+)$/.exec(runtime) || [])[1]].filter(Boolean).join('|');
  const re = new RegExp((whole ? '' : '^') + 'https?://(?:127\\.0\\.0\\.1|localhost):(?:' + ports + ')/', whole ? 'g' : '');
  return String(text).replace(re, '/jp/');
}

module.exports = { toJp };
