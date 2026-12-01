// node test/fork-sync.mjs <web base> <fongmi base> <admin password> [config url]: FongMi sync over HTTP; see AGENTS.md.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';

const [WEB, FM, PW, CFG_URL = 'http://www.饭太硬.net/tv'] = process.argv.slice(2);
const USER = process.env.ADMIN_USER || 'admin';
const RELAY_HOST = process.env.RELAY_HOST || Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
const CFG = JSON.stringify({ id: 7, type: 0, url: CFG_URL });
const KEY = 'fork_test_site@@@/vod/fork-test.html@@@7';
let cookie = '';
async function api(p, opt = {}) {
  const r = await fetch(WEB + p, { method: opt.method || 'GET', headers: { 'Content-Type': 'application/json', cookie }, body: opt.body && JSON.stringify(opt.body) });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  return r.json();
}
const sync = (q, o) => fetch(`${FM}/action?do=sync&type=history&${q}`, { method: 'POST', body: new URLSearchParams(o) }).then(async (r) => [r.status, await r.text()]);
const row = () => api('/api/history').then((j) => j.list.find((h) => h.vod_id === '/vod/fork-test.html'));
const relay = (reply) => new Promise((done) => {
  const s = http.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { s.got = { url: req.url, body: new URLSearchParams(b) }; res.end(reply); }); });
  s.listen(0, '0.0.0.0', () => done(s));
});
const peer = (s) => JSON.stringify({ ip: `http://${RELAY_HOST}:${s.address().port}` });

// 9978 needs no login: check ours works before writing anything we could not read back
const login = await api('/api/login', { method: 'POST', body: { username: USER, password: PW } });
assert.ok(login.user || login.ok, 'login failed: ' + JSON.stringify(login));
assert.ok(Array.isArray((await api('/api/history')).list), 'cannot read history after login');
try {
  const dev = JSON.parse(await (await fetch(FM + '/device')).text());
  assert.equal(dev.type, 1); assert.match(dev.ip, /^http:\/\//);
  console.log('ok /device', dev.ip);

  // unknown config URLs add a row (fork-history-tx.cjs covers that offline, so nothing is left here)
  let [code, msg] = await sync('mode=1', { config: JSON.stringify({ url: 'http://127.0.0.1:9966/cfg' }), targets: '[]' });
  assert.equal(code, 500); assert.match(msg, /config\.url/);
  console.log('ok loopback config url rejected');

  const now = Date.now();
  const target = { key: KEY, vodName: 'fork 同步测试', vodPic: '', vodFlag: '线路A', vodRemarks: '第03集', episodeUrl: 'u3', createTime: now, position: 754000, duration: 1440000, opening: -9223372036854775807 };
  assert.deepEqual(await sync('mode=1', { config: CFG, targets: JSON.stringify([null, target]) }), [200, 'OK']);
  let h = await row();
  assert.ok(h, `received row missing: is FONGMI_USER on the server a user other than ${USER}? (the test row then sits in that user's history)`);
  assert.match(h.site, /\|fork_test_site$/); assert.equal(h.position, 754); assert.equal(h.duration, 1440); assert.equal(h.ep_name, '第03集'); assert.equal(h.flag, '线路A');
  console.log('ok receive (ms -> s, null entries skipped)');

  assert.deepEqual(await sync('mode=0', { config: CFG, targets: JSON.stringify([{ ...target, vodRemarks: '第01集', createTime: 1000 }]) }), [200, 'OK']);
  assert.equal((await row()).ep_name, '第03集');
  console.log('ok older record ignored');

  const ok = await relay('OK');
  [code, msg] = await sync('mode=2', { device: peer(ok), config: CFG });
  assert.equal(code, 200);
  const direct = JSON.parse(msg);
  assert.deepEqual(direct.config, JSON.parse(CFG));
  assert.ok(direct.targets.some((x) => x.key === KEY));
  assert.equal(ok.got, undefined, 'direct export called the peer');
  console.log('ok mode=2 returns history directly even with device');

  assert.deepEqual(await sync('mode=0', { device: peer(ok), config: CFG }), [200, 'OK']);
  ok.close();
  assert.equal(ok.got.url, '/action?do=sync&mode=0&type=history');
  const t = JSON.parse(ok.got.body.get('targets')).find((x) => x.key === KEY);
  assert.ok(t, 'sent targets missing the row');
  assert.equal(t.position, 754000); assert.equal(t.vodRemarks, '第03集'); assert.ok(!('speed' in t) && !('opening' in t));
  console.log('ok send (s -> ms, FongMi defaults left out)');

  const bad = await relay('secret-body');
  [code, msg] = await sync('mode=0', { device: peer(bad), config: CFG });
  bad.close();
  assert.equal(code, 500); assert.ok(!msg.includes('secret-body'), 'peer body echoed');
  console.log('ok non-OK peer reported without echoing its body');

  // a peer redirecting elsewhere (here to another relay, standing in for 127.0.0.1) is not followed
  const target2 = await relay('OK');
  const redir = http.createServer((req, res) => { req.resume(); res.writeHead(307, { Location: `http://${RELAY_HOST}:${target2.address().port}/x` }); res.end(); });
  await new Promise((r) => redir.listen(0, '0.0.0.0', r));
  [code] = await sync('mode=0', { device: peer(redir), config: CFG });
  redir.close(); target2.close();
  assert.equal(code, 500); assert.equal(target2.got, undefined, 'redirect was followed');
  console.log('ok redirects not followed');

  for (const ip of ['http://127.0.0.1:9966', 'http://localhost:9980', 'http://localhost..:9980', 'http://2130706433:9966',
    'http://[::ffff:127.0.0.1]:9966', 'http://[::7f00:1]:9966', 'http://[64:ff9b::7f00:1]', 'http://[::ffff:a9fe:a9fe]',
    'http://169.254.169.254', 'http://100.100.100.200', 'file:///etc/passwd']) {
    [code, msg] = await sync('mode=0', { device: JSON.stringify({ ip }), config: CFG });
    assert.equal(code, 500, ip); assert.match(msg, /device\.ip/, ip);
  }
  console.log('ok loopback / link-local / non-http peers refused');

  // never force=true here: a regression would wipe real history (fork-history-tx.cjs covers it offline)
  const never = await relay('OK');
  [code] = await sync('mode=0', { device: peer(never), config: CFG, targets: '{"not":"an array"}' });
  never.close();
  assert.equal(code, 500); assert.equal(never.got, undefined, 'sent to the peer for a rejected request');
  console.log('ok bad payload: nothing sent');
  console.log('fork sync checks passed');
} finally {
  try {
    const h = await row();
    if (h) await api('/api/history?' + new URLSearchParams({ site: h.site, id: h.vod_id }), { method: 'DELETE' });
  } catch (e) { console.error('cleanup failed (remove the "fork 同步测试" history row by hand):', e.message); }
}
