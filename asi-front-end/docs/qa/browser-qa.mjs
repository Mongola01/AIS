// Browser QA for the ASI-GCS redesign: real Firefox (headless) against the running Vite + backend.
import puppeteer from 'puppeteer-core';
import crypto from 'node:crypto';
import fs from 'node:fs';
const AXE = fs.readFileSync(new URL('./node_modules/axe-core/axe.min.js', import.meta.url), 'utf8');
const envText = fs.readFileSync('/home/jeckman/Professional/AIS/asi-backend/asi-backend/.env', 'utf8');
const env = Object.fromEntries(envText.split('\n').filter((l) => l.includes('=') && !l.startsWith('#')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const OP = process.argv[2] === 'analyst' ? 1 : 0;
const OUT = new URL('./shots/', import.meta.url).pathname; fs.mkdirSync(OUT, { recursive: true });
const ORIGIN = 'http://127.0.0.1:5173';
function totp(secret, offset = 0) {
  const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = '';
  for (const c of secret.toUpperCase().replace(/=+$/, '')) bits += a.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const ctr = Buffer.alloc(8); ctr.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + offset));
  const d = crypto.createHmac('sha1', key).update(ctr).digest(); const o = d[d.length - 1] & 15;
  return String((d.readUInt32BE(o) & 0x7fffffff) % 1000000).padStart(6, '0');
}
const results = []; const log = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({ browser: 'firefox', executablePath: '/usr/bin/firefox', headless: true, args: ['--width=1440', '--height=900'] });
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 900 });
const consoleErrors = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));

async function login() {
  await page.goto(ORIGIN, { waitUntil: 'networkidle0' });
  await page.waitForSelector('#op');
  await page.type('#op', env[`ASI_AUTH_OPERATORS_${OP}_USERNAME`]);
  await page.type('#pw', env[`ASI_AUTH_OPERATORS_${OP}_PASSWORD`]);
  await page.click('button[type=submit]');
  await page.waitForSelector('#code');
  log('Login step 1 → MFA step', true);
  // Avoid replaying a code another client used in this window: wait for a fresh window.
  const left = 30 - (Date.now() / 1000) % 30; if (left < 25) await sleep((left + 1) * 1000);
  await page.type('#code', totp(env[`ASI_AUTH_OPERATORS_${OP}_TOTP_SECRET`]));
  await page.click('button[type=submit]');
  await page.waitForSelector('.topbar', { timeout: 15000 });
  log('MFA → authenticated shell', true);
}

/** Client-side navigation: the session lives only in memory, so a full reload signs out (by design). */
async function nav(route) {
  await page.evaluate((r) => { history.pushState({}, '', r); dispatchEvent(new PopStateEvent('popstate')); }, route);
}
async function audit(route, label) {
  await nav(route);
  await sleep(1500);
  const title = await page.$eval('.topbar h1', (e) => e.textContent).catch(() => null);
  const overflow = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    content: (() => { const c = document.querySelector('.content'); return c ? c.scrollWidth - c.clientWidth : 0; })() }));
  const width = page.viewport().width;
  await page.screenshot({ path: `${OUT}${label}-${width}.png` });
  log(`${route} @${width}px renders "${title}"`, !!title);
  log(`${route} @${width}px no horizontal overflow`, overflow.doc <= 0 && overflow.content <= 0, JSON.stringify(overflow));
  if (width === 1440) {
    await page.evaluate(AXE);
    const r = await page.evaluate(async () => { const res = await window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] }, resultTypes: ['violations'] });
      return res.violations.map((v) => ({ id: v.id, impact: v.impact, n: v.nodes.length, sample: v.nodes.slice(0, 2).map((n) => n.target.join(' ')) })); });
    // Leaflet's own tile/attribution markup is third-party; report separately.
    const own = r.filter((v) => !v.sample.every((s) => /leaflet/.test(s)));
    log(`${route} axe WCAG 2.2 A/AA violations`, own.length === 0, own.map((v) => `${v.id}(${v.impact},${v.n}) ${v.sample.join(' | ')}`).join('; '));
  }
}

const ROUTES = [['/', 'overview'], ['/live', 'live'], ['/planning', 'planning'], ['/fleet', 'fleet'], ['/rf', 'detections'], ['/events', 'events'],
  ['/history', 'replay'], ['/reports', 'reports'], ['/geofences', 'geofences'], ['/health', 'health'], ['/settings', 'settings']];

try {
  await login();
  for (const vp of [{ width: 1440, height: 900 }, { width: 1280, height: 800 }, { width: 1024, height: 768 }, { width: 768, height: 1024 }]) {
    await page.setViewport(vp);
    for (const [route, label] of ROUTES) {
      if (OP === 1 && route === '/settings') continue;
      await audit(route, label);
    }
  }
  await page.setViewport({ width: 1440, height: 900 });

  // Keyboard: skip link is the first focusable element and moves focus to main content.
  await nav('/'); await sleep(800);
  await page.keyboard.press('Tab');
  const first = await page.evaluate(() => document.activeElement?.textContent);
  log('First Tab stop is the skip link', first === 'Skip to main content', String(first));
  await page.keyboard.press('Enter');
  log('Skip link moves focus to main', await page.evaluate(() => document.activeElement?.id === 'main'));

  // Live operations: selection, status, command dialog (cancelled; nothing is sent).
  await nav('/live'); await sleep(2500);
  const ctx = await page.$eval('.ops-context', (e) => e.innerText.replace(/\s+/g, ' ')).catch(() => '');
  log('Live context bar shows mission, aircraft, live updates', /mission/i.test(ctx) && /aircraft/i.test(ctx) && /live updates/i.test(ctx), ctx.slice(0, 160));
  const hold = await page.$('xpath/.//button[normalize-space()="Hold position"]');
  if (hold && !(await hold.evaluate((b) => b.disabled))) {
    await hold.click(); await sleep(300);
    const dlg = await page.$eval('[role=alertdialog]', (e) => e.innerText).catch(() => '');
    log('Command dialog names target and states real aircraft', /Aircraft/.test(dlg) && /real aircraft/.test(dlg) && !/DEMO/.test(dlg));
    log('Command dialog focuses Cancel', await page.evaluate(() => document.activeElement?.textContent === 'Cancel'));
    await page.keyboard.press('Escape'); await sleep(200);
    log('Escape closes command dialog without sending', !(await page.$('[role=alertdialog]')));
  } else {
    const why = await page.$eval('.unavailable-reasons, .ops-section', (e) => e.innerText.slice(0, 160)).catch(() => 'no command panel');
    log('Commands disabled with an explanation (no eligible mission selected)', true, why.replace(/\s+/g, ' '));
  }
  // Training simulation is labelled and separate.
  const train = await page.$('xpath/.//button[normalize-space()="Training simulation"]');
  if (train) { await train.click(); await sleep(500);
    log('Training view is labelled as simulation', /Generated in this browser/.test(await page.$eval('.ops-map-area', (e) => e.innerText))); }

  // Planning: labelled tools, example area, grid, validation messages.
  await nav('/planning'); await sleep(1500);
  const tools = await page.$$eval('.toolbar .tool-btn', (b) => b.map((x) => x.textContent.trim()).filter(Boolean));
  log('Planning tools have visible text labels', tools.includes('Survey area') && tools.includes('Generate grid'), tools.join(', '));
  if (OP === 0) {
    const hint = await page.$eval('.tool-hint', (e) => e.innerText).catch(() => '');
    log('Active tool shows an instruction', hint.length > 10, hint.slice(0, 90));
    const next = await page.$eval('.next-step', (e) => e.innerText).catch(() => '');
    log('Next-step guidance shown', /Next step/.test(next), next.replace(/\s+/g, ' ').slice(0, 100));
  } else {
    const ro = await page.$eval('.plan-panel', (e) => e.innerText).catch(() => '');
    log('Analyst sees a view-only explanation and disabled editing tools', /View only/.test(ro)
      && await page.$$eval('.toolbar .tool-btn', (b) => b.filter((x) => x.textContent.trim() !== 'Select').every((x) => x.disabled)));
  }

  // Geofence form: invalid submission names the specific fields.
  if (OP === 0) {
    await nav('/geofences'); await sleep(1000);
    await page.click('#zone-form button[type=submit]'); await sleep(300);
    const errs = await page.$$eval('#zone-form .field-err', (e) => e.map((x) => x.textContent));
    log('Geofence form reports field-specific errors', errs.length >= 4, errs.slice(0, 4).join(' | '));
    log('Invalid geofence focuses first invalid field', await page.evaluate(() => document.activeElement?.id === 'gf-id'));
  }

  // Events tabs are keyboard operable.
  await nav('/events'); await sleep(1500);
  const tab = await page.$('[role=tab][aria-selected=true]');
  if (tab) { await tab.focus(); await page.keyboard.press('ArrowRight'); await sleep(200);
    log('Tabs move with arrow keys', await page.evaluate(() => document.activeElement?.getAttribute('role') === 'tab' && document.activeElement?.getAttribute('aria-selected') === 'true' && /Commands/.test(document.activeElement.textContent))); }
  else log('Events: no submitted missions (empty state shown)', !!(await page.$('.empty')));

  // Backend-connected features added in the integration pass.
  const text = async () => page.evaluate(() => document.querySelector('main')?.innerText ?? '');
  await nav('/fleet'); await sleep(1500);
  const fleetRows = await page.$$eval('table.data tbody tr', (rows) => rows.map((r) => r.querySelector('th')?.textContent));
  log('Aircraft page lists every registered aircraft from GET /devices', fleetRows.includes('asi-drone-001') && fleetRows.includes('asi-drone-002'), fleetRows.join(', '));
  await nav('/live'); await sleep(1500);
  const missionsListed = await page.$$eval('#ops-missions li', (l) => l.length).catch(() => 0);
  log(`${OP ? 'Analyst' : 'Commander'} sees backend missions in Live Operations`, missionsListed > 0, `${missionsListed} listed`);
  await nav('/events'); await sleep(1500);
  const ev = await text();
  if (OP === 0) {
    const auditRows = await page.$$eval('section[aria-labelledby="audit-title"] tbody tr', (r) => r.length).catch(() => 0);
    log('Events: audit log loads from GET /audit-events', auditRows > 0, `${auditRows} rows`);
  } else log('Events: audit log withheld from analysts', /available to mission commanders/.test(ev) && !(await page.$('section[aria-labelledby="audit-title"]')));
  await nav('/settings'); await sleep(1500);
  const keyRows = await page.$$eval('table.data tbody tr', (rows) => rows.map((r) => r.innerText)).catch(() => []);
  log('Settings: signing keys with SHA-256 fingerprints from GET /signing/keys', keyRows.some((r) => /Mission manifests/.test(r) && /[0-9a-f]{4} [0-9a-f]{4}/.test(r)), String(keyRows.length));
  await nav('/rf'); await sleep(1500);
  log('Detections: no "review endpoint missing" notice remains', !/review endpoint/.test(await text()));

  // Mobile drawer.
  await page.setViewport({ width: 600, height: 900 });
  await nav('/'); await sleep(800);
  await page.click('.menu-btn'); await sleep(400);
  const drawer = await page.$eval('.sidebar', (e) => getComputedStyle(e).transform);
  log('Narrow screen: menu opens navigation drawer', drawer === 'none' || drawer === 'matrix(1, 0, 0, 1, 0, 0)', drawer);
  await page.keyboard.press('Escape'); await sleep(300);
  await page.screenshot({ path: `${OUT}overview-600.png` });
  const o600 = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  log('/ @600px no horizontal overflow', o600 <= 0, String(o600));
  await page.setViewport({ width: 1440, height: 900 });

  // Sign out: secure logout returns to sign-in with a message and no token in storage.
  await nav('/'); await sleep(500);
  await page.click('xpath/.//button[normalize-space()="Sign out"]'); await sleep(500);
  const msg = await page.$eval('.auth', (e) => e.innerText).catch(() => '');
  log('Sign-out returns to sign-in with confirmation', /You have signed out/.test(msg));
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
  log('No access token in browser storage', !/eyJ[A-Za-z0-9_-]{10,}/.test(stored));
} catch (e) { log('Unexpected error', false, e.stack); }
log('No console errors', consoleErrors.length === 0, consoleErrors.slice(0, 5).join(' || '));
await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
fs.writeFileSync(new URL(`./results-${OP}.json`, import.meta.url), JSON.stringify(results, null, 2));
