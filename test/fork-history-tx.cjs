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
    const { receiveHistory } = require('../server/ext/fongmi');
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

    // force + a target that throws mid-batch: the delete and the partial writes roll back together
    const boom = { key: 's@@@b', createTime: now + 1, get vodName() { throw new Error('boom'); } };
    await assert.rejects(receiveHistory([{ key: 's@@@c', createTime: now + 1 }, boom], cfg, true), /boom/);
    assert.deepEqual(rows().map((r) => r.vod_id), ['a']);
    assert.equal(db.isTransaction ?? false, false);
    console.log('ok failing batch rolled back (force delete undone, no partial rows, no open transaction)');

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

    // unknown config URL: added first (as FongMi does); unloadable or loopback ones fail and add nothing
    const nConfigs = () => db.prepare('SELECT COUNT(*) n FROM configs').get().n;
    const c0 = nConfigs();
    await assert.rejects(receiveHistory([], { url: 'http://other.invalid/' }, false), /无法添加/);
    await assert.rejects(receiveHistory([], { url: 'http://127.0.0.1:1/cfg' }, false), /config\.url/);
    assert.equal(nConfigs(), c0, 'a failed sync added a config');
    console.log('ok unloadable / loopback config urls rejected, nothing added');

    // force paths live here, not over HTTP against real history; the fake peer must be non-loopback
    const http = require('node:http');
    const host = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
    if (!host) { console.log('skip force/peer checks: no non-loopback IPv4'); }
    else {
      const { onSync } = require('../server/ext/fongmi');
      // fake FongMi peer; GET /cfg also serves a TVBox config for the auto-add check
      const pushed = JSON.stringify({ sites: [{ key: 's2', name: 's2', type: 1, api: 'https://example.invalid/api2' }] });
      const peer = await new Promise((done) => {
        const s = http.createServer((req, res) => {
          req.resume();
          if (req.url.startsWith('/cfg')) return res.end(pushed);
          if (req.url.startsWith('/secret')) return res.end('SECRET-BODY-not-a-config');
          if (req.url.startsWith('/redir')) { res.writeHead(302, { Location: 'http://127.0.0.1:1/cfg' }); return res.end(); }
          s.hits.push(req.url); res.end('OK');
        });
        s.hits = []; s.listen(0, host, () => done(s));
      });
      const device = JSON.stringify({ ip: `http://${host}:${peer.address().port}` });
      const before = rows().length;
      const sync = (q) => onSync(new URLSearchParams(q));
      try {
        await sync({ type: 'history', mode: '2', force: 'true', device, config: JSON.stringify(cfg) });
        assert.deepEqual(peer.hits, ['/action?do=sync&mode=0&type=history&force=true']);
        assert.equal(rows().length, before, 'mode=2 changed local history');
        console.log('ok mode=2 force: forwarded to the peer, local history untouched');

        await assert.rejects(sync({ type: 'history', mode: '0', force: 'true', device, config: JSON.stringify(cfg), targets: '{"x":1}' }), /数组/);
        assert.equal(peer.hits.length, 1, 'sent to the peer for a rejected request');
        assert.equal(rows().length, before, 'rejected request changed local history');
        console.log('ok rejected force request: nothing sent, nothing deleted');

        const newUrl = `http://${host}:${peer.address().port}/cfg/`;
        const c1 = nConfigs();
        await Promise.all([1, 2].map(() => receiveHistory([{ key: 's2@@@z', vodRemarks: 'p', createTime: Date.now() }], { url: newUrl, name: '电视配置' }, false)));
        assert.equal(nConfigs(), c1 + 1, 'unknown config not added exactly once');
        const nc = db.prepare('SELECT id, name, url FROM configs ORDER BY id DESC').get();
        assert.equal(nc.name, '电视配置'); assert.equal(db.prepare("SELECT site FROM history WHERE vod_id='z'").get().site, nc.id + '|s2');
        console.log('ok unknown config URL added once (concurrent syncs) and used for the rows');

        // an unauthenticated caller must not reach loopback via redirect, nor read a fetched body via the error
        const base = `http://${host}:${peer.address().port}`;
        const c2 = nConfigs();
        await assert.rejects(receiveHistory([], { url: base + '/redir' }, false), (e) => /无法添加/.test(e.message) && !/127\.0\.0\.1/.test(e.message));
        await assert.rejects(receiveHistory([], { url: base + '/secret' }, false), (e) => /无法添加/.test(e.message) && !/SECRET/.test(e.message));
        assert.equal(nConfigs(), c2, 'a rejected config was added');
        console.log('ok config redirects to loopback refused; fetched body never echoed; nothing added');
      } finally { peer.close(); }
    }
    console.log('fork history tx checks passed');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().then(() => process.exit(0), (e) => { console.error('FAIL', e.message); process.exit(1); });
