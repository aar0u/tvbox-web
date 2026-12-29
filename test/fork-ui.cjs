// node test/fork-ui.cjs <web base> [cdp url]: public/ext.js in a real browser, against a server with AUTH=off; see AGENTS.md.
const path = require('node:path');
const assert = require('node:assert/strict');
const { chromium } = require(path.join(__dirname, '..', 'sniffer', 'node_modules', 'playwright-core'));
const [WEB, CDP] = process.argv.slice(2);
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
  let addedConfig = null;
  try {
    await go('');
    await page.waitForSelector('#menu .ext-admin', { state: 'attached', timeout: 15000 });
    assert.equal(await page.isVisible('#loginForm'), false, 'the server must run with AUTH=off');
    console.log('ok 管理后台 in the menu without login');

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

    const api = `${WEB}/${ADMIN}/api/configs`;
    const content = JSON.stringify({ sites: [{ key: 'fork_ui', name: 'fork UI CMS', type: 1, api: 'https://example.com/api.php/provide/vod/' }] });
    assert.equal((await ctx.request.post(api, { data: { name: 'fork-ui-test', content } })).status(), 200);
    addedConfig = (await (await ctx.request.get(api)).json()).configs.find((c) => c.name === 'fork-ui-test').id;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector(`#repoSel option[value="${addedConfig}"]`, { state: 'attached', timeout: 20000 });
    await page.selectOption('#repoSel', String(addedConfig));
    // app.js reloads the 站点 view by itself
    await page.waitForFunction(() => /fork UI CMS/.test(document.querySelector('#siteSel')?.textContent || ''), null, { timeout: 20000 });
    console.log('ok picking a config switches to it (config ' + addedConfig + ')');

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

    const webFullscreen = page.locator('.ext-web-fs-btn');
    await page.locator('#pl').hover(); // the button sits in the control bar, which hides when idle
    await webFullscreen.click();
    assert.ok(await page.locator('.ext-web-fs').evaluate(el => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return x === 0 && y === 0 && width === innerWidth && height === innerHeight && !document.fullscreenElement;
    }), 'web fullscreen must fill the viewport without native fullscreen');
    assert.equal(await page.locator('#searchInput').isVisible(), false, 'navigation must not be focusable behind the player');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.ext-web-fs').count(), 0);
    console.log('ok web fullscreen fills the page, Esc leaves it');

    const speed = (value) => page.waitForFunction((v) => document.querySelector('#vd').playbackRate === v, value, { timeout: 5000 });
    await page.locator('#pl').hover();
    await page.locator('.ext-rate').click();
    await page.locator('#extRateMenu').getByText('1.5', { exact: true }).click();
    await speed(1.5);
    await page.locator('#extRateMenu').waitFor({ state: 'hidden', timeout: 5000 });
    console.log('ok speed menu opens and sets the speed');

    await page.route(/videojs\.min\.js/, (r) => r.abort());
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('#pl .ext-player-time').waitFor({ state: 'attached', timeout: 60000 }); // ext.js has set up the player
    assert.equal(await page.locator('.ext-bar').count(), 0);
    assert.ok(await page.locator('#vd').evaluate((v) => v.controls), 'native controls must stay without Video.js');
    assert.ok(await page.locator('#bNext').isVisible(), 'the upstream buttons must stay without Video.js');
    await page.selectOption('#bRate', '1.25');
    await speed(1.25);
    console.log('ok native controls without Video.js');

    assert.deepEqual(errors, [], 'page errors');
    console.log('fork ui checks passed');
  } finally {
    // each step guarded: the context must always close (over CDP it lives in the user's browser)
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
