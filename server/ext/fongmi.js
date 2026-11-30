'use strict';
// FongMi local-server subset (GET /device, POST /action?do=sync&type=history) per FongMi Action.java; see AGENTS.md.
const http = require('node:http');
const crypto = require('node:crypto');
const { db, getSetting, setSetting } = require('../db');
const config = require('../config');

const SYMBOL = '@@@';

function syncUser() {
  const name = process.env.FONGMI_USER;
  const row = name ? db.prepare('SELECT id FROM users WHERE username=?').get(name)
    : db.prepare('SELECT id FROM users WHERE is_admin=1 ORDER BY id LIMIT 1').get();
  if (!row) throw new Error('同步用户不存在: ' + (name || 'admin'));
  return row.id;
}

const normUrl = u => String(u || '').trim().replace(/\/+$/, '');
const creating = new Map(); // url -> pending add, so concurrent syncs add a config once

// upstream httpFetch follows redirects, so host-check every hop first. tradeoff: best effort (TOCTOU).
async function checkRedirects(url) {
  let u = url;
  for (let hop = 0; hop < 5; hop++) {
    const res = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
    res.body?.cancel().catch(() => {});
    const loc = res.status >= 300 && res.status < 400 && res.headers.get('location');
    if (!loc) return;
    u = remoteUrl(new URL(loc, u).href, 'config.url 重定向').href;
  }
  throw new Error('too many redirects');
}

async function repoFor(cfg) {
  const url = normUrl(cfg && cfg.url);
  if (!url) throw new Error('FongMi 配置地址为空');
  const find = async () => (await config.listRepos()).find(r => normUrl(r.url) === url);
  let repo = await find();
  if (repo) return repo;
  remoteUrl(url, 'config.url');
  if (!creating.has(url)) {
    creating.set(url, checkRedirects(url)
      .then(() => require('./configs').addConfig({ name: cfg.name || '', url }))
      .then(() => console.log('[fongmi] added config from sync:', url))
      .finally(() => creating.delete(url)));
  }
  // Details only in the log: config parse errors quote the fetched body.
  try { await creating.get(url); }
  catch (e) { console.error('[fongmi] adding config from sync failed:', url, e.message); throw new Error('未找到该配置，且无法添加: ' + url); }
  repo = await find();
  if (!repo) throw new Error('已添加配置但未找到同地址的仓库: ' + url); // e.g. a multi-repo URL
  return repo;
}

function toFongmi(row, repoId, cid) {
  const siteKey = row.site.slice(repoId.length + 1);
  // Omitted fields keep FongMi's History() defaults; C.TIME_UNSET would not survive JS numbers.
  return {
    key: [siteKey, row.vod_id, cid].join(SYMBOL), vodName: row.vod_name, vodPic: row.vod_pic, vodFlag: row.flag,
    vodRemarks: row.ep_name, episodeUrl: '', createTime: row.updated,
    position: Math.round(row.position * 1000), duration: Math.round(row.duration * 1000), cid,
  };
}

// Unauthenticated callers choose these URLs: refuse loopback, link-local and metadata hosts (literal check, no DNS).
function remoteUrl(raw, label) {
  let u;
  try { u = new URL(normUrl(raw)); } catch { throw new Error(label + ' 无效'); }
  const h = u.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) throw new Error(label + ' 只支持 http(s)');
  if (h === 'localhost' || h.endsWith('.localhost') || /^127\./.test(h) || /^169\.254\./.test(h) || h === '0.0.0.0'
      || h === '100.100.100.200' || h === '::' || h === '::1' || /^fe[89ab][0-9a-f]:/.test(h) || h.startsWith('::ffff:')
      || /^::[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(h) || h.startsWith('64:ff9b:') || h === 'fd00:ec2::254') {
    throw new Error(label + ' 不能是本机、链路本地或云元数据地址');
  }
  return u;
}
const peerBase = (ip) => remoteUrl(ip, 'device.ip').origin;

async function readSmall(res, max = 64) {
  const reader = res.body.getReader(), chunks = []; let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); n += value.length;
    if (n > max) { await reader.cancel(); break; }
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function sendHistory(device, cfg, force) {
  const base = peerBase(device.ip);
  const repo = await repoFor(cfg), uid = syncUser();
  const rows = db.prepare('SELECT * FROM history WHERE user_id=? AND site LIKE ? ORDER BY updated DESC').all(uid, repo.id + '|%');
  const body = new URLSearchParams({ config: JSON.stringify(cfg), targets: JSON.stringify(rows.map(r => toFongmi(r, repo.id, Number(cfg.id) || 0))) });
  // No redirects (would bypass peerBase) and one error for every cause (no port scanning through us).
  let ok = false;
  try {
    const res = await fetch(base + '/action?do=sync&mode=0&type=history' + (force ? '&force=true' : ''),
      { method: 'POST', body, redirect: 'manual', signal: AbortSignal.timeout(10000) });
    ok = res.status === 200 && (await readSmall(res)) === 'OK';
  } catch { /* reported below */ }
  if (!ok) throw new Error('同步发送失败：对端不可达或未回复 OK');
}

// FongMi History.sync merge rule; the SQL mirrors POST /api/history in server/index.js.
async function receiveHistory(targets, cfg, force) {
  const repo = await repoFor(cfg), uid = syncUser();
  const get = db.prepare('SELECT updated FROM history WHERE user_id=? AND site=? AND vod_id=?');
  const put = db.prepare(`INSERT INTO history(user_id,site,vod_id,vod_name,vod_pic,flag,ep_index,ep_name,position,duration,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(user_id,site,vod_id) DO UPDATE SET vod_name=excluded.vod_name,vod_pic=excluded.vod_pic,flag=excluded.flag,ep_index=excluded.ep_index,
    ep_name=excluded.ep_name,position=excluded.position,duration=excluded.duration,updated=excluded.updated`);
  const sec = v => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n / 1000 : 0; }; // C.TIME_UNSET -> 0
  let n = 0;
  db.exec('BEGIN');
  try {
    if (force) db.prepare('DELETE FROM history WHERE user_id=? AND site LIKE ?').run(uid, repo.id + '|%');
    for (const h of targets) {
      if (!h || typeof h !== 'object') continue;
      const [siteKey, vodId] = String(h.key || '').split(SYMBOL);
      if (!siteKey || !vodId) continue;
      const c = Number(h.createTime), created = Number.isSafeInteger(c) && c > 0 ? c : Date.now(); // Infinity would pin the row
      const site = repo.id + '|' + siteKey;
      const cur = get.get(uid, site, vodId);
      if (cur && cur.updated >= created) continue;
      put.run(uid, site, vodId, String(h.vodName || ''), String(h.vodPic || ''), String(h.vodFlag || ''), 0, String(h.vodRemarks || ''), sec(h.position), sec(h.duration), created);
      n++;
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* SQLite may have rolled back already */ }
    throw e;
  }
  return n;
}

async function onSync(p) {
  const type = p.get('type'), mode = p.get('mode') || '0', force = p.get('force') === 'true';
  if (type !== 'history') throw new Error('仅支持 type=history');
  const cfg = JSON.parse(p.get('config') || '{}');
  const send = p.get('device') && (mode === '0' || mode === '2'), receive = mode === '0' || mode === '1';
  // Validate before sending: a rejected request must not reach the peer (possibly with force).
  const targets = receive ? JSON.parse(p.get('targets') || '[]') : null;
  if (receive && !Array.isArray(targets)) throw new Error('targets 必须是数组');
  if (send || receive) await repoFor(cfg);
  if (send) await sendHistory(JSON.parse(p.get('device')), cfg, force);
  if (receive) console.log('[fongmi] received history:', await receiveHistory(targets, cfg, force));
}

function deviceJson(req) {
  let uuid = getSetting('fongmi_uuid');
  if (!uuid) { uuid = crypto.randomUUID(); setSetting('fongmi_uuid', uuid); }
  // ip = the Host the caller used, so it stays reachable behind port mapping; type 1 = sync peer, not cast target.
  return { uuid, name: 'TVBox Web', ip: 'http://' + req.headers.host, type: 1 };
}

async function readForm(req) {
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > 8 * 1024 * 1024) throw new Error('body too large'); chunks.push(c); }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

const isLoopback = a => a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
const text = (res, code, s) => { res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(s); };

function start({ jarProxy }) {
  const port = Number(process.env.FONGMI_PORT ?? 9978);
  if (!port) return;
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x'); // inside try: "//[" throws
      if (isLoopback(req.socket.remoteAddress)) {
        // jars hard-code 127.0.0.1:9978/proxy, and follow the /jp/ links jarProxy writes
        if (url.pathname.startsWith('/proxy')) return jarProxy(req, res, url.pathname.slice(1) + url.search);
        if (url.pathname.startsWith('/jp/')) return jarProxy(req, res, url.pathname.slice(4) + url.search);
      }
      if (req.method === 'GET' && url.pathname === '/device') return text(res, 200, JSON.stringify(deviceJson(req)));
      if (url.pathname === '/action') {
        const p = new URLSearchParams(url.search); // FongMi reads query and form params alike
        if (req.method === 'POST') for (const [k, v] of await readForm(req)) p.set(k, v);
        if (p.get('do') === 'sync') await onSync(p);
        return text(res, 200, 'OK');
      }
      text(res, 404, 'Not found');
    } catch (e) {
      console.error('[fongmi]', e.message);
      if (!res.headersSent) text(res, 500, e.message);
    }
  });
  server.on('error', e => console.error(`[fongmi] port ${port} unavailable (${e.code}); FongMi-compatible API disabled`));
  server.listen(port, () => console.log(`FongMi-compatible API on :${port}`));
}

module.exports = { start, toFongmi, receiveHistory, onSync };
