'use strict';
// FongMi new JS API: the `catvod` module that `import {Spider} from "catvod"` gets, after FongMi
// quickjs/src/main/assets/js/lib/{catvod,net}.js. Built per site on the worker's existing helpers:
// ctx.req (sync fetch bridge), ctx.local (persisted store), ctx.getProxy (/api/spproxy base).
// Only what spiders here use is implemented; the rest throws instead of pretending to work.
const crypto = require('node:crypto');

const unsupported = name => () => { throw new Error(name + ' is not supported in tvbox-web'); };

// siteKey is what the spider sees; siteId (repoId|siteKey) namespaces storage, so the same key in two configs does not share it.
module.exports = function catvod(ctx, siteKey, siteId) {
  const store = new Map(); // net.cached: key -> {t, v}
  let persisted = null; // the persist:true entries, kept as one local value per site so clearCache() can drop them all
  const saved = () => {
    if (persisted) return persisted;
    try { persisted = JSON.parse(ctx.local.get('catvod:cache', siteId) || '{}'); } catch { persisted = {}; }
    return persisted;
  };
  const save = () => { if (Object.keys(saved()).length) ctx.local.set('catvod:cache', siteId, JSON.stringify(persisted)); else ctx.local.delete('catvod:cache', siteId); };
  const clone = v => { const s = JSON.stringify(v); if (s === undefined) throw new TypeError('Value must be JSON'); return JSON.parse(s); };

  function req(url, options = {}) {
    return Promise.resolve().then(() => {
      options ??= {};
      if (typeof options !== 'object' || Array.isArray(options)) throw new TypeError('Request options require an object');
      if (options.params && typeof options.params === 'object') {
        const u = new URL(String(url));
        for (const [k, v] of Object.entries(options.params)) u.searchParams.append(k, String(v));
        url = u.href;
      }
      // as FongMi: a byte array in `body` is sent as is; `data` is encoded by postType
      const isBuffer = v => ArrayBuffer.isView(v) || Object.prototype.toString.call(v) === '[object ArrayBuffer]';
      if (options.postType === 'form-data') throw new Error('postType form-data is not supported in tvbox-web');
      if (isBuffer(options.data)) throw new Error('binary request data is not supported; use body');
      let sent = options;
      const raw = options.data == null ? options.body : null;
      if (Array.isArray(raw) || isBuffer(raw)) {
        if (Array.isArray(raw) && !raw.every(b => Number.isInteger(b) && b >= 0 && b <= 255)) throw new TypeError('Raw body bytes must be integers from 0 to 255');
        const bytes = ArrayBuffer.isView(raw) ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength) : Buffer.from(raw);
        sent = { ...options, data: undefined, body: bytes };
      }
      const binary = options.buffer === 3;
      const r = ctx.req(String(url), binary ? { ...sent, buffer: 2 } : sent);
      if (r.error) return { code: '', headers: {}, content: '', error: String(r.error) };
      const content = binary ? Uint8Array.from(Buffer.from(r.content || '', 'base64')).buffer : r.content;
      return { code: r.code, headers: r.headers, content };
    }).catch(e => ({ code: '', headers: {}, content: '', error: `${e?.name || 'Error'}: ${e?.message || e}` }));
  }

  async function json(url, options = {}) {
    if (options?.buffer) throw new TypeError('JSON requests require text content');
    const r = await req(url, options);
    if (r.error) throw new Error(r.error);
    if (r.code < 200 || r.code >= 300) throw new Error(`HTTP ${r.code}`);
    return JSON.parse(r.content);
  }

  const entry = key => store.get(key) || saved()[key] || null;
  function put(key, options, value) {
    const e = { t: Date.now(), v: value };
    store.set(key, e);
    if (options.persist) { saved()[key] = e; save(); }
  }
  async function cached(key, options, loader) {
    if (typeof key !== 'string' || !key) throw new TypeError('Invalid cache key');
    if (!options || !Number.isSafeInteger(options.ttl) || options.ttl < 0) throw new RangeError('Invalid cache TTL');
    const e = entry(key);
    // callers get copies, as FongMi parses the cached JSON on every read; mutating a result must not change the cache
    if (e && Date.now() - e.t < options.ttl) return clone(e.v);
    try { const v = clone(await loader()); put(key, options, v); return clone(v); }
    catch (err) { if (e && options.stale !== false) return clone(e.v); throw err; }
  }
  function refresh(key, options, loader) {
    // one catch for the whole chain: a rejection here has no awaiter, and an unhandled one would end the worker
    Promise.resolve().then(loader).then(v => put(key, options, clone(v))).catch(err => console.error(`Cache ${key}: ${err?.message ?? err}`));
  }
  function peek(key) { const e = entry(key); return e ? clone(e.v) : null; }
  function clearCache(key) {
    if (key == null) { store.clear(); persisted = {}; }
    else { store.delete(key); delete saved()[key]; }
    save();
  }

  async function map(items, mapper, limit = 4) {
    if (!Array.isArray(items) || typeof mapper !== 'function' || !Number.isSafeInteger(limit) || limit < 1) throw new TypeError('Invalid map options');
    const results = new Array(items.length); let index = 0;
    const worker = async () => { while (index < items.length) { const i = index++; results[i] = await mapper(items[i], i); } };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
  }
  const batch = (requests, limit = 4) => map(requests, item => req(item.url, item.options ?? {}), limit);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  const net = {
    req, json, cached, refresh, peek, clearCache, map, batch, sleep,
    getUserAgent: () => 'okhttp/3.12.0',
    stream: unsupported('net.stream'), openStream: unsupported('net.openStream'), ws: unsupported('net.ws'),
    session: unsupported('net.session'), // FongMi sessions own their cookies and cache; sharing the site's would leak between them
    connect: unsupported('net.connect'), download: unsupported('net.download'),
    getCookie: unsupported('net.getCookie'), setCookie: unsupported('net.setCookie'),
  };

  const local = {
    get(key, fallback = null) {
      const v = ctx.local.get('catvod:' + siteId, key);
      if (v === '') return fallback;
      try { return JSON.parse(v); } catch { return fallback; }
    },
    set(key, value) { ctx.local.set('catvod:' + siteId, key, JSON.stringify(value)); },
    delete(key) { ctx.local.delete('catvod:' + siteId, key); },
  };

  function proxyUrl(params = {}) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params ?? {})) {
      if (k === 'do' || k === 'siteKey') throw new TypeError('Proxy parameters cannot override routing');
      if (typeof v !== 'string') throw new TypeError('Proxy parameters require string keys and values');
      q.append(k, v);
    }
    return ctx.getProxy() + (q.toString() ? '&' + q : '');
  }
  function link(name, target) {
    if (!target || typeof target !== 'object' || Array.isArray(target)) throw new TypeError('link requires a target object');
    return `[a=cr:${JSON.stringify(target)}/]${name}[/a]`;
  }
  function page(items, pg, limit, total) {
    pg = Math.max(1, Number(pg));
    if (!Number.isSafeInteger(pg) || !Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid page options');
    if (total == null) { total = items.length; items = items.slice((pg - 1) * limit, pg * limit); }
    return { list: items, page: pg, pagecount: Math.max(1, Math.ceil(total / limit)), limit, total };
  }
  const js = { eval: unsupported('js.eval') };
  const wasm = unsupported('wasm');
  const dialog = unsupported('dialog');

  class Spider {
    constructor() {
      Object.assign(this, { siteKey, net, local, js, wasm, dialog });
      // FongMi binds every method so spiders can pass them as callbacks (e.g. net.map(ids, this.detailItem))
      for (let p = Object.getPrototypeOf(this); p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
        for (const name of Object.getOwnPropertyNames(p)) {
          // the descriptor, not p[name]: reading would run a subclass getter before its fields exist
          const method = Object.getOwnPropertyDescriptor(p, name).value;
          if (name !== 'constructor' && !Object.prototype.hasOwnProperty.call(this, name) && typeof method === 'function') this[name] = method.bind(this);
        }
      }
    }
    init() {}
    homeContent() { return { class: [] }; }
    homeVideoContent() { return { list: [] }; }
    categoryContent() { return { list: [] }; }
    detailContent() { return { list: [] }; }
    searchContent() { return { list: [] }; }
    playerContent() { return {}; }
    liveContent() { return ''; }
    manualVideoCheck() { return false; }
    isVideoFormat() { return false; }
    proxy() { return [404, 'text/plain', '']; }
    action() { return {}; }
    destroy() {}
    proxyUrl(params) { return proxyUrl(params); }
    link(name, target) { return link(name, target); }
    page(items, pg, limit, total) { return page(items, pg, limit, total); }
    log(message) { console.log(message); }
  }

  // the worker calls JS spiders by the drpy names (home, category, ...); map them to FongMi's Spider methods
  function adapt(s) {
    return {
      init: ext => s.init(ext),
      home: filter => s.homeContent(!!filter),
      homeVod: () => s.homeVideoContent(),
      category: (tid, pg, filter, extend) => s.categoryContent(String(tid), String(pg ?? 1), !!filter, extend || {}),
      detail: id => s.detailContent(Array.isArray(id) ? id : [String(id)]),
      search: (wd, quick, pg) => s.searchContent(String(wd), !!quick, String(pg ?? 1)),
      play: (flag, id, flags) => s.playerContent(String(flag), String(id), flags || []),
      live: url => s.liveContent(url),
      proxy: params => s.proxy(params || {}),
      action: action => s.action(action),
    };
  }

  return {
    Spider, adapt, net, local, js, wasm, dialog, proxyUrl, link, page,
    joinUrl: (base, rel) => { try { return new URL(rel, base).href; } catch { return rel; } },
    md5X: s => crypto.createHash('md5').update(String(s)).digest('hex'),
    sha256X: s => crypto.createHash('sha256').update(String(s)).digest('hex'),
    randomX: (size = 0) => crypto.randomBytes(Number(size) || 0).toString('base64url'),
    danmakuUrl: unsupported('danmakuUrl'), openWeb: unsupported('openWeb'), s2t: unsupported('s2t'), t2s: unsupported('t2s'),
    htmlQuery: unsupported('htmlQuery'), aesX: unsupported('aesX'), desX: unsupported('desX'), rsaX: unsupported('rsaX'),
  };
};
