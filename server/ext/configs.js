'use strict';
// Mirrors the admin POST /<admin>/api/configs and /<admin>/api/configs/<id>/refresh in server/index.js
// (kept separate to avoid upstream conflicts; the admin path is secret, so the player page cannot call those).
const { db } = require('../db');
const config = require('../config');
const sites = require('../sites');

function hostOf(url) { try { return new URL(url).host; } catch { return url; } }

// Returns the repo id to select; a multi-repo config's first sub-repo is "<id>.0", as in config.listRepos.
async function addConfig({ name, url, content }) {
  url = String(url || '').trim();
  if (!url && !content) throw new Error('请填写配置地址或粘贴配置 JSON');
  const r = await config.loadUrl(url, { inline: content || null, force: true });
  const info = r.kind === 'multi' ? `多仓: ${r.urls.length} 个仓库` : `站点 ${r.cfg.sites.length} 个，解析 ${r.cfg.parses.length} 个`;
  const max = db.prepare('SELECT COALESCE(MAX(sort),0)+1 AS s FROM configs').get().s;
  const { lastInsertRowid } = db.prepare('INSERT INTO configs(name,url,content,enabled,sort,created) VALUES(?,?,?,?,?,?)')
    .run(String(name || '').trim() || hostOf(url) || '自定义配置', url, content || null, 1, max, Date.now());
  return { info, repo: String(lastInsertRowid) + (r.kind === 'multi' ? '.0' : '') };
}

function register({ route, json, readBody }) {
  route('POST', '/api/configs', async (req, res) => {
    try { json(res, { ok: true, ...(await addConfig(await readBody(req))) }); }
    catch (e) { json(res, { error: e.message }, 400); }
  }, { admin: true });
  // a multi-repo sub-repo id ("4.0") refreshes its config row (4)
  route('POST', '/api/configs/(\\d+)(?:\\.\\d+)?/refresh', async (req, res, u, q, m) => {
    const cur = db.prepare('SELECT * FROM configs WHERE id=?').get(Number(m[1]));
    if (!cur) return json(res, { error: '配置不存在' }, 404);
    try { await config.loadUrl(cur.url, { inline: cur.content || null, force: true }); config.clearCache(); sites.clearCache(); json(res, { ok: true }); }
    catch (e) { json(res, { error: e.message }, 400); }
  }, { admin: true });
}

module.exports = { register, addConfig };
