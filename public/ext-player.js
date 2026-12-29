// The control bar inside the player, built from Video.js 10 elements (videojs.min.js) around app.js's own <video>.
// app.js and hls.js keep driving that element. Returns null where the elements, or the popovers their menus
// need, are missing, as in an older browser: the caller then leaves the native controls and app.js's row of buttons as they are.
window.tvbControlBar = function (player, video, parts) {
  'use strict';
  if (!window.customElements?.get('video-player') || !HTMLElement.prototype.showPopover) return null;
  var root = document.createElement('video-player'), box = document.createElement('media-container');
  root.append(box);
  var slider = '<media-slider-track class="ext-track"><media-slider-buffer class="ext-buffer"></media-slider-buffer><media-slider-fill class="ext-fill"></media-slider-fill></media-slider-track><media-slider-thumb class="ext-thumb"></media-slider-thumb>';
  function menu(id, pages) { return '<media-menu id="' + id + '" class="ext-bar-menu" side="top" align="center">' + pages + '</media-menu>'; }
  function options(group, attributes) {
    return '<' + group + (attributes || '') + '><template><media-menu-radio-item><span data-part="label"></span></media-menu-radio-item></template></' + group + '>';
  }
  // [id, name, option group] of each settings page. Video.js hides an entry without a choice, and the gear once all are hidden.
  var settings = [['extAudioMenu', '音轨', 'media-audio-track-radio-group'], ['extSubtitleMenu', '字幕', 'media-captions-radio-group']];
  // .pbtns puts the row's buttons in app.js's arrow-key navigation, which a TV remote uses
  box.insertAdjacentHTML('beforeend', '<media-buffering-indicator class="spin ext-buffering"></media-buffering-indicator>' +
    '<div class="ext-bar"><media-time-slider class="ext-slider">' + slider +
    '<media-slider-preview class="ext-preview"><media-slider-value type="pointer"></media-slider-value></media-slider-preview></media-time-slider>' +
    '<div class="pbtns ext-bar-row"><span class="ext-main"><media-play-button class="ext-icon ext-i-play" data-tip="播放/暂停"></media-play-button></span>' +
    '<media-mute-button class="ext-icon ext-i-volume" data-tip="静音"></media-mute-button>' +
    '<media-volume-slider class="ext-slider ext-volume">' + slider + '</media-volume-slider>' +
    '<span class="ext-times"><media-time type="current"></media-time><span> / <media-time type="duration"></media-time></span></span>' +
    '<button type="button" class="ext-rate" commandfor="extRateMenu" data-tip="播放速度"></button>' +
    menu('extRateMenu', '<media-menu-content>' + options('media-playback-rate-radio-group', ' rates="' + parts.rates + '"') + '</media-menu-content>') +
    '<button type="button" class="ext-icon ext-i-gear" commandfor="extSettings" aria-label="设置" data-tip="设置"></button>' +
    menu('extSettings', '<media-menu-content>' + settings.map(function (page) {
      return '<media-menu-item commandfor="' + page[0] + '"><span>' + page[1] + '</span><span data-part="hint"></span></media-menu-item>';
    }).join('') + '</media-menu-content>' + settings.map(function (page) {
      return '<media-menu-content id="' + page[0] + '"><media-menu-item class="ext-back">' + page[1] + '</media-menu-item>' + options(page[2]) + '</media-menu-content>';
    }).join('')) + '</div></div>');
  // Elements that come alive inside the page subscribe to the labels twice but unsubscribe once, which would keep every
  // player ever opened in memory.
  customElements.upgrade(root);
  video.before(root);
  box.prepend(video);
  video.removeAttribute('controls');
  box.removeAttribute('tabindex'); // a click then focuses #pl, where app.js leaves the arrow keys alone
  box.querySelector('media-playback-rate-radio-group').formatRate = String; // no × after the number
  // Some sources name their tracks "stream_5", so the language goes first.
  function trackName(track) {
    var name = track.label || '', language;
    try { if (track.language !== 'und') language = new Intl.DisplayNames('zh-CN', { type: 'language', fallback: 'none' }).of(track.language); } catch (_) { } // not a language code
    return language && !name.includes(language) ? language + (name && ' · ' + name) : name || '未命名';
  }
  settings.forEach(function (page) { box.querySelector(page[2]).formatTrack = trackName; });
  var bar = box.querySelector('.ext-bar'), row = bar.querySelector('.ext-bar-row');
  row.querySelector('.ext-i-play').before(parts.previous);
  row.querySelector('.ext-i-play').after(parts.next);
  row.querySelector('.ext-rate').before(parts.skips);
  row.append(parts.web, parts.fullscreen);

  var pressed; // the last pointer press, until a key is used
  var closedMenu; // whether that press found a menu open, which it closes when outside
  // Menus and sliders move the focus by script, which browsers can take for keyboard use: .ext-pointer hides the focus ring.
  player.addEventListener('pointerdown', function (e) {
    pressed = e;
    closedMenu = !!bar.querySelector('.ext-bar-menu[data-open]');
    bar.classList.add('ext-pointer');
  }, true);
  player.extKeyUsed = function () {
    pressed = null;
    bar.classList.remove('ext-pointer');
  };
  // The tap that reveals the bar starts on the video but can end as a click on one of its buttons.
  bar.addEventListener('click', function (e) {
    if (e.detail && pressed && !bar.contains(pressed.target)) { e.preventDefault(); e.stopPropagation(); }
  }, true);
  // Without the native controls nothing else pauses on a click. Taps only show the bar, and double taps seek.
  function mouse(action) { return function () { if (pressed && pressed.pointerType === 'mouse') action(); }; }
  video.addEventListener('click', mouse(function () { if (closedMenu) return; if (video.paused) video.play().catch(function () { }); else video.pause(); }));
  video.addEventListener('dblclick', mouse(function () { parts.fullscreen.click(); }));
  // A mouse press takes no focus, or the space bar would press that button again.
  bar.addEventListener('mousedown', function (e) { e.preventDefault(); });
  // Arrows on a slider or in the menu: left and right stay app.js's 10s seek, which has run by now, and up and down
  // stay with the element. Neither may reach app.js's navigation, which would move the focus away.
  function owns(e) { return e.target.closest('media-menu,.ext-slider'); }
  bar.addEventListener('keydown', function (e) { if (/^Arrow(Left|Right)$/.test(e.key) && owns(e)) e.stopPropagation(); }, true);
  bar.addEventListener('keydown', function (e) { if (/^Arrow/.test(e.key) && owns(e)) e.stopPropagation(); });
  // Dragging there is not app.js's swipe to seek; a swipe that starts on a button is.
  bar.addEventListener('touchmove', function (e) { if (owns(e)) e.stopPropagation(); }, { passive: true });
  // The space bar has paused the video by now, as it does everywhere on the page, so it must not press a button as well.
  row.addEventListener('keyup', function (e) { if (e.key === ' ' && e.target.matches('media-play-button,media-mute-button')) e.stopPropagation(); }, true);
  // Reported here because a speed picked while the next episode loads is reset with the old source.
  row.addEventListener('click', function (e) {
    var item = e.target.closest('[data-rate]');
    if (item) parts.pickRate(Number(item.dataset.rate));
    if (e.target.closest('media-captions-radio-group')) {
      var shown = [].find.call(video.textTracks, function (track) { return track.mode === 'showing'; });
      video.extSubtitle = shown ? shown.label : null; // for tvbSubtitleTracks; null is off
    }
  });
  // A menu hands the focus back to its button when it closes; after a mouse pick the space bar would then reopen it.
  row.addEventListener('focusin', function (e) { if (pressed && e.target.matches('[commandfor]') && e.relatedTarget && e.relatedTarget.closest('media-menu')) e.target.blur(); });

  return {
    // while true the bar must not fade out
    held: function () { return player.isConnected && (video.paused || !!bar.querySelector('[data-dragging],.ext-bar-menu[data-open]' + (pressed ? '' : ',:focus-visible'))); }
  };
};

// On the document, as Tab can come back into the bar from outside the player, and only once, as a listener for each
// player would keep them all in memory.
document.addEventListener('keydown', function () { document.getElementById('pl')?.extKeyUsed?.(); }, true);

// Gives the <video> the standard audioTracks list, which Video.js reads but Chrome and Firefox lack, from hls.js's tracks.
// Call it before hls.js attaches: Video.js looks for a new list when loading starts.
window.tvbAudioTracks = function (hls, video) {
  'use strict';
  var events = window.Hls.Events, list = new EventTarget(), tracks = [];
  function sync() {
    tracks = hls.audioTracks.map(function (track, i) {
      return {
        id: String(i), label: track.name, language: track.lang,
        get enabled() { return hls.audioTrack === i; },
        set enabled(on) { if (on) { video.extAudio = track.name; hls.audioTrack = i; } }
      };
    });
    list.dispatchEvent(new Event('change'));
  }
  list[Symbol.iterator] = function () { return tracks[Symbol.iterator](); };
  hls.on(events.AUDIO_TRACKS_UPDATED, function () {
    // the next episode keeps the track chosen for this title
    var chosen = hls.audioTracks.findIndex(function (track) { return track.name === video.extAudio; });
    if (chosen >= 0) hls.audioTrack = chosen;
    sync();
  });
  hls.on(events.AUDIO_TRACK_SWITCHING, sync);
  hls.once(events.DESTROYING, function () {
    tracks = [];
    list.dispatchEvent(new Event('change'));
    if (video.audioTracks === list) delete video.audioTracks; // a browser's own list, as in Safari, shows again
  });
  Object.defineProperty(video, 'audioTracks', { value: list, configurable: true });
};

// hls.js puts subtitles on the <video> with addTextTrack, and nothing can remove those: the menu would still offer them
// in later episodes. So when this hls.js goes, its tracks pose as metadata, which menus skip, until one like them is added.
// (Removable <track> elements do not work: Chrome turns one on by itself, over the viewer's choice.)
window.tvbSubtitleTracks = function (hls, video) {
  'use strict';
  var events = window.Hls.Events, used = [], spare = video.extSpareTracks || (video.extSpareTracks = []);
  function refresh() { video.textTracks.dispatchEvent(new Event('change')); }
  function add(kind, label, language) {
    var i = spare.findIndex(function (old) { return old.kind === kind && old.track.label === (label || '') && old.track.language === (language || ''); });
    var item = i < 0 ? { kind: kind, track: HTMLMediaElement.prototype.addTextTrack.call(video, kind, label, language) } : spare.splice(i, 1)[0];
    delete item.track.kind;
    used.push(item);
    return item.track;
  }
  video.addTextTrack = add;
  // The next episode keeps the choice made for this title, off (-1) included. Setting -1 first drops the source's default.
  hls.on(events.MANIFEST_PARSED, function () { if (video.extSubtitle !== undefined) hls.subtitleTrack = -1; });
  hls.on(events.SUBTITLE_TRACKS_UPDATED, function () {
    if (video.extSubtitle !== undefined) hls.subtitleTrack = hls.subtitleTracks.findIndex(function (track) { return track.name === video.extSubtitle; });
    refresh();
  });
  hls.once(events.DESTROYING, function () {
    used.forEach(function (item) {
      item.track.mode = 'disabled';
      Object.defineProperty(item.track, 'kind', { value: 'metadata', configurable: true });
      spare.push(item);
    });
    refresh();
    if (video.addTextTrack === add) delete video.addTextTrack;
  });
};
