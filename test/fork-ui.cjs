// node test/fork-ui.cjs <web base> <admin password> [cdp url]: public/ext.js in a real browser; see AGENTS.md.
const path = require('node:path');
const assert = require('node:assert/strict');
const { chromium } = require(path.join(__dirname, '..', 'sniffer', 'node_modules', 'playwright-core'));
const [WEB, PW, CDP] = process.argv.slice(2);
const USER = process.env.ADMIN_USER || 'admin';
const ADMIN = (process.env.ADMIN_PATH || 'admin').replace(/^\/+|\/+$/g, '');

(async () => {
  const b = CDP ? await chromium.connectOverCDP(CDP) : await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium-headless-shell' });
  const ctx = await b.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  // slow poster fetches through /img can fill the 6 per-host connections and stall navigations
  await page.route(/\/img\?/, (r) => r.abort());
  await page.addInitScript(() => { document.addEventListener('play', (e) => { e.target.muted = true; }, true); });
  const go = (h) => page.goto(WEB + '/' + h, { waitUntil: 'domcontentloaded' });
  let addedConfig = null, added = null;
  try {
    // login through the dialog, without a reload: the 添加配置 menu item must still appear
    await go('');
    await page.waitForSelector('#loginForm', { state: 'visible' });
    await page.fill('#loginForm [name=username]', USER); await page.fill('#loginForm [name=password]', PW);
    await page.click('#loginForm button[type=submit]');
    await page.waitForSelector('#menu .ext-add', { state: 'attached', timeout: 15000 });
    console.log('ok 添加配置 in the menu after dialog login');

    // hold /api/sites to force the #/browse load race
    let release; const held = new Promise((r) => { release = r; });
    await page.route(/\/api\/sites\?/, async (r) => { await held; await r.continue(); });
    await page.evaluate(() => { location.hash = '#/history'; });
    await page.reload({ waitUntil: 'domcontentloaded' });
    const histLen = await page.evaluate(() => history.length);
    await page.evaluate(() => { location.hash = '#/browse?site=nonexistent_keep_me'; });
    await page.waitForTimeout(2000);
    assert.equal(await page.$$eval('#siteSel option', (o) => o.length), 0, 'race not reproduced');
    release(); await page.unroute(/\/api\/sites\?/);
    await page.waitForFunction(() => document.querySelectorAll('#siteSel option').length > 0, null, { timeout: 20000 });
    assert.match(await page.evaluate(() => location.hash), /site=nonexistent_keep_me/, 'route params lost');
    assert.ok(await page.evaluate(() => history.length) <= histLen + 1, 'extra history entries');
    console.log('ok 站点 page waits for the config list');

    // needs 2+ configs; app.js toasts only outside #/browse
    assert.equal(await page.$eval('label.pref', (l) => [...l.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim()), '', 'picker label text is back');
    await page.evaluate(() => { location.hash = '#/history'; });
    const cur = await page.$eval('#repoSel', (s) => s.selectedIndex);
    await page.selectOption('#repoSel', { index: cur === 0 ? 1 : 0 });
    await page.waitForFunction(() => /配置：/.test(document.querySelector('#toast').textContent), null, { timeout: 10000 });
    assert.ok(!(await page.evaluate(() => document.body.innerText.includes('首选源'))), '首选源 still shown');
    await page.selectOption('#repoSel', { index: cur });
    console.log('ok 首选源 -> 配置');
    await page.click('#topCats a[data-k="browse"]');
    await page.waitForFunction(() => document.querySelector('#topCats a[data-k="browse"]').classList.contains('on'), null, { timeout: 5000 });
    await page.waitForFunction(() => document.querySelectorAll('#siteSel option').length > 0, null, { timeout: 20000 });

    for (const sel of ['#repoSel', '#siteSel']) assert.equal(await page.$eval(sel, (s) => getComputedStyle(s).appearance), 'none', sel);
    console.log('ok select arrows');

    await page.click('#menuBtn'); await page.click('#menu .ext-add');
    assert.ok(await page.$eval('#menu', (m) => m.classList.contains('hidden')), 'menu left open');
    await page.fill('.ext-cfg [name=url]', 'http://127.0.0.1:1/none');
    await page.click('.ext-cfg button[type=submit]');
    await page.waitForFunction(() => /失败/.test(document.querySelector('.ext-cfg .err').textContent), null, { timeout: 15000 });
    assert.equal(await page.$eval('.ext-cfg button[type=submit]', (x) => x.disabled), false, 'submit not re-enabled after error');
    await page.fill('.ext-cfg [name=url]', '');
    await page.fill('.ext-cfg [name=name]', 'fork-ui-test');
    await page.fill('.ext-cfg [name=content]', JSON.stringify({ sites: [{ key: 'fork_ui', name: 'fork UI CMS', type: 1, api: 'https://example.com/api.php/provide/vod/' }] }));
    // cleanup id from the response, not from UI state that may never arrive
    added = page.waitForResponse((r) => /\/api\/configs$/.test(r.url()) && r.request().method() === 'POST');
    added.catch(() => {});
    await page.click('.ext-cfg button[type=submit]');
    assert.equal(await page.$eval('.ext-cfg button[type=submit]', (x) => x.disabled), true, 'submit not disabled while adding');
    const addedRepo = (await (await added).json()).repo;
    addedConfig = String(addedRepo || '').split('.')[0] || null;
    await page.waitForFunction(() => document.querySelectorAll('#siteSel option').length > 0 && /fork UI CMS/.test(document.querySelector('#siteSel').textContent), null, { timeout: 20000 });
    assert.equal(await page.$eval('#repoSel', (s) => s.value), addedRepo);
    assert.equal(await page.$eval('#repoSel', (s) => s.options[s.selectedIndex].text), 'fork-ui-test');
    console.log('ok add config switches to it (config ' + addedConfig + ')');

    const hit = await page.evaluate(async () => {
      for (const r of (await (await fetch('/api/repos')).json()).repos) {
        const sites = ((await (await fetch('/api/sites?repo=' + r.id)).json()).sites || []).filter((x) => x.supported && x.kind === 'cms');
        for (const s of sites.slice(0, 3)) {
          const h = await (await fetch('/api/home?repo=' + r.id + '&site=' + encodeURIComponent(s.key))).json();
          if (h.list && h.list[0]) return { repo: r.id, site: s.key, id: h.list[0].vod_id };
        }
      }
      return null;
    });
    assert.ok(hit, 'no CMS site with a home list');
    await go('#/detail?' + new URLSearchParams({ repo: hit.repo, site: hit.site, id: hit.id }));
    await page.waitForSelector('#lines .tab', { timeout: 60000 });
    const lines = await page.evaluate(() => {
      const box = document.querySelector('#lines').getBoundingClientRect();
      return { visible: !!document.querySelector('#lines').offsetParent,
        clipped: [...document.querySelectorAll('#lines .tab')].some((t) => { const r = t.getBoundingClientRect(); return r.top < box.top || r.bottom > box.bottom; }) };
    });
    assert.ok(lines.visible, 'line picker hidden'); assert.ok(!lines.clipped, 'line tabs clipped');
    console.log('ok line picker visible, not clipped');

    assert.deepEqual(errors, [], 'page errors');
    console.log('fork ui checks passed');
  } finally {
    // each step guarded: the context must always close (over CDP it lives in the user's browser)
    if (!addedConfig && added) {
      try { addedConfig = String((await (await added).json()).repo || '').split('.')[0] || null; } catch { /* nothing was added */ }
    }
    if (addedConfig) {
      try {
        const r = await ctx.request.delete(`${WEB}/${ADMIN}/api/configs/${addedConfig}`);
        if (r.status() !== 200) console.error('cleanup: delete config', addedConfig, '->', r.status());
      } catch (e) { console.error('cleanup: delete config', addedConfig, 'failed:', e.message); }
    }
    try { await ctx.close(); } catch (e) { console.error('cleanup: close context failed:', e.message); } // never close a CDP browser
    if (!CDP) try { await b.close(); } catch { /* exiting anyway */ }
  }
})().then(() => process.exit(0), (e) => { console.error('FAIL', e.message); process.exit(1); });
