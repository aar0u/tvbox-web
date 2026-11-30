'use strict';
// Mirrors the admin POST /<admin>/api/configs in server/index.js (kept separate to avoid upstream conflicts).
const { db } = require('../db');
const config = require('../config');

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
}

module.exports = { register, addConfig };
