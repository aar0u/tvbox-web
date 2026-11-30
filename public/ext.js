// Fork UI features, added to app.js's DOM at runtime so they stay out of upstream files; see AGENTS.md.
(function () {
  'use strict';
  var $ = function (s, r) { return (r || document).querySelector(s); };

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
    '.hitem .ext-src{display:inline-block;margin-right:6px;padding:0 6px;border-radius:6px;font-size:11px;background:var(--grad,#2f7cf6);color:#fff;vertical-align:1px}' +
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

  new MutationObserver(markSources).observe($('#app'), { childList: true, subtree: true }); // app.js rebuilds #app on every navigation

  // In the ☰ menu: #navLinks cannot shrink, and on phones .pref must fit upstream's 110px slot.
  function addButton() { // rechecked when the login dialog closes: app.js logs in without a reload
    if ($('.ext-add')) return;
    fetch('/api/me', { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (j) {
      var pw = $('#pwBtn');
      if (!j.user || !j.user.is_admin || !pw || $('.ext-add')) return;
      var item = document.createElement('a');
      item.href = 'javascript:void 0'; item.className = 'ext-add'; item.textContent = '添加配置';
      pw.parentNode.insertBefore(item, pw);
      item.onclick = function () { $('#menu').classList.add('hidden'); openAdd(); };
    }).catch(function () { });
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
