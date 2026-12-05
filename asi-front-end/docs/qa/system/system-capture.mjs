// End-to-end capture: the real console driving the real backend, aircraft agent and PX4 SIH (SIMULATION ONLY).
// Every step goes through the browser UI except the takeoff, which a simulator safety-pilot harness performs on PX4's
// GCS port (as in the Stage 6 tests). Screenshots go to ./system-shots/.
import puppeteer from 'puppeteer-core'; import crypto from 'node:crypto'; import fs from 'node:fs'; import { spawn } from 'node:child_process';
// Run from asi-front-end/docs/qa/system with the whole system up (./run-system.sh --execute-commands) and
// puppeteer-core installed here (npm i puppeteer-core). Paths are relative to the repository root.
const ROOT = new URL('../../../../', import.meta.url).pathname;
const env = Object.fromEntries(fs.readFileSync(`${ROOT}asi-backend/asi-backend/.env`, 'utf8').split('\n').filter((l) => l.includes('=') && !l.startsWith('#')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const OUT = new URL('./screenshots/', import.meta.url).pathname; fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(OUT);
const PY = `${ROOT}asi-aircraft-agent/.venv/bin/python`, PILOT = new URL('./px4_pilot.py', import.meta.url).pathname;
function totp(s) { const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let b = ''; for (const c of s.toUpperCase().replace(/=+$/, '')) b += a.indexOf(c).toString(2).padStart(5, '0');
  const k = Buffer.from(b.match(/.{8}/g).map((x) => parseInt(x, 2))); const t = Buffer.alloc(8); t.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const d = crypto.createHmac('sha1', k).update(t).digest(); const o = d[d.length - 1] & 15; return String((d.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0'); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now(); const log = (m) => console.log(`${new Date().toISOString().slice(11, 19)}Z  ${m}`);
const browser = await puppeteer.launch({ browser: 'firefox', executablePath: '/usr/bin/firefox', headless: true });
const page = await browser.newPage(); await page.setViewport({ width: 1440, height: 900 });
const errors = []; page.on('pageerror', (e) => errors.push(e.message));
let n = 0; const shot = async (name, full = false) => { const f = `${String(++n).padStart(2, '0')}-${name}.png`; await page.screenshot({ path: OUT + f, fullPage: full }); log(`screenshot ${f}`); };
const nav = async (r) => { await page.evaluate((x) => { history.pushState({}, '', x); dispatchEvent(new PopStateEvent('popstate')); }, r); await sleep(2500); };
const clickText = async (text, scope = '') => { const el = await page.waitForSelector(`xpath/${scope}//button[normalize-space()="${text}"]`, { timeout: 15000 });
  await el.evaluate((b) => b.scrollIntoView({ block: 'center' })); await sleep(200); await el.click(); };   // centred: toasts sit in the bottom corner
const waitText = async (re, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { if (re.test(await page.evaluate(() => document.body.innerText))) return true; await sleep(1000); } return false; };
const pilot = (cmd) => new Promise((res) => { const p = spawn(PY, [PILOT, cmd]); let out = ''; p.stdout.on('data', (d) => { out += d; }); p.on('close', () => res(out.trim())); });

// Sign in (operator credentials and TOTP from the backend .env; never printed).
const left = 30 - (Date.now() / 1000) % 30; if (left < 15) await sleep((left + 1) * 1000);
await page.goto('http://127.0.0.1:5173', { waitUntil: 'networkidle0' });
await shot('sign-in');
await page.type('#op', env.ASI_AUTH_OPERATORS_0_USERNAME); await page.type('#pw', env.ASI_AUTH_OPERATORS_0_PASSWORD); await page.click('button[type=submit]'); await sleep(1200);
await page.type('#code', totp(env.ASI_AUTH_OPERATORS_0_TOTP_SECRET)); await page.click('button[type=submit]'); await sleep(3000);
log('signed in as commander');

await nav('/fleet'); await waitText(/Connected/); await shot('aircraft-connected');
await nav('/'); await shot('overview-live-aircraft');

// Authorise the simulator's airspace (the backend refuses to sign missions without an authoritative zone).
await nav('/geofences');
const fill = async (sel, v) => { await page.click(sel, { count: 3 }); await page.keyboard.press('Backspace'); await page.type(sel, v); };
await fill('#gf-id', 'sih-sim-area-01');
await fill('#gf-name', 'PX4 SIH simulation test area');
await fill('#gf-points', '47.3857, 8.5276\n47.4097, 8.5276\n47.4097, 8.5636\n47.3857, 8.5636');
await fill('#gf-maxAltM', '120');
await fill('#gf-sourceAuthority', 'ASI simulation (not a real authorisation)');
await fill('#gf-sourceVersion', 'sim-1');
await clickText('Save zone'); await waitText(/Active zones \(1\)|PX4 SIH simulation test area/, 20000); await sleep(1000);
await shot('geofence-simulation-area');

// Plan a mission near the SIH home position, through the planning UI.
await nav('/planning');
await page.type('#map-place-search', '47.3977, 8.5456'); await page.keyboard.press('Enter'); await sleep(6000);   // let the map finish flying
const map = await page.$('.plan-map .leaflet-container') ?? await page.$('.leaflet-container');
const box = await map.boundingBox(); const cx = box.x + box.width / 2, cy = box.y + box.height / 2 + 40;
await clickText('Survey area'); await sleep(500);
for (const [dx, dy] of [[-200, -130], [200, -130], [200, 150], [-200, 150]]) { await page.mouse.click(cx + dx, cy + dy); await sleep(400); }
await clickText('Finish area'); await sleep(800);
await clickText('Route'); await sleep(500);
for (const [dx, dy] of [[-140, 100], [-140, -80], [0, -80], [0, 100], [140, 100], [140, -80]]) { await page.mouse.click(cx + dx, cy + dy); await sleep(400); }
await clickText('Select'); await sleep(800);
await shot('planning-route-drawn');
await clickText('Validate mission'); await waitText(/Validation passed|Submit the mission/, 30000); await sleep(1000);
await shot('planning-validated');
await clickText('Submit mission'); await sleep(600); await shot('planning-submit-confirm');
await clickText('Submit mission', '//*[@role="alertdialog"]'); await waitText(/Submitted\. Assign|Assign an aircraft/, 30000); await sleep(800);
await page.type('#aircraft-id', 'asi-drone-001'); await page.keyboard.press('Escape'); await sleep(1000);
await clickText('Assign'); await sleep(1000);
try { await clickText('Assign aircraft', '//*[@role="alertdialog"]'); } catch (e) { await shot('DEBUG-assign'); throw e; } await waitText(/Assigned to asi-drone-001/, 30000); await sleep(800);
await shot('planning-assigned');
log('mission validated, submitted (signed) and assigned via the UI');

// The agent collects the signed mission at its next sync.
await nav('/live'); await sleep(1000);
const first = await page.$('#ops-missions li button'); await first.click(); await sleep(1000);
await waitText(/Mission loaded|loaded|verified/i, 45000); await sleep(3000);
await shot('live-mission-loaded');

// Safety pilot (simulator harness) takes the aircraft off; the console shows it climbing.
log('simulator safety pilot: arm + takeoff'); log(`pilot: ${await pilot('takeoff')}`); await sleep(6000);
await shot('live-airborne');

// Hold position, confirmed by the aircraft.
await clickText('Hold position'); await sleep(700); await shot('command-hold-confirm-dialog');
await clickText('Send hold position', '//*[@role="alertdialog"]'); await sleep(1500); await shot('command-hold-sent');
log(`hold confirmed by aircraft: ${await waitText(/Confirmed by aircraft/, 45000)}`); await sleep(1500);
await page.evaluate(() => document.querySelector('#cmd-title')?.scrollIntoView({ block: 'start' })); await sleep(300);
await shot('command-hold-confirmed');
await page.evaluate(() => window.scrollTo(0, 0));

// Return to launch, confirmed by the aircraft; the track shows the return.
await clickText('Return to launch'); await sleep(700);
await clickText('Send return to launch', '//*[@role="alertdialog"]');
const rtlDone = async () => (await page.$$eval('.command-history li', (li) => li.filter((l) => /Return to launch/.test(l.innerText) && /Confirmed by aircraft/.test(l.innerText)).length)) > 0;
let rtl = false; for (let i = 0; i < 45 && !rtl; i++) { rtl = await rtlDone(); await sleep(1000); }
log(`return to launch confirmed by aircraft: ${rtl}`); await sleep(15000);
await shot('command-rtl-confirmed');
await page.evaluate(() => document.querySelector('#cmd-title')?.scrollIntoView({ block: 'start' })); await sleep(300);
await shot('command-history-lifecycle');

await nav('/events'); await sleep(1500); await clickText('Commands (2)').catch(() => {}); await sleep(800); await shot('events-commands');
await page.evaluate(() => document.querySelector('#audit-title')?.scrollIntoView()); await sleep(500); await shot('events-audit-log');
await nav('/health'); await sleep(2000); await shot('system-health');
log(`simulator: ${await pilot('wait_landed')}`);
await nav('/history'); await sleep(4000); await shot('flight-replay');
await nav('/fleet'); await sleep(1500); await shot('aircraft-after-flight');
// Malawi district reference boundaries (map context only; not airspace).
await nav('/geofences'); await sleep(1500);
await page.evaluate(() => { const d = document.querySelector('details.reference-zones'); if (d) { d.open = true; d.scrollIntoView({ block: 'start' }); } }); await sleep(800);
await shot('geofences-malawi-reference-boundaries');
await nav('/planning'); await sleep(1500);
await fill('#map-place-search', '-13.25, 34.3'); await page.keyboard.press('Enter'); await sleep(5000);
for (let i = 0; i < 8; i++) { await page.click('.leaflet-control-zoom-out'); await sleep(900); }
await sleep(12000); await shot('planning-map-malawi-districts');
await fill('#map-place-search', '-13.9626, 33.7741'); await page.keyboard.press('Enter'); await sleep(5000);
for (let i = 0; i < 5; i++) { await page.click('.leaflet-control-zoom-out'); await sleep(900); }
await sleep(12000); await shot('planning-map-lilongwe-districts');
await nav('/live'); await sleep(3000); await shot('live-map-after-flight');
log(`page errors: ${errors.length ? errors.map((e) => e.replace(/ticket=[^&\s.]+/g, 'ticket=<redacted>')).join(' | ') : 'none'}; duration ${Math.round((Date.now() - t0) / 1000)} s`);
await browser.close();
