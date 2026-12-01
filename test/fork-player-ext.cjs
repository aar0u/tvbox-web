'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const { register } = require('../server/ext/player-diagnostics');

function playerPage() {
  const nodes = { '#app': {} }, listeners = {}, reports = [];
  const document = {
    title: 'TVBox Web', querySelector: s => nodes[s], querySelectorAll: () => [],
    addEventListener: (event, fn) => { listeners[event] = fn; },
    createElement: () => ({}), head: { appendChild() {} }
  };
  let render;
  const window = {};
  runInNewContext(readFileSync(require.resolve('../public/ext.js'), 'utf8'), {
    window, document, MutationObserver: class { constructor(fn) { render = fn; } observe() {} },
    Option: class { constructor(text, value) { Object.assign(this, { text, value }); } },
    fetch(url, init) {
      if (url === '/api/player-diagnostics') reports.push(JSON.parse(init.body));
      return Promise.resolve({ json: () => ({}) });
    }
  });
  return { window, document, nodes, render, listeners, reports };
}

test('reuse a matching poster and save it only after it loads', () => {
  const { window, listeners } = playerPage();
  let load;
  const poster = { innerHTML: '/bad', querySelector: () => ({ addEventListener: (_event, fn) => { load = fn; } }) };
  const elements = { h1: {}, '.iposter img': { complete: false, naturalWidth: 120, addEventListener() {} }, '.iposter': poster };
  const info = { querySelector: s => elements[s] };
  const sources = [{ s: 60, v: { vod_pic: '/wrong' } }];
  const update = () => window.tvbDetailPoster(info, '/bad', sources, url => url);
  update();
  listeners['tvb:poster-missing']({ target: { closest: () => info } });
  assert.equal(poster.innerHTML, '/bad');
  sources.push({ s: 100, v: { vod_pic: '/good' } });
  update();
  assert.equal(poster.innerHTML, '/good');

  const app = readFileSync(require.resolve('../public/app.js'), 'utf8');
  const saveHistory = app.slice(app.indexOf('    function saveHistory('), app.indexOf('    var onHide ='));
  const saved = [];
  const P = { repo: '1', site: 'b', id: '2', history: { site: '1|a', vod_id: '1', vod_name: 'Title', vod_pic: '/saved' }, vod: { vod_name: 'Title', vod_pic: '/bad' }, lines: [{}], li: 0 };
  const save = runInNewContext(saveHistory + '\nsaveHistory', {
    window, $: () => info, q: {}, video: { currentTime: 10 }, navigator: {}, curEpName: () => '01',
    P, normTitle: s => s.toLowerCase(),
    fetch: async (_url, { body }) => { saved.push(JSON.parse(body).vod_pic); }
  });
  save(true);
  load();
  assert.deepEqual(saved, ['/saved']);
  save(true);
  elements.h1 = {};
  save(true);
  P.site = 'c';
  P.id = '3';
  save(true);
  P.repo = '2';
  save(true);
  P.repo = '1';
  P.vod.vod_name = 'Other title';
  save(true);
  assert.deepEqual(saved, ['/saved', '/good', '/good', '/good', '/bad', '/bad']);
});

test('a late source probe cannot render into the next detail page', () => {
  const app = readFileSync(require.resolve('../public/app.js'), 'utf8');
  const renderSrcs = app.slice(app.indexOf('    function renderSrcs('), app.indexOf("    $('#srcs').onclick"));
  runInNewContext(renderSrcs + '\nrenderSrcs()', {
    P: { destroyed: true }, $: () => assert.fail('stale probe queried the new page')
  });
});

test('a manual source result cannot render after leaving the detail page', async () => {
  const app = readFileSync(require.resolve('../public/app.js'), 'utf8');
  const handler = app.slice(app.indexOf("    $('#srcs').onclick"), app.indexOf('    // live download speed'));
  const source = { site: 'b', v: { vod_id: '2' } }, P = { site: 'a', srcs: [source] };
  const nodes = { '#srcs': {}, '#srcClose': { onclick() {} } };
  let resolve, reject;
  const updates = [];
  const click = runInNewContext(handler + "\n$('#srcs').onclick", {
    P, $: s => nodes[s], video: {}, curEpName() {}, proxyMap: () => ({}), proxyClear() {}, srcCur() {},
    loadDetail: () => new Promise((yes, no) => { resolve = yes; reject = no; }),
    msg: text => updates.push(text), toast: text => updates.push(text), renderSrcs: () => updates.push('sources')
  });
  const select = () => click({ target: { closest: () => ({ getAttribute: () => '0' }) } });
  select();
  P.destroyed = true;
  resolve({ vod: {}, lines: [{ eps: [] }] });
  await new Promise(setImmediate);
  assert.equal(P.site, 'a');
  P.destroyed = false;
  select();
  P.destroyed = true;
  reject(new Error('failed'));
  await new Promise(setImmediate);
  assert.equal(updates.length, 2, 'only the initial switching messages are shown');
});

test('an automatic source result cannot render after leaving the detail page', async () => {
  const app = readFileSync(require.resolve('../public/app.js'), 'utf8');
  const handler = app.slice(app.indexOf('    function crossSiteSwitch('), app.indexOf('    // manual source switch panel'));
  const P = { site: 'a', vod: { vod_name: 'Title' }, lines: [{ eps: [{}] }], li: 0, tried: {},
    cands: [{ site: 'b', v: { vod_id: '2' } }] };
  let found, resolve, closed = false;
  runInNewContext(handler + '\ncrossSiteSwitch(0, "failed")', {
    P, normTitle: s => s, curEpName() {}, toast() {}, msg() {},
    streamSearch: (_name, _result, done) => { found = done; return { close() { closed = true; } }; },
    loadDetail: () => new Promise(yes => { resolve = yes; })
  });
  found();
  P.destroyed = true;
  resolve({ vod: {}, lines: [{ eps: [] }] });
  await new Promise(setImmediate);
  assert.equal(P.site, 'a');
  assert.equal(closed, true);
});

test('show the selected episode in the tab and offer 1.75x once', () => {
  const { document, nodes, render, listeners } = playerPage();
  const options = [{ value: '2' }];
  nodes['#bRate'] = {
    value: '1.75',
    querySelector: s => options.find(o => s === `option[value="${o.value}"]`),
    add: (option, before) => options.splice(options.indexOf(before), 0, option)
  };
  nodes['#nowp'] = { textContent: '终极名单 第二季' };
  nodes['#eps .ep.on'] = { textContent: '04' };
  render();
  assert.equal(document.title, '终极名单 第二季 第04集');
  nodes['#eps .ep.on'].textContent = '第05集';
  render();
  assert.equal(document.title, '终极名单 第二季 第05集');
  assert.deepEqual(options.map(o => o.value), ['1.75', '2']);
  const video = { id: 'vd', playbackRate: 1 };
  listeners.loadedmetadata({ target: video });
  assert.equal(video.playbackRate, 1.75);
  Object.assign(video, { playbackRate: 0.5, readyState: 4 });
  listeners.ratechange({ target: video });
  assert.equal(nodes['#bRate'].value, '0.5');
  assert.ok(options.some(o => o.value === '0.5'));
  Object.assign(video, { playbackRate: 1, readyState: 0 });
  listeners.ratechange({ target: video });
  assert.equal(nodes['#bRate'].value, '0.5');
  listeners.loadedmetadata({ target: video });
  assert.equal(video.playbackRate, 0.5);
  delete nodes['#nowp'];
  render();
  assert.equal(document.title, 'TVBox Web');
});

test('only a player failure reports the seek, without logging client URLs or text', async t => {
  const { listeners, reports } = playerPage();
  const target = { tagName: 'VIDEO', id: 'vd', currentTime: 24 };
  listeners.timeupdate({ target });
  Object.assign(target, { currentTime: 180, seeking: true });
  listeners.seeking({ target });
  target.seeking = false;
  listeners.seeked({ target });
  assert.equal(reports.length, 0);
  listeners['tvb:play-failure']({ target, detail: { why: 'HLS untrusted-text' } });
  assert.equal(reports.length, 1);

  let post;
  register({
    route: (_method, _path, handler) => { post = handler; },
    readBody: async () => ({ ...reports[0], url: 'https://example.invalid/secret' }),
    json() {}
  });
  const log = t.mock.method(console, 'log', () => {});
  await post({ headers: { 'content-type': 'application/json' } }, {});
  assert.equal(log.mock.callCount(), 1);
  const [line] = log.mock.calls[0].arguments;
  const { seekFrom, seekTo } = JSON.parse(line.slice('[player] '.length));
  assert.deepEqual([seekFrom, seekTo], [24, 180]);
  assert.doesNotMatch(line, /untrusted-text|example\.invalid/);
});
