// node test/fork-catvod.cjs: FongMi new JS API (server/ext/catvod.js) through the real JS worker, on a throwaway DB; see AGENTS.md.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tvbox-fork-catvod-'));
process.env.DATA_DIR = tmp; // must be set before server/db.js loads

const NEW = `import {Spider, md5X} from "catvod";
export default class T extends Spider {
  async init(ext) { this.ext = ext; this.n = 0; }
  homeContent(filter) { return {class: [{type_id: 'a', type_name: String(filter)}], ext: this.ext, key: this.siteKey}; }
  categoryContent(tid, pg, filter, extend) { return {list: [], tid, pg, filter, extend}; }
  detailContent(ids) { return {list: [{vod_id: ids[0], isArray: Array.isArray(ids)}]}; }
  async searchContent(key, quick, pg) {
    this.local.set('k', {v: key});
    const c1 = await this.net.cached('c', {ttl: 60000}, async () => ++this.n);
    const c2 = await this.net.cached('c', {ttl: 60000}, async () => ++this.n);
    const mapped = await this.net.map([1, 2], this.double); // bound method passed as a callback
    return {list: [], pg, local: this.local.get('k'), cached: [c1, c2, this.net.peek('c')], mapped, md5: md5X('a'), proxy: this.proxyUrl({x: '1'})};
  }
  double(x) { return x * 2; }
  async action(a) {
    if (a.startsWith('post:')) return this.net.req(a.slice(5), {method: 'POST', body: [31, 139, 0, 255]});
    if (a === 'refreshBad') this.net.refresh('r', {ttl: 1000}, async () => undefined); return {ok: a}; }
  proxy(params) { return [200, 'application/octet-stream', new Uint8Array([1, 2, 255]), {'X-P': params.x}]; }
}`;
const OLD = `export function __jsEvalReturn() { return {init() {}, home() { return '{}'; }}; }`;

// server/ext/catvod.js storage on a fake ctx.local (the worker's is a Map with the same get/set/delete)
function unitChecks() {
  const catvod = require('../server/ext/catvod');
  const db = new Map();
  const ctx = { local: { get: (k, n) => db.get(k + '\u0001' + n) ?? '', set: (k, n, v) => db.set(k + '\u0001' + n, String(v)), delete: (k, n) => db.delete(k + '\u0001' + n) }, getProxy: () => '' };
  const a = catvod(ctx, 'same', '1|same'), b = catvod(ctx, 'same', '2|same');
  a.local.set('dev', { id: 'A' });
  return (async () => {
    await a.net.cached('c', { ttl: 60000, persist: true }, async () => 'A');
    assert.equal(b.local.get('dev'), null, 'local shared across configs');
    assert.equal(b.net.peek('c'), null, 'cache shared across configs');
    assert.equal(catvod(ctx, 'same', '1|same').net.peek('c'), 'A', 'persisted entry lost');
    const fresh = catvod(ctx, 'same', '1|same');
    fresh.net.clearCache(); // before any read: persisted entries must go too
    assert.equal(catvod(ctx, 'same', '1|same').net.peek('c'), null, 'clearCache kept a persisted entry');
    let unhandled = null; const on = e => { unhandled = e; }; process.on('unhandledRejection', on);
    a.net.refresh('r', { ttl: 1000 }, async () => undefined);
    await new Promise(r => setTimeout(r, 50)); process.off('unhandledRejection', on);
    assert.equal(unhandled, null, 'net.refresh leaked a rejection');
    console.log('ok storage namespaced by siteId, clearCache drops persisted entries, refresh failures caught');

    // cached values are copies: mutating one must not change what the next read sees
    const list = await a.net.cached('l', { ttl: 60000 }, async () => [1, 2]);
    list.push(3);
    (await a.net.cached('l', { ttl: 60000 }, async () => [9])).push(4);
    a.net.peek('l').push(5);
    assert.deepEqual(a.net.peek('l'), [1, 2], 'cache returned a shared reference');
    // binding methods must not run subclass getters before their fields exist
    class G extends a.Spider { constructor() { super(); this.config = { host: 'h' }; } get host() { return this.config.host; } item() { return this.host; } }
    const g = new G();
    assert.equal([0].map(g.item)[0], 'h', 'bound method lost or getter ran early');
    // request shapes the fetch bridge would mis-encode, and sessions (no per-session state here), are refused
    let sent = 0; const r = catvod({ ...ctx, req: () => { sent++; return { code: 200, headers: {}, content: '' }; } }, 'x', '3|x');
    assert.match((await r.net.req('http://x/', { method: 'POST', postType: 'form-data', data: { q: 1 } })).error, /form-data is not supported/);
    assert.match((await r.net.req('http://x/', { method: 'POST', body: [256] })).error, /integers from 0 to 255/);
    assert.match((await r.net.req('http://x/', { method: 'POST', data: new Uint8Array([1]) })).error, /use body/);
    assert.equal(sent, 0, 'an unsupported body reached the network');
    assert.throws(() => r.net.session(), /net.session is not supported/);
    console.log('ok cached copies, getters not run by method binding, bad bodies and sessions refused');
  })();
}

const srv = http.createServer(async (q, s) => {
  if (q.method === 'POST') { const chunks = []; for await (const c of q) chunks.push(c); return s.end(Buffer.concat(chunks).toString('hex')); }
  s.writeHead(200, { 'content-type': 'application/javascript' }); s.end(q.url.startsWith('/old') ? OLD : NEW);
});

(async () => {
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const jsHost = require('../server/spider/host');
  const site = { key: 'tk', name: 't', type: 3, kind: 'catjs', api: base + '/new.js', ext: { a: 1 } };
  const call = (m, args) => jsHost.call('99|tk', site, m, args, 20000);
  try {
    const h = await call('home', [true]);
    assert.equal(h.ext, '{"a":1}', 'init gets ext as a string'); assert.equal(h.key, 'tk'); assert.equal(h.class[0].type_name, 'true');
    const c = await call('category', ['a', 2, false, { y: '1' }]);
    assert.deepEqual([c.tid, c.pg, c.filter, c.extend], ['a', '2', false, { y: '1' }]);
    const d = await call('detail', ['id1']);
    assert.deepEqual(d.list[0], { vod_id: 'id1', isArray: true });
    const s = await call('search', ['wd', false, 3]);
    assert.equal(s.pg, '3'); assert.deepEqual(s.local, { v: 'wd' }); assert.deepEqual(s.cached, [1, 1, 1]); assert.deepEqual(s.mapped, [2, 4]);
    assert.equal(s.md5, '0cc175b9c0f1b6a831c399e269772661');
    assert.equal(s.proxy, '/api/spproxy/99%7Ctk?do=js&x=1');
    const p = await call('proxy', [{ x: '7' }]);
    assert.deepEqual(p, { code: 200, mime: 'application/octet-stream', body: 'base64:' + Buffer.from([1, 2, 255]).toString('base64'), headers: { 'X-P': '7' } });
    console.log('ok new API: init ext, method mapping, detail ids, local, cached/peek, bound methods, md5X, proxyUrl, proxy bytes');
    // a failing background refresh must not end the worker (an unhandled rejection there would)
    assert.deepEqual(await call('action', ['refreshBad']), { ok: 'refreshBad' });
    await new Promise(r => setTimeout(r, 300));
    assert.equal((await call('detail', ['after'])).list[0].vod_id, 'after');
    console.log('ok failing net.refresh leaves the worker serving');
    assert.equal((await call('action', [`post:${base}/echo`])).content, '1f8b00ff', 'byte body changed between spider and server');
    console.log('ok byte request body sent as is');
    await unitChecks();
    await assert.rejects(jsHost.call('99|old', { ...site, key: 'old', api: base + '/old.js' }, 'home', [true], 20000), /must default-export a class extending Spider/);
    console.log('ok old cat.js API rejected');
    console.log('fork catvod checks passed');
  } finally {
    srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    setImmediate(() => process.exit(process.exitCode || 0)); // the JS worker keeps the event loop alive
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
