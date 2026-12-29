'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
const attach = app.slice(app.indexOf('    function attach('), app.indexOf("    video.addEventListener('timeupdate',"));
const dirOf = app.slice(app.indexOf('    function dirOf('), app.indexOf('    function modeName('));

function player(retry = false) {
  let now = 1000, id = 0;
  const timers = new Map(), failures = [], reports = [], retries = [];
  const video = { currentTime: 24, seeking: false, paused: false, play: () => Promise.resolve(), addEventListener() {},
    dispatchEvent(e) { reports.push(e.detail); } };
  const P = { playToken: 1, li: 0, ei: 0, lines: [{ flag: 'main' }] };
  vm.runInNewContext(dirOf + attach + "\nattach({ url: '/movie.mp4', type: 'file', mode: 'direct' }, 0, 1, false, retry);", {
    P, video, destroyEngine() {}, msg() {}, onFail: why => failures.push(why),
    retry, playCurrent(pos, reason) { retries.push([pos, reason]); P.playToken++; },
    window: {}, curEpName: () => '01', probeLines() {}, probeSrcs() {},
    CustomEvent: class { constructor(_type, { detail }) { this.detail = detail; } }, Date: { now: () => now },
    setTimeout(fn, delay) { timers.set(++id, { fn, at: now + delay }); return id; }, clearTimeout: key => timers.delete(key)
  });
  P.ei = 1;
  video.duration = 60;
  P.resumeAt = 58;
  video.onloadedmetadata();
  assert.equal(P.media.index, 0, 'metadata belongs to the attached episode, not the pending selection');
  assert.equal(video.currentTime, 24, 'do not seek past the end-of-video guard');
  P.media = null; P.playToken = 2;
  video.onloadedmetadata();
  assert.equal(P.media, null, 'stale loadedmetadata cannot restore old media');
  P.playToken = 1;
  video.onloadedmetadata();
  video.onplaying();
  return { video, failures, reports, retries, advance(ms) {
    const end = now + ms;
    while (timers.size) {
      const [key, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (timer.at > end) break;
      now = timer.at;
      timers.delete(key);
      timer.fn();
    }
    now = end;
  } };
}

for (const failedWhilePaused of [true, false]) {
  const { video, failures, retries, advance } = player();
  video.paused = true;
  video.onpause();
  advance(60000);
  if (failedWhilePaused) video.onerror();
  assert.deepEqual(retries, [], 'do not reload while the viewer is paused');
  video.paused = false;
  video.onplay();
  if (!failedWhilePaused) advance(16000);
  assert.deepEqual(retries, [[24, 'resume']]);
  assert.deepEqual(failures, []);
}

for (const mediaError of [false, true]) {
  const { video, retries, advance } = player();
  video.paused = true;
  video.onpause();
  advance(60000);
  video.currentTime = 0;
  if (mediaError) video.onerror();
  assert.deepEqual(retries, [], 'leave paused playback alone');
  video.paused = false;
  video.onplay();
  assert.deepEqual(retries, [[24, 'resume']], 'a reset media clock cannot erase the pause point');
}

{
  const { video, failures, retries } = player();
  video.paused = true;
  video.onpause();
  Object.assign(video, { readyState: 2, currentTime: 0 });
  video.onseeked();
  video.paused = false;
  video.onplay();
  assert.deepEqual(retries, [], 'honor a completed user seek to the beginning');
  // the buffer plays on after a pause, so a dead link fails only after the pause point is cleared
  video.currentTime = 1;
  video.ontimeupdate();
  video.onerror();
  assert.deepEqual(retries, [[1, 'resume']]);
  assert.deepEqual(failures, []);
}

{
  const { video, failures, retries } = player(true);
  video.currentTime = 90;
  video.onerror();
  assert.deepEqual(retries, [[90, 'resume']], 'a refreshed address that played on may expire again');
  assert.deepEqual(failures, []);
}

{
  const { video, failures, retries } = player(true);
  video.onerror();
  assert.deepEqual(retries, []);
  assert.deepEqual(failures, ['播放错误'], 'use ordinary failover if the refreshed address also fails');
}

for (const refresh of [true, false]) {
  const video = { addEventListener() {}, dispatchEvent() {}, play: () => Promise.resolve() }, failures = [], retries = [];
  let offer;
  vm.runInNewContext(dirOf + attach + "\nattach({ url: '/x', type: 'file', mode: 'direct', unverified: true }, 30, 1, false, refresh);", {
    P: { playToken: 1, li: 0, ei: 0, lines: [{ flag: 'main' }] }, video, refresh, destroyEngine() {}, msg() {}, curEpName: () => '01',
    onFail: why => failures.push(why), playCurrent: (pos, reason) => retries.push([pos, reason]),
    window: { tvbOfferRetry: (_msg, _why, retry) => { offer = retry; } }, CustomEvent: class {}, setTimeout() {}, clearTimeout() {}
  });
  video.onerror();
  assert.deepEqual(retries, [], 'an address the server was refused never goes through the relay');
  assert.equal(failures.length, refresh ? 0 : 1, 'a source that has played stays selected');
  offer?.();
  assert.deepEqual(retries, refresh ? [[30, 'resume']] : []);
}

{
  const { video, failures, retries, reports, advance } = player();
  for (let i = 0; i < 4; i++) video.onwaiting();
  Object.assign(video, { seeking: true, currentTime: 180 });
  video.onwaiting(); // The native flag also protects events before the seeking handler runs.
  assert.deepEqual(retries, [], 'a seek must not turn four earlier waits into a refresh');
  video.onseeking();
  for (let i = 0; i < 6; i++) video.onwaiting();
  advance(4000);
  video.seeking = false;
  for (let i = 0; i < 4; i++) video.onwaiting();
  assert.deepEqual(retries, []);
  video.onwaiting();
  assert.deepEqual(retries, [[180, 'resume']]);
  assert.deepEqual(failures, []);
  assert.deepEqual(reports.map(r => [r.why, r.waits]), [['频繁卡顿', 5]]);
}

{
  const { video, failures, retries, reports, advance } = player();
  advance(12000); // Start a seek with an old stall timer already running.
  Object.assign(video, { seeking: true, currentTime: 180 });
  video.onseeking();
  advance(12000);
  assert.deepEqual(retries, []);
  advance(4000);
  assert.deepEqual(retries, [[180, 'resume']]);
  assert.deepEqual(failures, []);
  assert.deepEqual(reports.map(r => r.why), ['播放卡住']);
}

{
  for (const [totalduration, token, expectedStart, expectedRestart] of [[60, 1, 0, [0]], [60, 2, 90, []], [120, 1, 90, []]]) {
    const restarted = [], handlers = {};
    let undo;
    class Hls {
      static isSupported() { return true; }
      static Events = { DESTROYING: 'd', LEVEL_UPDATED: 'u', ERROR: 'e', MANIFEST_PARSED: 'm' };
      static ErrorTypes = { MEDIA_ERROR: 'me' };
      constructor(cfg) { this.cfg = cfg; }
      once(ev, fn) { handlers[ev] = fn; }
      on() {}
      loadSource(url) { this.url = url; }
      attachMedia() {}
      startLoad(pos) { restarted.push(pos); }
    }
    const P = { playToken: 1, li: 0, ei: 0, lines: [{ flag: 'main' }] };
    const url = '/px/m/token/index.m3u8';
    vm.runInNewContext(attach + "\nattach({ url, type: 'hls', mode: 'proxy-m3u8' }, 90, 1);", {
      P, Hls, url, pl: {}, window: { Hls, tvbHlsPlaylistLoader(_player, callback) { undo = callback; return class FilterLoader {}; } },
      video: { addEventListener() {}, play: () => Promise.resolve() },
      useNativeHls: () => false, destroyEngine() {}, msg() {}, onFail() {}, curEpName: () => '01',
      setTimeout() {}, clearTimeout() {}
    });
    assert.equal(P.hls.cfg.startPosition, 90);
    P.playToken = token;
    handlers.u('u', { details: { live: false, totalduration } });
    assert.equal(P.resumeAt, expectedStart);
    assert.deepEqual(restarted, expectedRestart);
    if (token === 1) {
      assert.ok(P.hls.cfg.pLoader, 'normal playback uses the filter loader');
      undo();
      assert.equal(P.hls.cfg.pLoader, undefined, 'Undo bypasses the loader that adds the opt-in parameter');
      assert.equal(P.hls.url, url, 'Undo loads the same proxy URL without the filter parameter');
    }
  }
}

const playCurrent = app.slice(app.indexOf('    function playCurrent('), app.indexOf('    // ---- automatic failover'));

async function playRequestFailure() {
  for (const [reason, expectedFailures, buttons] of [['resume', [], 1], [undefined, ['offline'], 0]]) {
    const failures = [], offers = [];
    let requests = 0;
    const P = { playToken: 0, li: 0, ei: 0, tried: {}, lines: [{ flag: 'main', eps: [{ url: 'u' }] }] };
    const run = () => new Promise(setImmediate);
    vm.runInNewContext(playCurrent + '\nplayCurrent(30, reason);', {
      P, reason, msg() {}, siteName: () => '', playQs: () => '', onFail: why => failures.push(why),
      api: () => { requests++; return Promise.reject(new Error('offline')); },
      $: () => ({}), window: { tvbOfferRetry: (_msg, _why, retry) => offers.push(retry) }
    });
    await run();
    assert.deepEqual(failures, expectedFailures);
    assert.equal(offers.length, buttons);
    if (buttons) {
      offers[0]();
      await run();
      assert.equal(requests, 2, 'the button asks for the same source again');
      assert.deepEqual(failures, []);
    }
  }
}

playRequestFailure().then(() => console.log('Player seek checks passed'), error => { console.error(error); process.exitCode = 1; });
