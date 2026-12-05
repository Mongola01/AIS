import crypto from 'node:crypto'; import fs from 'node:fs';
const env = Object.fromEntries(fs.readFileSync('/home/jeckman/Professional/AIS/asi-backend/asi-backend/.env', 'utf8').split('\n').filter((l) => l.includes('=') && !l.startsWith('#')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const API = 'http://127.0.0.1:5173/api/v1';   // through the Vite proxy, exactly as the browser calls it
function totp(secret) { const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = ''; for (const c of secret.toUpperCase().replace(/=+$/, '')) bits += a.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2))); const ctr = Buffer.alloc(8); ctr.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const d = crypto.createHmac('sha1', key).update(ctr).digest(); const o = d[d.length - 1] & 15; return String((d.readUInt32BE(o) & 0x7fffffff) % 1000000).padStart(6, '0'); }
async function login(i) {
  const left = 30 - (Date.now() / 1000) % 30; if (left < 20) await new Promise((r) => setTimeout(r, (left + 1) * 1000));
  const r = await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: env[`ASI_AUTH_OPERATORS_${i}_USERNAME`], password: env[`ASI_AUTH_OPERATORS_${i}_PASSWORD`], code: totp(env[`ASI_AUTH_OPERATORS_${i}_TOTP_SECRET`]) }) });
  return r.json();
}
const results = []; const check = (name, ok, info = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? ` — ${info}` : ''}`); };
const call = async (token, path, init = {}) => { const r = await fetch(`${API}${path}`, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` } }); let body = null; try { body = await r.json(); } catch { /* empty */ } return { status: r.status, body }; };

const cmd = await login(0); const ana = await login(1);
check('commander login', !!cmd.accessToken, `role ${cmd.role}`); check('analyst login', !!ana.accessToken, `role ${ana.role}`);
const C = cmd.accessToken, A = ana.accessToken;
check('GET /health (public)', (await fetch(`${API}/health`)).status === 200);
check('GET /health/ready', (await call(C, '/health/ready')).status === 200);
check('GET /signing/keys (public, no private key)', await (async () => { const r = await fetch(`${API}/signing/keys`); const t = await r.text(); return r.status === 200 && !/private/i.test(t); })());
const cm = await call(C, '/missions'); check('commander GET /missions', cm.status === 200, `${cm.body.length} missions, createdAt present: ${cm.body.every((m) => m.createdAt)}, all ownedByMe: ${cm.body.every((m) => m.ownedByMe)}`);
const am = await call(A, '/missions'); check('analyst GET /missions (read-only, all operators)', am.status === 200 && am.body.length >= cm.body.length && am.body.every((m) => m.ownedByMe === false), `${am.body.length} missions`);
const m = cm.body.find((x) => x.status !== 'draft') ?? cm.body[0];
check('GET /missions/{id}', (await call(C, `/missions/${m.id}`)).status === 200);
check('analyst GET /missions/{id}', (await call(A, `/missions/${m.id}`)).status === 200);
check('GET /aircraft (commander)', (await call(C, '/aircraft')).status === 200);
const aa = await call(A, '/aircraft'); check('GET /aircraft (analyst sees fleet)', aa.status === 200 && aa.body.length > 0, `${aa.body.length} aircraft`);
const dv = await call(A, '/devices'); check('GET /devices', dv.status === 200 && dv.body.length > 0 && !JSON.stringify(dv.body).toLowerCase().includes('key'), dv.body.map((d) => `${d.id}:${d.connectionState}`).join(', '));
for (const p of ['', '/rf', '/camera', '/events']) { const r = await call(A, `/telemetry/missions/${m.id}${p}`); check(`analyst GET /telemetry/missions/{id}${p}`, r.status === 200, `${r.body.length} records`); }
check('analyst GET /commands?missionId', (await call(A, `/commands?missionId=${m.id}`)).status === 200);
check('analyst GET /reports/{id}', (await call(A, `/reports/${m.id}`)).status === 200);
check('analyst POST /stream/ticket', (await call(A, '/stream/ticket', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ missionId: m.id }) })).status === 200);
check('GET /geofences', (await call(A, '/geofences')).status === 200);
check('GET /places/search', [200, 503].includes((await call(C, '/places/search?q=Lilongwe')).status));
const au = await call(C, '/audit-events?limit=5'); check('commander GET /audit-events', au.status === 200 && Array.isArray(au.body.events), `${au.body.events?.length} events, newest ${au.body.events?.[0]?.eventType}`);
check('analyst GET /audit-events denied', (await call(A, '/audit-events')).status === 403);
check('analyst cannot cancel (write stays owner/approver-only)', (await call(A, `/missions/${m.id}/cancel`, { method: 'POST' })).status === 403);
check('analyst cannot queue commands', (await call(A, '/commands', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ missionId: m.id, type: 'rtl', requestId: crypto.randomUUID() }) })).status === 403);
const rfMission = (await Promise.all(am.body.map(async (x) => ({ x, rf: (await call(A, `/telemetry/missions/${x.id}/rf`)).body })))).find((e) => e.rf?.length);
if (rfMission) { const d = rfMission.rf.find((r) => r.status === 'new') ?? rfMission.rf[0];
  const rv = await call(A, `/telemetry/missions/${rfMission.x.id}/rf/${encodeURIComponent(d.id)}/review`, { method: 'POST' });
  check('analyst POST rf review', rv.status === 200 && rv.body.status === 'reviewed', `reviewedBy ${rv.body.reviewedBy}`);
} else console.log('SKIP  RF review against live data — no RF detections exist in the database');
check('unknown rf detection review → 404', (await call(A, `/telemetry/missions/${m.id}/rf/does-not-exist/review`, { method: 'POST' })).status === 404);
console.log(`\n${results.filter(Boolean).length}/${results.length} live API checks passed`);
