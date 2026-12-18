// Stage 7: acts as the ASI-GCS browser client. Same paths as src/services/api.ts, through the
// Vite dev-server proxy (http://127.0.0.1:5173/api/v1 -> backend), including the websocket.
import crypto from 'node:crypto';
import fs from 'node:fs';
const [, , envFile, cmd, ...args] = process.argv;
const env = Object.fromEntries(fs.readFileSync(envFile, 'utf8').split('\n')
  .filter((l) => l.includes('=') && !l.startsWith('#')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const ORIGIN = 'http://127.0.0.1:5173', API = `${ORIGIN}/api/v1`;
const S = '/tmp/claude-1000/s/106041259161/scratchpad';
const STATE = `${S}/operator-state.json`, CACHE = `${S}/.gcs-token-${args.includes('--analyst') ? 1 : 0}`;
const op = args.includes('--analyst') ? 1 : 0;

function totp(secret) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = '';
  for (const c of secret.toUpperCase().replace(/=+$/, '')) bits += alphabet.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const ctr = Buffer.alloc(8); ctr.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const d = crypto.createHmac('sha1', key).update(ctr).digest(); const o = d[d.length - 1] & 15;
  return String((d.readUInt32BE(o) & 0x7fffffff) % 1000000).padStart(6, '0');
}
async function req(path, { method = 'GET', body, token } = {}) {
  const r = await fetch(`${API}${path}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text };
}
async function login() {
  if (fs.existsSync(CACHE)) { const t = fs.readFileSync(CACHE, 'utf8').trim(); if ((await req('/aircraft', { token: t })).status === 200) return t; }
  for (let i = 0; i < 3; i++) {
    const r = await req('/auth/login', { method: 'POST', body: { username: env[`ASI_AUTH_OPERATORS_${op}_USERNAME`], password: env[`ASI_AUTH_OPERATORS_${op}_PASSWORD`], code: totp(env[`ASI_AUTH_OPERATORS_${op}_TOTP_SECRET`]) } });
    if (r.status === 200) { const t = r.json.accessToken ?? r.json.token; fs.writeFileSync(CACHE, t, { mode: 0o600 }); return t; }
    await new Promise((res) => setTimeout(res, (31 - (Date.now() / 1000) % 30) * 1000));
  }
  throw new Error('login failed');
}
const token = await login();
const mission = () => JSON.parse(fs.readFileSync(STATE, 'utf8')).mission;
const p = (o) => console.log(JSON.stringify(o));

if (cmd === 'setup') {
  const lat = 47.3977, lng = 8.5456;
  const draft = { polygon: [{ lat: lat - 0.002, lng: lng - 0.002 }, { lat: lat + 0.002, lng: lng - 0.002 }, { lat: lat + 0.002, lng: lng + 0.002 }],
    waypoints: [{ id: 'wp-1', lat: lat + 0.001, lng, altitude: 40, speed: 8, loiter: 0, rfStartMHz: 2400, rfEndMHz: 2500 },
      { id: 'wp-2', lat: lat + 0.001, lng: lng + 0.001, altitude: 40, speed: 8, loiter: 5, rfStartMHz: 2400, rfEndMHz: 2500 }],
    params: { spacing: 30, altitude: 40, speed: 8, loiter: 5, rfStartMHz: 2400, rfEndMHz: 2500 } };
  const m = await req('/missions', { method: 'POST', body: draft, token });
  const v = await req(`/missions/${m.json.id}/validate`, { method: 'POST', token });
  const s = await req(`/missions/${m.json.id}/submit`, { method: 'POST', token });
  const a = await req(`/missions/${m.json.id}/assign`, { method: 'POST', body: { aircraftId: args[0] ?? 'asi-drone-001' }, token });
  fs.writeFileSync(STATE, JSON.stringify({ mission: m.json.id }));
  p({ step: 'setup via GCS proxy', create: m.status, validate: [v.status, v.json?.valid], submit: [s.status, s.json?.status], assign: [a.status, a.json?.status], mission: m.json.id });
} else if (cmd === 'watch') {
  const seconds = Number(args[0] ?? 20), mid = mission(), counts = {}, link = [];
  const t = await req('/stream/ticket', { method: 'POST', body: { missionId: mid }, token });
  const url = new URL(`${API}/stream`); url.protocol = 'ws:'; url.search = new URLSearchParams({ missionId: mid, ticket: t.json.ticket });
  const ws = new WebSocket(url.toString()); let opened = false, lastAlt = null, sources = {};
  ws.onopen = () => { opened = true; };
  ws.onmessage = (e) => { const m = JSON.parse(e.data); const k = m.type ?? (m.telemetry ? 'telemetryBatch' : 'other'); counts[k] = (counts[k] ?? 0) + 1;
    if (m.type === 'aircraftStatus' && link.at(-1) !== m.linkState) link.push(m.linkState);
    for (const r of m.telemetry ?? []) { sources[r.source] = (sources[r.source] ?? 0) + 1; lastAlt = r.alt; } };
  await new Promise((r) => setTimeout(r, seconds * 1000)); ws.close();
  const ac = await req('/aircraft', { token }); const me = (ac.json ?? []).find((x) => x.id === 'asi-drone-001' || x.aircraftId === 'asi-drone-001');
  const tel = await req(`/telemetry/missions/${mid}`, { token }); const ev = await req(`/telemetry/missions/${mid}/events`, { token });
  p({ step: `watch ${seconds}s`, ticket: t.status, wsOpened: opened, streamMessages: counts, telemetryBySource: sources, linkStatesSeen: link, lastAlt,
    aircraft: me ? { connectionState: me.connectionState, flightMode: me.flightMode, heartbeatAt: me.heartbeatAt, failsafeFlags: me.failsafeFlags } : ac.status,
    missionTelemetryRows: Array.isArray(tel.json) ? tel.json.length : tel.status, missionEvents: Array.isArray(ev.json) ? ev.json.length : ev.status,
    lastEvents: Array.isArray(ev.json) ? ev.json.slice(-3).map((e) => e.text ?? e.message) : null });
} else if (cmd === 'raw') {
  const r = await req(args[0], { method: args[1] ?? 'GET', token }); p({ path: args[0], status: r.status, body: r.text.slice(0, 600) });
}
