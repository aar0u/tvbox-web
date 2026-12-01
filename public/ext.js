// Fork UI features, added to app.js's DOM at runtime so they stay out of upstream files; see AGENTS.md.
(function () {
  'use strict';
  var $ = function (s, r) { return (r || document).querySelector(s); };

  var detailPosters = new WeakMap(), historyPosters = new WeakMap();
  function confirmPoster(state, image, url) {
    if (!image) return;
    if (image.complete && image.naturalWidth) state.loaded = url;
    else image.addEventListener('load', function () { state.loaded = url; }, { once: true });
  }
  window.tvbHistoryPoster = function (info, site, vod, id, history, normTitle) {
    if (!info) return '';
    var state = detailPosters.get(info);
    var loaded = state && state.heading === $('h1', info) && state.loaded;
    var title = normTitle(vod.vod_name), repo = site.split('|')[0];
    var key = JSON.stringify([site, String(id)]), saved = historyPosters.get(info);
    var titleKey = title && JSON.stringify(['title', repo, title]);
    if (loaded) {
      if (!saved) historyPosters.set(info, saved = new Map());
      saved.set(key, loaded);
      if (titleKey) saved.set(titleKey, loaded);
      return loaded;
    }
    var previous = saved && (saved.get(key) || (titleKey && saved.get(titleKey)));
    if (previous) return previous;
    if (!history || !history.vod_pic) return '';
    if (history.site === site && String(history.vod_id) === String(id)) return history.vod_pic;
    return title && title === normTitle(history.vod_name) && history.site.split('|')[0] === repo ? history.vod_pic : '';
  };
  document.addEventListener('tvb:poster-missing', function (e) {
    var state = detailPosters.get(e.target.closest('#info'));
    if (state) { state.missing = true; state.useNext(); }
  });
  window.tvbDetailPoster = function (info, primary, sources, img) {
    if (!info) return;
    var heading = $('h1', info), state = detailPosters.get(info);
    if (!state || state.heading !== heading) {
      var image = $('.iposter img', info);
      state = { heading: heading, tried: new Set([String(primary || '').trim()]), missing: !image };
      detailPosters.set(info, state);
      confirmPoster(state, image, primary);
    }
    state.useNext = function () {
      if (!state.missing) return;
      var pic;
      sources.some(function (c) {
        if (c.s < 100) return false;
        pic = [c.d && c.d.vod.vod_pic, c.v.vod_pic].map(function (url) { return String(url || '').trim(); })
          .find(function (url) { return url && !state.tried.has(url); });
        return !!pic;
      });
      if (!pic) return;
      state.tried.add(pic); state.missing = false;
      var poster = $('.iposter', info);
      if (!poster) { poster = document.createElement('div'); poster.className = 'iposter'; info.prepend(poster); }
      poster.innerHTML = img(pic);
      confirmPoster(state, $('img', poster), pic);
    };
    state.useNext();
  };

  // Track media events in capture phase because they do not bubble.
  var playTrace = new WeakMap();
  var playReasons = { '频繁卡顿': 'frequent-waiting', '播放卡住': 'stalled', '加载超时': 'startup-timeout', 'flv 播放器加载失败': 'flv-script' };
  ['emptied', 'timeupdate', 'seeking', 'seeked', 'tvb:play-failure'].forEach(function (event) {
    document.addEventListener(event, function (e) {
      var v = e.target;
      if (v.tagName !== 'VIDEO' || v.id !== 'vd') return;
      var s = playTrace.get(v);
      if (!s || event === 'emptied') { s = { position: null, seek: null }; playTrace.set(v, s); }
      if (event === 'timeupdate' && !v.seeking && !(s.seek && s.seek.active)) s.position = v.currentTime;
      if (event === 'seeking') s.seek = { from: s.position, to: v.currentTime, at: Date.now(), active: true };
      if (event === 'seeked') {
        if (s.seek) s.seek.active = false;
        s.position = v.currentTime;
      }
      if (event !== 'tvb:play-failure') return;
      var seek = s.seek, d = e.detail, why = d.why;
      var reason = playReasons[why] || (why.indexOf('HLS ') === 0 ? 'hls' : why.indexOf('FLV ') === 0 ? 'flv' : 'media-error');
      var payload = { reason: reason, hlsDetail: reason === 'hls' ? why.slice(4) : null,
        transport: d.transport, proxySegments: d.proxySegments, mediaType: d.mediaType, started: d.started, waits: d.waits,
        position: v.currentTime, seeking: v.seeking, readyState: v.readyState, mediaError: v.error && v.error.code,
        seekFrom: seek && seek.from, seekTo: seek && seek.to, seekAgeMs: seek && Date.now() - seek.at
      };
      fetch('/api/player-diagnostics', { method: 'POST', credentials: 'same-origin', keepalive: true,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }).catch(function () {});
    }, true);
  });

  // 站点 is a content view like 电影, so it is a category tab; app.js markNav highlights it by data-k.
  var lastCat = $('#topCats a:last-of-type');
  if (lastCat) {
    var a = document.createElement('a');
    a.href = '#/browse'; a.setAttribute('data-k', 'browse'); a.textContent = '站点';
    lastCat.after(a);
  }

  var css = document.createElement('style');
  css.textContent = '.ext-cfg textarea{min-height:80px;resize:vertical;font:12px monospace}' +
    // native arrows overlap the pill border and long text
    '#repoSel,.pbtns select,.bar select{-webkit-appearance:none;appearance:none;padding-right:28px;text-overflow:ellipsis;' +
    'background-image:url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 10 6%27%3E%3Cpath d=%27M1 1l4 4 4-4%27 fill=%27none%27 stroke=%27%23a4a8b3%27 stroke-width=%271.5%27/%3E%3C/svg%3E");' +
    'background-repeat:no-repeat;background-position:right 11px center;background-size:10px 6px}' +
    '.pbtns select{padding-left:14px}' +
    // logo text is just "TVBox": the header row has no width to spare
    '.logo span{display:none}' +
    // below 1028px the one-row header cuts category tabs; the clock's 53px goes to them (upstream hides it below 761px)
    '@media(max-width:1027px){#clock{display:none}}' +
    '.hitem .ext-src{display:inline-block;margin-right:6px;padding:0 6px;border-radius:6px;font-size:11px;background:var(--grad,#2f7cf6);color:#fff;vertical-align:1px}' +
    'html:has(.ext-web-fs){overflow:hidden}#app:has(.ext-web-fs){animation:none}' +
    'html:has(.ext-web-fs) #top,.detail:has(>.ext-web-fs)>.side{visibility:hidden}' +
    '#app .detail>.ext-web-fs{position:fixed;inset:0;z-index:50;display:flex;flex-direction:column;background:#000}' +
    '.ext-web-fs>#pl{flex:1;min-height:0;height:auto;aspect-ratio:auto;margin:0;padding:0;border-radius:0;box-shadow:none}' +
    '.ext-web-fs>#pl video{object-fit:contain}' +
    '.ext-web-fs>.pbtns{justify-content:center;margin:0;padding:8px 8px max(8px,env(safe-area-inset-bottom))}' +
    '.ext-web-fs>:not(#pl):not(.pbtns),.ext-web-fs #bSwitch,.ext-web-fs #bFav{display:none}' +
    // Linux Chrome styles the option popup from page CSS: light text on a light popup without this
    'select{color-scheme:dark}select option{background-color:#1d2025;color:#f2f3f5}select option:disabled{color:#6b6f78}';
  document.head.appendChild(css);

  var siteNames = {}; // repo -> Promise of {siteKey: name}
  function siteName(repo, key) {
    siteNames[repo] = siteNames[repo] || fetch('/api/sites?repo=' + encodeURIComponent(repo), { credentials: 'same-origin' })
      .then(function (r) { return r.json(); })
      .then(function (j) { var m = {}; (j.sites || []).forEach(function (s) { m[s.key] = s.name; }); return m; })
      .catch(function () { return {}; });
    return siteNames[repo].then(function (m) { return m[key] || key; });
  }
  function markSources() {
    [].forEach.call(document.querySelectorAll('#app .vod[data-hist]:not([data-ext-src]), #app .hitem:not([data-ext-src])'), function (el) {
      el.setAttribute('data-ext-src', '1');
      var repo = el.getAttribute('data-repo'), key = el.getAttribute('data-site');
      if (!repo || !key) return;
      siteName(repo, key).then(function (name) {
        var tag = document.createElement('span');
        tag.textContent = name;
        if (el.classList.contains('hitem')) {
          var t = $('.t > div', el); if (!t) return;
          tag.className = 'ext-src'; t.insertBefore(tag, t.firstChild);
        } else {
          var pic = $('.pic', el); if (!pic || $('.site', pic)) return;
          tag.className = 'site'; pic.appendChild(tag);
        }
      });
    });
  }

  var defaultTitle = document.title;
  document.addEventListener('loadedmetadata', function (e) {
    if (e.target.id !== 'vd') return;
    var rate = $('#bRate');
    if (rate) e.target.playbackRate = Number(rate.value);
  }, true);
  document.addEventListener('ratechange', function (e) {
    var video = e.target;
    // Loading a new source can reset playbackRate before metadata is available.
    if (video.id !== 'vd' || !video.readyState) return;
    var rate = $('#bRate'), speed = video.playbackRate;
    if (!rate || !Number.isFinite(speed) || speed <= 0) return;
    var value = String(speed);
    if (!rate.querySelector('option[value="' + value + '"]')) rate.add(new Option(value + 'x', value));
    rate.value = value;
  }, true);
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' || document.fullscreenElement || document.webkitFullscreenElement) return;
    var exit = $('.ext-web-fs .ext-web-fs-btn');
    if (exit) { e.preventDefault(); exit.click(); exit.focus(); }
  });
  function updatePlayerControls() {
    var name = $('#nowp'), ep = $('#eps .ep.on');
    var title = name ? name.textContent.trim() : '';
    var episode = ep ? ep.textContent.trim() : '';
    if (/^\d+$/.test(episode)) episode = '第' + episode.padStart(2, '0') + '集';
    if (title && episode && episode !== title) title += ' ' + episode;
    if (document.title !== (title || defaultTitle)) document.title = title || defaultTitle;

    var rate = $('#bRate');
    if (rate && !rate.querySelector('option[value="1.75"]')) {
      rate.add(new Option('1.75x', '1.75'), rate.querySelector('option[value="2"]'));
    }
    var player = $('#pl'), fullscreen = $('#bFs');
    if (player && fullscreen && !$('.ext-web-fs-btn', fullscreen.parentElement)) {
      var button = document.createElement('button');
      button.type = 'button'; button.className = 'ext-web-fs-btn'; button.textContent = '网页全屏';
      button.onclick = function () {
        var active = player.parentElement.classList.toggle('ext-web-fs');
        button.textContent = active ? '退出网页全屏' : '网页全屏';
      };
      fullscreen.after(button);
    }
  }
  new MutationObserver(function () { markSources(); updatePlayerControls(); }).observe($('#app'), { childList: true, subtree: true }); // app.js rebuilds #app on every navigation
  updatePlayerControls();

  // Admin items in the ☰ menu: #navLinks cannot shrink, and on phones .pref must fit upstream's 110px slot.
  function addButton() { // rechecked when the login dialog closes: app.js logs in without a reload
    if ($('.ext-add')) return;
    fetch('/api/me', { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (j) {
      var pw = $('#pwBtn');
      if (!j.user || !j.user.is_admin || !pw || $('.ext-add')) return;
      [['ext-add', '添加配置', openAdd], ['ext-refresh', '刷新配置', refreshConfig]].forEach(function (d) {
        var item = document.createElement('a');
        item.href = 'javascript:void 0'; item.className = d[0]; item.textContent = d[1];
        pw.parentNode.insertBefore(item, pw);
        item.onclick = function () { $('#menu').classList.add('hidden'); d[2](); };
      });
    }).catch(function () { });
  }

  function note(msg, ms) { // same look as app.js toast()
    var d = document.createElement('div'); d.textContent = msg; $('#toast').appendChild(d);
    setTimeout(function () { d.remove(); }, ms || 4000);
    return d;
  }

  // Re-fetches the selected config (same as the admin page's 刷新), then reloads so sites and views use it.
  function refreshConfig() {
    var repo = $('#repoSel').value; // "" while the list loads or after it failed
    if (!repo) { note('配置列表还在加载，请稍后再试'); return; }
    var busy = note('刷新配置中…', 60000);
    fetch('/api/configs/' + encodeURIComponent(repo) + '/refresh', { method: 'POST', credentials: 'same-origin' })
      .then(function (r) { return r.json(); })
      .then(function (j) { if (j.error) throw new Error(j.error); location.reload(); })
      .catch(function (e) { busy.remove(); note('刷新失败：' + e.message); });
  }
  addButton();
  var login = $('#loginView');
  if (login) new MutationObserver(function () { if (login.classList.contains('hidden')) addButton(); }).observe(login, { attributes: true, attributeFilter: ['class'] });

  function openAdd() {
    if ($('.ext-cfg')) return;
    var m = document.createElement('div');
    m.className = 'modal ext-cfg';
    m.innerHTML = '<form class="card"><h2>添加配置</h2>' +
      '<input name="url" placeholder="配置地址（TVBox / FongMi 接口）">' +
      '<input name="name" placeholder="名称（可选）">' +
      '<textarea name="content" placeholder="或粘贴配置 JSON（可选）"></textarea>' +
      '<div class="row"><button type="submit">添加</button><button type="button" class="ghost" data-close>取消</button></div>' +
      '<p class="err"></p></form>';
    document.body.appendChild(m);
    var f = $('form', m), err = $('.err', m);
    var closed = false; // cancelled mid-request: do not switch
    $('[data-close]', m).onclick = function () { closed = true; m.remove(); };
    var submit = $('button[type=submit]', m);
    f.onsubmit = function (e) {
      e.preventDefault();
      if (submit.disabled) return;
      var b = { url: f.url.value.trim(), name: f.name.value.trim(), content: f.content.value.trim() };
      err.textContent = '加载配置中…';
      submit.disabled = true;
      fetch('/api/configs', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          if (j.error) { err.textContent = j.error; submit.disabled = false; return; }
          if (closed) return;
          // switch like FongMi; app.js reads the selected repo from localStorage 'repo'
          err.textContent = '已添加并切换：' + j.info;
          try { localStorage.setItem('repo', j.repo); } catch (e2) { }
          setTimeout(function () { location.hash = '#/browse'; location.reload(); }, 800);
        })
        .catch(function (e2) { err.textContent = e2.message; submit.disabled = false; });
    };
  }
})();
