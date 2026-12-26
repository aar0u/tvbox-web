'use strict';
// Mirrors the admin POST /<admin>/api/configs/<id>/refresh in server/index.js
// (kept separate to avoid upstream conflicts; the admin path is secret, so the player page cannot call it).
const { db } = require('../db');
const config = require('../config');
const sites = require('../sites');

function register({ route, json }) {
  // a multi-repo sub-repo id ("4.0") refreshes its config row (4)
  route('POST', '/api/configs/(\\d+)(?:\\.\\d+)?/refresh', async (req, res, u, q, m) => {
    const cur = db.prepare('SELECT * FROM configs WHERE id=?').get(Number(m[1]));
    if (!cur) return json(res, { error: '配置不存在' }, 404);
    try { await config.loadUrl(cur.url, { inline: cur.content || null, force: true }); config.clearCache(); sites.clearCache(); json(res, { ok: true }); }
    catch (e) { json(res, { error: e.message }, 400); }
  }, { admin: true });
}

module.exports = { register };
