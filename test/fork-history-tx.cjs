// node test/fork-history-tx.cjs: FongMi sync in-process on a throwaway DB, incl. paths HTTP cannot reach; see AGENTS.md.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tvbox-fork-tx-'));
process.env.DATA_DIR = tmp; // must be set before server/db.js loads
delete process.env.FONGMI_USER;

(async () => {
  try {
    const { db } = require('../server/db');
    const { migrate, dedupe, save, register: registerHistory } = require('../server/ext/history');
    migrate();
    const { onSync, receiveHistory, register } = require('../server/ext/fongmi');
    const URL_ = 'http://fork-test.invalid/tv';
    db.prepare('INSERT INTO users(username,pw,is_admin,created) VALUES(?,?,1,?)').run('admin', 'x', Date.now());
    const cid = db.prepare('INSERT INTO configs(name,url,content,enabled,sort,created) VALUES(?,?,?,1,1,?)')
      .run('t', URL_, JSON.stringify({ sites: [{ key: 's', name: 's', type: 1, api: 'https://example.invalid/api' }] }), Date.now()).lastInsertRowid;
    const cfg = { url: URL_ };
    const rows = () => db.prepare('SELECT vod_id, ep_name, updated FROM history ORDER BY vod_id').all();
    const now = Date.now();

    assert.equal(await receiveHistory([{ key: 's@@@a', vodRemarks: 'e1', createTime: now }], cfg, false), 1);
    assert.equal(rows()[0].vod_id, 'a');
    assert.equal(db.prepare('SELECT site FROM history').get().site, cid + '|s');
    console.log('ok receive maps key to <configId>|site');

    const pull = (config) => onSync(new URLSearchParams({ type: 'history', mode: '2', device: '{', force: 'true', config: JSON.stringify(config) }));
    const exported = await pull(cfg);
    assert.deepEqual(exported.config, cfg);
    assert.deepEqual(exported.targets.map((r) => [r.key, r.vodRemarks]), [['s@@@a@@@0', 'e1']]);
    const unknown = { url: 'http://unknown.invalid/' };
    assert.deepEqual(await pull(unknown), { config: unknown, targets: [] });
    assert.equal((await pull({ type: 0 })).config.url, URL_);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM configs').get().n, 1);
    assert.deepEqual(rows().map((r) => r.vod_id), ['a']);
    console.log('ok mode=2 ignores device and force and exports without writing');

    const titleRows = db.prepare('SELECT site,opening,playback_rate FROM history WHERE vod_name=? ORDER BY updated DESC');
    for (const [opening, duration, expected, expectedRate] of [
      [undefined, 6600000, 30000, 1.5], [0, 7200000, 0, 1.5], [-1, 7200000, -1, 1.5],
      [undefined, 90000, undefined, null], [undefined, 0, undefined, null],
    ]) {
      const title = `Opening ${opening} ${duration}`;
      await receiveHistory([
        { key: 's@@@opening-old', vodName: title, createTime: now, opening: 30000, duration: 7200000 },
        { key: 'fallback@@@opening-new', vodName: title, createTime: now + 1, opening, duration },
      ], cfg, false);
      db.prepare('UPDATE history SET playback_rate=1.5 WHERE vod_id=?').run('opening-old');
      dedupe(1);
      assert.deepEqual(titleRows.all(title).map(r => [r.site, r.opening, r.playback_rate]),
        [[cid + '|fallback', expected > 0 ? expected / 1000 : expected ?? null, expectedRate]]);
      assert.equal((await pull(cfg)).targets.find(r => r.vodName === title).opening, expected);
      db.prepare('DELETE FROM history WHERE vod_name=?').run(title);
    }

    // skip marks set in the web player reach FongMi, survive saves that carry none, and come back from it
    const mark = { site: cid + '|s', vod_id: 'marks', vod_name: 'Marks', duration: 1200 };
    save(1, { ...mark, opening: 90, ending: 100.5 });
    save(1, mark);
    const marks = async () => (({ opening, ending }) => [opening, ending])((await pull(cfg)).targets.find(r => r.vodName === 'Marks'));
    assert.deepEqual(await marks(), [90000, 100500]);
    save(1, { ...mark, ending: -1 });
    assert.deepEqual(await marks(), [90000, -1]);
    await receiveHistory([{ key: 's@@@marks', vodName: 'Marks', createTime: Date.now() + 1000, opening: -1, ending: 60000 }], cfg, false);
    assert.deepEqual(await marks(), [-1, 60000]);
    db.prepare("DELETE FROM history WHERE vod_id='marks'").run();
    console.log('ok skip marks round-trip');

    // the speed reaches FongMi and comes back
    save(1, { ...mark, playback_rate: 2 });
    const sent = (await pull(cfg)).targets.find(r => r.vodName === 'Marks');
    assert.equal(sent.speed, 2);
    await receiveHistory([{ ...sent, speed: 1.5, createTime: sent.createTime + 1 }], cfg, false);
    assert.equal(db.prepare("SELECT playback_rate FROM history WHERE vod_id='marks'").get().playback_rate, 1.5);
    db.prepare("DELETE FROM history WHERE vod_id='marks'").run();
    console.log('ok playback speed round-trip');

    // force + a target that throws mid-batch: the delete and the partial writes roll back together
    const boom = { key: 's@@@b', createTime: now + 1, get vodName() { throw new Error('boom'); } };
    await assert.rejects(receiveHistory([{ key: 's@@@c', createTime: now + 1 }, boom], cfg, true), /boom/);
    assert.deepEqual(rows().map((r) => r.vod_id), ['a']);
    assert.equal(db.isTransaction ?? false, false);
    console.log('ok failing batch rolled back (force delete undone, no partial rows, no open transaction)');

    // a forced replace keeps the episode index, which FongMi rows do not carry
    db.prepare("UPDATE history SET vod_name='A', ep_index=4 WHERE vod_id='a'").run();
    const local = () => db.prepare('SELECT ep_index FROM history').all().map((r) => r.ep_index);
    await receiveHistory([{ key: 's@@@a', vodName: 'A', vodRemarks: 'e1', createTime: now }], cfg, true);
    assert.deepEqual(local(), [4]);
    await receiveHistory([{ key: 't@@@other', vodName: 'A', vodRemarks: 'e2', createTime: now }], cfg, true);
    assert.deepEqual(local(), [0]); // same title elsewhere, different episode
    await receiveHistory([{ key: 's@@@a', vodName: 'A', vodRemarks: 'e1', createTime: now }], cfg, true);
    console.log('ok forced replace keeps the episode index');

    // non-finite createTime must not pin a row forever
    assert.equal(await receiveHistory([{ key: 's@@@d', createTime: Infinity }], cfg, false), 1);
    const d = db.prepare("SELECT updated FROM history WHERE vod_id='d'").get().updated;
    assert.ok(Number.isSafeInteger(d) && Math.abs(d - Date.now()) < 60000, 'Infinity stored as ' + d);
    assert.equal(await receiveHistory([{ key: 's@@@d', vodRemarks: 'newer', createTime: Date.now() + 1000 }], cfg, false), 1);
    console.log('ok non-finite createTime treated as now, row still updatable');

    // older incoming row loses; null / malformed entries are skipped
    assert.equal(await receiveHistory([null, 'x', { key: 'nokey' }, { key: 's@@@a', vodRemarks: 'old', createTime: 1 }], cfg, false), 0);
    assert.equal(rows().find((r) => r.vod_id === 'a').ep_name, 'e1');
    console.log('ok merge rule and malformed entries');

    // unknown config URL: a row is inserted without fetching (FongMi Config.find), so a dead config still receives
    const nConfigs = () => db.prepare('SELECT COUNT(*) n FROM configs').get().n;
    const siteOf = (id) => db.prepare('SELECT site FROM history WHERE vod_id=?').get(id).site;
    const c0 = nConfigs();
    await Promise.all([1, 2].map(() => receiveHistory([{ key: 'gone@@@y', createTime: Date.now() }], { url: 'http://other.invalid/', name: '电视配置' }, false)));
    assert.equal(nConfigs(), c0 + 1, 'unknown config not added exactly once');
    const nc = db.prepare('SELECT id, name, url FROM configs ORDER BY id DESC').get();
    assert.deepEqual([nc.name, nc.url, siteOf('y')], ['电视配置', 'http://other.invalid', nc.id + '|gone']);
    await assert.rejects(receiveHistory([], { url: 'http://127.0.0.1:1/cfg' }, false), /config\.url/);
    assert.equal(nConfigs(), c0 + 1, 'a loopback config url was added');
    console.log('ok unknown dead config added once and received; loopback refused');

    // a multi-repo child matches its parent's cached copy as "<id>.<i>"
    const mid = db.prepare('INSERT INTO configs(name,url,content,enabled,sort,created) VALUES(?,?,?,1,9,?)')
      .run('m', 'http://multi.invalid/', JSON.stringify({ urls: [{ name: 'a', url: 'http://child.invalid/a' }, { name: 'b', url: 'http://child.invalid/b/' }] }), Date.now()).lastInsertRowid;
    const c1 = nConfigs();
    await receiveHistory([{ key: 's@@@m1', createTime: Date.now() }], { url: 'http://child.invalid/b' }, false);
    assert.equal(siteOf('m1'), mid + '.1|s'); assert.equal(nConfigs(), c1, 'multi-repo child added as a new config');
    console.log('ok multi-repo child maps to <id>.<i>');

    let updateActive;
    register({
      route(method, name, handler) {
        assert.deepEqual([method, name], ['POST', '/api/history/active-config']);
        updateActive = handler;
      },
      json: (_, body, status = 200) => ({ body, status }), readBody: async body => body,
    });
    const selection = { repo: `${mid}.1`, headers: { 'content-type': 'application/json' } };
    assert.equal((await updateActive({ ...selection, headers: {} }, {}, { id: 1 })).status, 415);
    assert.equal((await updateActive(selection, {}, { id: 2 })).status, 200);
    await assert.rejects(pull({ type: 0 }), /请先在 TVBox Web 选择当前点播配置/);
    assert.equal((await updateActive(selection, {}, { id: 1 })).status, 200);
    const active = await pull({ type: 0 });
    assert.deepEqual(active.config, { url: 'http://child.invalid/b', type: 0, name: 'b' });
    assert.deepEqual(active.targets.map(row => row.key), ['s@@@m1@@@0']);
    assert.equal((await pull(cfg)).config.url, URL_);
    console.log('ok URL-less export follows the sync account’s selection, without changing explicit exports');

    // force paths live here, not over HTTP against real history; the fake peer must be non-loopback
    const http = require('node:http');
    const host = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
    if (!host) { console.log('skip force/peer checks: no non-loopback IPv4'); }
    else {
      // fake FongMi peer; every request is recorded, so a sync that fetched its config would show up
      const peer = await new Promise((done) => {
        const s = http.createServer((req, res) => { req.resume(); s.hits.push(req.url); res.end('OK'); });
        s.hits = []; s.listen(0, host, () => done(s));
      });
      const device = JSON.stringify({ ip: `http://${host}:${peer.address().port}` });
      const before = rows().length;
      const sync = (q) => onSync(new URLSearchParams(q));
      try {
        await sync({ type: 'history', mode: '0', force: 'true', device, config: JSON.stringify({ url: 'http://force-test.invalid/' }) });
        assert.deepEqual(peer.hits, ['/action?do=sync&mode=0&type=history&force=true']);
        assert.equal(rows().length, before, 'mode=0 changed history for other configs');
        console.log('ok mode=0 force: forwarded to the peer, unrelated history untouched');

        await assert.rejects(sync({ type: 'history', mode: '0', force: 'true', device, config: JSON.stringify(cfg), targets: '{"x":1}' }), /数组/);
        assert.equal(peer.hits.length, 1, 'sent to the peer for a rejected request');
        assert.equal(rows().length, before, 'rejected request changed local history');
        console.log('ok rejected force request: nothing sent, nothing deleted');

        await receiveHistory([{ key: 's2@@@z', createTime: Date.now() }], { url: `http://${host}:${peer.address().port}/cfg/` }, false);
        assert.equal(peer.hits.length, 1, 'receiving for an unknown config fetched it');
        console.log('ok unknown config: no network request at sync');
      } finally { peer.close(); }
    }
    const show = { site: cid + '|s', vod_id: 'poster', vod_name: 'Poster title', vod_pic: '/old.jpg', ep_name: 'e3', position: 32, duration: 120 };
    save(1, show);
    const posterRow = () => db.prepare('SELECT * FROM history WHERE user_id=1 AND vod_id=?').get(show.vod_id);
    const beforePoster = posterRow();
    let postPoster;
    registerHistory({ route(method, path, handler, options) {
      assert.equal(method, 'POST'); assert.equal(path, '/api/history/poster'); assert.equal(options?.public, undefined);
      postPoster = handler;
    }, json: (_, body, status = 200) => ({ body, status }), readBody: async req => req.body });
    const post = (body, uid = 1, contentType = 'application/json') => postPoster({ headers: { 'content-type': contentType }, body }, {}, { id: uid });
    const repair = { ...show, vod_pic: 'https://fixture.invalid/new.jpg' };
    assert.equal((await post(repair, 2)).status, 404);
    assert.equal((await post({ ...repair, vod_name: 'Wrong title' })).status, 404);
    assert.equal((await post({ ...repair, vod_pic: 'javascript:invalid' })).status, 400);
    assert.equal((await post(repair, 1, 'text/plain')).status, 415);
    assert.deepEqual(posterRow(), beforePoster);
    assert.equal((await post(repair)).status, 200);
    assert.deepEqual({ ...posterRow() }, { ...beforePoster, vod_pic: repair.vod_pic });
    save(1, { ...show, vod_pic: '', position: 42 });
    assert.equal(posterRow().vod_pic, repair.vod_pic);
    await receiveHistory([{ key: 's@@@poster', vodName: show.vod_name, vodRemarks: 'e4', createTime: Date.now() + 1000 }], cfg, false);
    assert.equal(posterRow().vod_pic, repair.vod_pic);
    db.prepare('UPDATE history SET updated=? WHERE user_id=1 AND vod_id=?').run(Date.now() - 1000, show.vod_id);
    save(1, { ...show, site: cid + '|alternate', vod_id: 'poster-alt', vod_pic: '', position: 55 });
    assert.equal(posterRow(), undefined);
    const switched = db.prepare('SELECT vod_pic,position FROM history WHERE user_id=1 AND vod_id=?').get('poster-alt');
    assert.deepEqual({ ...switched }, { vod_pic: repair.vod_pic, position: 55 });
    console.log('ok poster repair preserves playback state and survives empty covers on sync and source switch');
    console.log('fork history tx checks passed');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().then(() => process.exit(0), (e) => { console.error('FAIL', e.message); process.exit(1); });
