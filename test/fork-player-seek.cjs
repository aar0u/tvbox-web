'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
const attach = app.slice(app.indexOf('    function attach('), app.indexOf("    video.addEventListener('timeupdate',"));

function player() {
  let now = 1000, id = 0;
  const timers = new Map(), failures = [], reports = [];
  const video = { currentTime: 24, seeking: false, paused: false, play: () => Promise.resolve(), addEventListener() {},
    dispatchEvent(e) { reports.push(e.detail); } };
  const P = { playToken: 1 };
  vm.runInNewContext(attach + "\nattach({ url: '/movie.mp4', type: 'file', mode: 'direct' }, 0, 1);", {
    P, video, destroyEngine() {}, msg() {}, onFail: why => failures.push(why),
    CustomEvent: class { constructor(_type, { detail }) { this.detail = detail; } }, Date: { now: () => now },
    setTimeout(fn, delay) { timers.set(++id, { fn, at: now + delay }); return id; }, clearTimeout: key => timers.delete(key)
  });
  video.onplaying();
  return { video, failures, reports, advance(ms) {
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

{
  const { video, failures, reports, advance } = player();
  for (let i = 0; i < 4; i++) video.onwaiting();
  Object.assign(video, { seeking: true, currentTime: 180 });
  video.onwaiting(); // The native flag also protects events before the seeking handler runs.
  assert.deepEqual(failures, [], 'a seek must not turn four earlier waits into a failover');
  video.onseeking();
  for (let i = 0; i < 6; i++) video.onwaiting();
  advance(4000);
  video.seeking = false;
  for (let i = 0; i < 4; i++) video.onwaiting();
  assert.deepEqual(failures, []);
  video.onwaiting();
  assert.deepEqual(failures, ['频繁卡顿']);
  assert.deepEqual(reports.map(r => [r.why, r.waits]), [['频繁卡顿', 5]]);
}

{
  const { video, failures, reports, advance } = player();
  advance(12000); // Start a seek with an old stall timer already running.
  Object.assign(video, { seeking: true, currentTime: 180 });
  video.onseeking();
  advance(12000);
  assert.deepEqual(failures, []);
  advance(4000);
  assert.deepEqual(failures, ['播放卡住']);
  assert.deepEqual(reports.map(r => r.why), ['播放卡住']);
}

console.log('Player seek checks passed');
