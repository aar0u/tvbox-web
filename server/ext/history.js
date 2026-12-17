'use strict';

const { db } = require('../db');

const histNorm = s => String(s || '').toLowerCase().replace(/[\s·・:：,，.。!！?？'"“”‘’()（）\[\]【】《》<>\-_—|\/\\]+/g, '').replace(/(国语|粤语|中字|高清|蓝光|hd|4k|1080p|完结)$/g, '');
function dedupe(uid) {
  const rows = db.prepare('SELECT site,vod_id,vod_name,vod_pic,ep_name,opening,duration,playback_rate FROM history WHERE user_id=? ORDER BY updated DESC').all(uid);
  const kept = new Map();
  const inheritPoster = db.prepare('UPDATE history SET vod_pic=? WHERE user_id=? AND site=? AND vod_id=?');
  const inheritOpening = db.prepare('UPDATE history SET opening=? WHERE user_id=? AND site=? AND vod_id=? AND opening IS NULL');
  const inheritRate = db.prepare('UPDATE history SET playback_rate=? WHERE user_id=? AND site=? AND vod_id=? AND playback_rate IS NULL');
  const del = db.prepare('DELETE FROM history WHERE user_id=? AND site=? AND vod_id=?');
  for (const row of rows) {
    const key = histNorm(row.vod_name) || row.site + '|' + row.vod_id;
    const current = kept.get(key);
    if (!current) { kept.set(key, row); continue; }
    if (!current.vod_pic && row.vod_pic && current.site.split('|', 1)[0] === row.site.split('|', 1)[0]) {
      inheritPoster.run(row.vod_pic, uid, current.site, current.vod_id);
      current.vod_pic = row.vod_pic;
    }
    let inheritedOpening = false, inheritedRate = false;
    if (current.duration > 0 && row.duration > 0 && Math.abs(current.duration - row.duration) <= 600) {
      if (current.opening == null && row.opening != null) {
        inheritOpening.run(row.opening, uid, current.site, current.vod_id);
        current.opening = row.opening;
        inheritedOpening = true;
      }
      if (current.playback_rate == null && row.playback_rate != null) {
        inheritRate.run(row.playback_rate, uid, current.site, current.vod_id);
        current.playback_rate = row.playback_rate;
        inheritedRate = true;
      }
    }
    del.run(uid, row.site, row.vod_id);
    console.log('[history] ' + JSON.stringify({
      event: 'dedupe', vod: current.vod_name, keptSite: current.site, keptEp: current.ep_name,
      dropSite: row.site, dropEp: row.ep_name, inheritedOpening, inheritedRate
    }));
  }
}

function save(uid, b) {
  const vodId = String(b.vod_id), flag = b.flag || '', epIndex = Number(b.ep_index || 0), epName = b.ep_name || '';
  const pos = Number(b.position || 0), dur = Number(b.duration || 0), rate = playbackRate(b.playback_rate);
  const prev = db.prepare('SELECT flag,ep_index,ep_name,position FROM history WHERE user_id=? AND site=? AND vod_id=?').get(uid, b.site, vodId);
  db.prepare(`INSERT INTO history(user_id,site,vod_id,vod_name,vod_pic,flag,ep_index,ep_name,position,duration,updated,playback_rate) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(user_id,site,vod_id) DO UPDATE SET vod_name=excluded.vod_name,vod_pic=COALESCE(NULLIF(excluded.vod_pic,''),history.vod_pic),flag=excluded.flag,ep_index=excluded.ep_index,
    ep_name=excluded.ep_name,position=excluded.position,duration=excluded.duration,updated=excluded.updated,playback_rate=COALESCE(excluded.playback_rate,history.playback_rate)`)
    .run(uid, b.site, vodId, b.vod_name || '', b.vod_pic || '', flag, epIndex, epName, pos, dur, Date.now(), rate);
  if (!prev) {
    console.log('[history] ' + JSON.stringify({ event: 'new', site: b.site, vod: b.vod_name || '', flag, ep: epName, pos: Math.round(pos), dur: Math.round(dur), rate }));
  } else if (prev.ep_name !== epName || prev.ep_index !== epIndex || prev.flag !== flag) {
    console.log('[history] ' + JSON.stringify({ event: 'switch', site: b.site, vod: b.vod_name || '', flag, fromEp: prev.ep_name, toEp: epName, fromPos: Math.round(prev.position), toPos: Math.round(pos), rate }));
  } else if (pos + 30 < prev.position) {
    console.log('[history] ' + JSON.stringify({ event: 'regress', site: b.site, vod: b.vod_name || '', ep: epName, fromPos: Math.round(prev.position), toPos: Math.round(pos) }));
  }
  dedupe(uid);
}

function migrate() {
  const columns = new Set(db.prepare('PRAGMA table_info(history)').all().map(c => c.name));
  if (!columns.has('playback_rate')) db.exec('ALTER TABLE history ADD COLUMN playback_rate REAL');
  if (!columns.has('opening')) db.exec('ALTER TABLE history ADD COLUMN opening REAL');
}

function playbackRate(rate) {
  return Number.isFinite(rate) && rate > 0 ? Math.min(5, Math.max(0.1, rate)) : null;
}

function playbackHints(source) {
  const hints = {};
  if (Number.isSafeInteger(source?.position) && source.position >= 0) hints.resumePosition = source.position / 1000;
  for (const skip of Array.isArray(source?.skips) ? source.skips : []) {
    if (skip?.type === 'opening' && skip.start === 0 && Number.isSafeInteger(skip.end) && skip.end > 0) {
      hints.autoOpening = Math.max(hints.autoOpening || 0, skip.end / 1000);
    }
  }
  return hints;
}

function register({ route, json, readBody }) {
  migrate();
  route('POST', '/api/history/poster', async (req, res, user) => {
    if (req.headers['content-type']?.split(';', 1)[0] !== 'application/json') return json(res, { error: '需要 JSON' }, 415);
    const b = await readBody(req);
    const pic = typeof b?.vod_pic === 'string' ? b.vod_pic.trim() : '';
    const title = typeof b?.vod_name === 'string' ? histNorm(b.vod_name) : '';
    if (typeof b?.site !== 'string' || !b.site || typeof b.vod_id !== 'string' || !b.vod_id ||
        !title || pic.length > 8192 || !/^(?:https?:\/\/|\/)/i.test(pic)) {
      return json(res, { error: '封面参数无效' }, 400);
    }
    const url = URL.parse(pic, 'https://tvbox.invalid');
    if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) return json(res, { error: '封面地址无效' }, 400);
    const key = [user.id, b.site, b.vod_id];
    const row = db.prepare('SELECT vod_name FROM history WHERE user_id=? AND site=? AND vod_id=?').get(...key);
    if (!row || histNorm(row.vod_name) !== title) return json(res, { error: '观看历史不存在' }, 404);
    db.prepare('UPDATE history SET vod_pic=? WHERE user_id=? AND site=? AND vod_id=? AND vod_pic IS NOT ?').run(pic, ...key, pic);
    return json(res, { ok: true });
  });
}

module.exports = { dedupe, save, migrate, playbackRate, playbackHints, register };
