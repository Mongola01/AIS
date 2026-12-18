import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { RefreshCw, ShieldAlert } from 'lucide-react';
import { api, type GeofenceResponse, type GeofenceWriteRequest, type SigningKey } from '../../services/api';
import { useAuthStore } from '../../store/authStore';
import { useLiveStore } from '../../store/liveStore';
import { useOperationsStore } from '../../store/operationsStore';
import { hasPermission, ROLE_LABEL } from '../../services/permissions';
import { DEFAULT_MAP_PROVIDER, MAP_PROVIDERS } from '../../services/mapProviders';
import { ConfirmDialog } from '../../components/modals/ConfirmDialog';
import { Alert, DemoLabel, EmptyState, Loading, PageHeader, Panel, StatusBadge } from '../../components/ui';
import { aircraftStatus, ago, formatAge, streamStatus, utc, type Tone } from '../../utils/status';
import { useNow } from '../../utils/useNow';
import { GEOFENCE_TYPE_LABEL } from '../../utils/geofenceStyle';

/* ------------------------------------------------------------------ Geofences */

type FieldErrors = Partial<Record<'id' | 'name' | 'maxAltM' | 'sourceAuthority' | 'sourceVersion' | 'points' | 'centerLat' | 'centerLng' | 'radiusM', string>>;
const EMPTY_FORM = { id: '', name: '', type: 'authorized' as GeofenceResponse['type'], shape: 'polygon' as 'polygon' | 'circle', pointsText: '',
  centerLat: '', centerLng: '', radiusM: '500', maxAltM: '120', sourceAuthority: '', sourceVersion: '' };

function Field({ id, label, error, hint, children }: { id: string; label: string; error?: string; hint?: string; children: React.ReactNode }) {
  return <div className="field">
    <label htmlFor={id}>{label}<span className="req" aria-hidden>*</span></label>
    {children}
    {error ? <span id={`${id}-err`} className="field-err">{error}</span> : hint ? <span id={`${id}-hint`} className="field-hint">{hint}</span> : null}
  </div>;
}

/** Parses the form; returns the request or the specific field errors. */
export function parseGeofenceForm(f: typeof EMPTY_FORM): { payload?: GeofenceWriteRequest; errors: FieldErrors } {
  const errors: FieldErrors = {};
  const num = (value: string, key: keyof FieldErrors, label: string, lo: number, hi: number) => {
    const n = Number(value);
    if (value.trim() === '' || !Number.isFinite(n)) { errors[key] = `${label} must be a number.`; return NaN; }
    if (n < lo || n > hi) { errors[key] = `${label} must be between ${lo} and ${hi}.`; return NaN; }
    return n;
  };
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(f.id.trim())) errors.id = 'Use 1–64 letters, numbers, dots, dashes or underscores.';
  if (!f.name.trim()) errors.name = 'Enter a name.';
  if (!f.sourceAuthority.trim()) errors.sourceAuthority = 'Enter the authority that issued this boundary.';
  if (!f.sourceVersion.trim()) errors.sourceVersion = 'Enter the dataset or publication version.';
  const maxAltM = num(f.maxAltM, 'maxAltM', 'Maximum altitude', 0, 10000);
  const common = { name: f.name.trim(), type: f.type, shape: f.shape, maxAltM, sourceAuthority: f.sourceAuthority.trim(), sourceVersion: f.sourceVersion.trim() };
  if (f.shape === 'polygon') {
    const lines = f.pointsText.split('\n').map((l) => l.trim()).filter(Boolean);
    const points: { lat: number; lng: number }[] = [];
    lines.forEach((line, i) => {
      const v = line.split(',').map((p) => Number(p.trim()));
      if (errors.points) return;
      if (v.length !== 2 || !v.every(Number.isFinite)) errors.points = `Line ${i + 1} is not "latitude, longitude".`;
      else if (Math.abs(v[0]) > 90 || Math.abs(v[1]) > 180) errors.points = `Line ${i + 1} is outside valid latitude (±90) or longitude (±180).`;
      else points.push({ lat: v[0], lng: v[1] });
    });
    if (!errors.points && points.length < 3) errors.points = `A polygon needs at least 3 points; ${points.length} entered.`;
    return Object.keys(errors).length ? { errors } : { payload: { ...common, points }, errors };
  }
  const lat = num(f.centerLat, 'centerLat', 'Centre latitude', -90, 90);
  const lng = num(f.centerLng, 'centerLng', 'Centre longitude', -180, 180);
  const radiusM = num(f.radiusM, 'radiusM', 'Radius', 1, 1_000_000);
  return Object.keys(errors).length ? { errors } : { payload: { ...common, center: { lat, lng }, radiusM }, errors };
}

export function Geofences() {
  const token = useAuthStore((s) => s.accessToken);
  const role = useAuthStore((s) => s.user?.role);
  const reloadShared = useOperationsStore((s) => s.loadGeofences);
  const [zones, setZones] = useState<GeofenceResponse[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadedAt, setLoadedAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [editing, setEditing] = useState<string | null>(null);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [saveResult, setSaveResult] = useState<{ tone: Tone; text: string } | null>(null);
  const [toDelete, setToDelete] = useState<GeofenceResponse | null>(null);
  const [deleting, setDeleting] = useState(false);
  const canManage = hasPermission(role, 'geofence:manage');
  // Reference zones (e.g. Malawi districts) are map context only; they are listed apart from airspace zones.
  const airspace = zones.filter((zone) => zone.type !== 'reference');
  const reference = zones.filter((zone) => zone.type === 'reference');
  const set = <K extends keyof typeof EMPTY_FORM>(key: K, value: typeof EMPTY_FORM[K]) => { setForm((f) => ({ ...f, [key]: value })); setErrors((e) => ({ ...e, [key === 'pointsText' ? 'points' : key]: undefined })); };

  const loadZones = useCallback(async () => {
    if (!token) { setError('Sign in to load geofences.'); setLoading(false); return; }
    setLoading(true);
    try { setZones(await api.listGeofences(token)); setError(null); setLoadedAt(Date.now()); }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not load geofences.'); }
    finally { setLoading(false); }
  }, [token]);
  useEffect(() => { void loadZones(); }, [loadZones]);

  const removeZone = async () => {
    if (!token || !toDelete) return;
    setDeleting(true);
    try {
      await api.deleteGeofence(toDelete.id, token);
      setZones((current) => current.filter((zone) => zone.id !== toDelete.id));
      setSaveResult({ tone: 'ok', text: `"${toDelete.name}" was deactivated. New validations no longer use it.` });
      if (editing === toDelete.id) { setEditing(null); setForm(EMPTY_FORM); }
      void reloadShared(token);
    } catch (reason) {
      setSaveResult({ tone: 'crit', text: `"${toDelete.name}" was not deactivated: ${reason instanceof Error ? reason.message : 'the backend refused the request.'}` });
    } finally { setDeleting(false); setToDelete(null); }
  };

  const editZone = (zone: GeofenceResponse) => {
    setEditing(zone.id);
    setForm({ id: zone.id, name: zone.name, type: zone.type, shape: zone.shape, pointsText: zone.points?.map((p) => `${p.lat}, ${p.lng}`).join('\n') ?? '',
      centerLat: zone.center ? String(zone.center.lat) : '', centerLng: zone.center ? String(zone.center.lng) : '', radiusM: String(zone.radiusM ?? 500),
      maxAltM: String(zone.maxAltM), sourceAuthority: zone.sourceAuthority, sourceVersion: zone.sourceVersion });
    setErrors({}); setSaveResult(null);
    document.getElementById('zone-form')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const saveZone = async (event: FormEvent) => {
    event.preventDefault();
    if (!token) return;
    const { payload, errors: found } = parseGeofenceForm(form);
    setErrors(found);
    if (!payload) {
      setSaveResult({ tone: 'crit', text: `Not saved. Correct the ${Object.keys(found).length} highlighted field(s).` });
      const first = Object.keys(found)[0];
      document.getElementById(`gf-${first === 'points' ? 'points' : first}`)?.focus();
      return;
    }
    setSaving(true); setSaveResult(null);
    try {
      await api.upsertGeofence(form.id.trim(), payload, token);
      setSaveResult({ tone: 'ok', text: payload.type === 'reference'
        ? `"${payload.name}" was saved by the backend as a reference boundary. It is shown on maps only and is not used for validation.`
        : `"${payload.name}" was saved by the backend and is now used for validation.` });
      setEditing(form.id.trim());
      await loadZones();
      void reloadShared(token);
    } catch (reason) {
      setSaveResult({ tone: 'crit', text: `Not saved: ${reason instanceof Error ? reason.message : 'the backend refused the geofence.'}` });
    } finally { setSaving(false); }
  };

  const inputProps = (key: keyof FieldErrors) => ({ id: `gf-${key}`, 'aria-invalid': !!errors[key], 'aria-describedby': errors[key] ? `gf-${key}-err` : `gf-${key}-hint` });

  return <div className="page">
    <PageHeader title="Airspace & geofences" description="Authorised and restricted zones the backend uses to validate every mission route."
      actions={<button type="button" className="btn" onClick={() => { void loadZones(); }} disabled={loading}><RefreshCw size={16} aria-hidden />{loading ? 'Loading…' : 'Refresh'}</button>} />
    {canManage ? <Alert tone="warn" title="Authorised and restricted zones saved here are authoritative.">They decide whether missions pass validation. Enter only verified boundaries, with the issuing authority and version. Reference boundaries are shown on maps only.</Alert> : null}
    {error ? <Alert tone="crit" live="assertive" title="Geofences could not be loaded.">{error}</Alert> : null}
    <div className={canManage ? 'split' : undefined}>
      <Panel title={`Airspace zones (${airspace.length})`} description={loadedAt ? `Loaded ${utc(loadedAt)}` : undefined} flush>
        {loading && !loadedAt ? <div className="panel-body"><Loading /></div> : !airspace.length ? <div className="panel-body">
          <EmptyState compact icon={ShieldAlert} title="No active geofences">Without zones, route checks cannot confirm a mission stays in authorised airspace. Unknown airspace is not clear airspace.</EmptyState></div>
          : <div className="table-wrap"><table className="data">
            <caption className="sr-only">Active geofences</caption>
            <thead><tr><th scope="col">Name</th><th scope="col">Type</th><th scope="col">Shape</th><th scope="col" className="num">Ceiling</th><th scope="col">Source</th>{canManage ? <th scope="col"><span className="sr-only">Actions</span></th> : null}</tr></thead>
            <tbody>{airspace.map((zone) => <tr key={zone.id} className={editing === zone.id ? 'selected' : undefined}>
              <th scope="row">{zone.name}<div className="muted small mono">{zone.id}</div></th>
              <td><StatusBadge tone={zone.type === 'restricted' ? 'crit' : 'ok'} label={GEOFENCE_TYPE_LABEL[zone.type]} /></td>
              <td>{zone.shape === 'circle' ? `Circle, ${zone.radiusM} m` : `Polygon, ${zone.points?.length ?? 0} points`}</td>
              <td className="num">{zone.maxAltM} m</td>
              <td>{zone.sourceAuthority} {zone.sourceVersion}{zone.authoritative ? '' : <> · <StatusBadge tone="warn" label="Non-authoritative" /></>}</td>
              {canManage ? <td className="row-action"><div className="button-row" style={{ justifyContent: 'flex-end' }}>
                <button type="button" className="btn small" onClick={() => editZone(zone)} aria-label={`Edit ${zone.name}`}>Edit</button>
                <button type="button" className="btn small danger" onClick={() => setToDelete(zone)} aria-label={`Deactivate ${zone.name}`}>Deactivate</button></div></td> : null}
            </tr>)}</tbody></table></div>}
      </Panel>

      {canManage ? <Panel title={editing ? `Edit zone ${editing}` : 'Add a zone'} id="zone-form"
        actions={editing ? <button type="button" className="btn small" onClick={() => { setEditing(null); setForm(EMPTY_FORM); setErrors({}); setSaveResult(null); }}>New zone instead</button> : undefined}>
        <form noValidate onSubmit={(event) => { void saveZone(event); }}>
          <p className="field-hint" style={{ marginBottom: 'var(--s3)' }}>All fields are required.</p>
          <Field id="gf-id" label="Zone ID" error={errors.id} hint={editing ? 'Changing the ID saves a new zone; the original stays active.' : 'Unique, e.g. lilongwe-auth-01'}>
            <input {...inputProps('id')} maxLength={64} className="mono" value={form.id} onChange={(e) => set('id', e.target.value)} /></Field>
          <Field id="gf-name" label="Name" error={errors.name}><input {...inputProps('name')} maxLength={120} value={form.name} onChange={(e) => set('name', e.target.value)} /></Field>
          <div className="grid2">
            <div className="field"><label htmlFor="gf-type">Type</label><select id="gf-type" value={form.type} onChange={(e) => set('type', e.target.value as typeof form.type)}><option value="authorized">Authorised</option><option value="restricted">Restricted</option><option value="reference">Reference (map context only)</option></select></div>
            <div className="field"><label htmlFor="gf-shape">Shape</label><select id="gf-shape" value={form.shape} onChange={(e) => set('shape', e.target.value as typeof form.shape)}><option value="polygon">Polygon</option><option value="circle">Circle</option></select></div>
          </div>
          {form.shape === 'polygon' ? <Field id="gf-points" label="Boundary points" error={errors.points} hint="One point per line: latitude, longitude (decimal degrees, WGS 84).">
            <textarea {...inputProps('points')} rows={5} value={form.pointsText} onChange={(e) => set('pointsText', e.target.value)} placeholder={'-13.9626, 33.7741\n-13.9700, 33.7800\n-13.9750, 33.7700'} /></Field>
            : <div className="grid2">
              <Field id="gf-centerLat" label="Centre latitude" error={errors.centerLat}><input {...inputProps('centerLat')} inputMode="decimal" value={form.centerLat} onChange={(e) => set('centerLat', e.target.value)} /></Field>
              <Field id="gf-centerLng" label="Centre longitude" error={errors.centerLng}><input {...inputProps('centerLng')} inputMode="decimal" value={form.centerLng} onChange={(e) => set('centerLng', e.target.value)} /></Field>
              <Field id="gf-radiusM" label="Radius (m)" error={errors.radiusM}><input {...inputProps('radiusM')} inputMode="numeric" value={form.radiusM} onChange={(e) => set('radiusM', e.target.value)} /></Field>
            </div>}
          <Field id="gf-maxAltM" label="Ceiling (m)" error={errors.maxAltM} hint="Highest permitted altitude inside the zone."><input {...inputProps('maxAltM')} inputMode="numeric" value={form.maxAltM} onChange={(e) => set('maxAltM', e.target.value)} /></Field>
          <div className="grid2">
            <Field id="gf-sourceAuthority" label="Issuing authority" error={errors.sourceAuthority}><input {...inputProps('sourceAuthority')} maxLength={120} value={form.sourceAuthority} onChange={(e) => set('sourceAuthority', e.target.value)} /></Field>
            <Field id="gf-sourceVersion" label="Source version" error={errors.sourceVersion}><input {...inputProps('sourceVersion')} maxLength={64} value={form.sourceVersion} onChange={(e) => set('sourceVersion', e.target.value)} /></Field>
          </div>
          {saveResult ? <Alert tone={saveResult.tone} live={saveResult.tone === 'crit' ? 'assertive' : 'polite'} className="small">{saveResult.text}</Alert> : null}
          <div className="button-row" style={{ marginTop: 'var(--s3)' }}>
            <button className="btn primary" type="submit" disabled={saving} aria-busy={saving}>{saving ? 'Saving…' : editing ? 'Save changes' : 'Save zone'}</button>
            <button className="btn" type="button" onClick={() => { setForm(editing ? { ...EMPTY_FORM, id: '' } : EMPTY_FORM); setEditing(null); setErrors({}); setSaveResult(null); }}>Clear form</button>
          </div>
        </form>
      </Panel> : null}
    </div>
    {reference.length ? <Panel title={`Reference boundaries (${reference.length})`} flush
      description="Administrative boundaries shown on maps for orientation. They are not airspace: they never authorise or restrict a mission.">
      <details className="panel-body reference-zones">
        <summary>Show {reference.length} reference boundaries · {[...new Set(reference.map((zone) => `${zone.sourceAuthority} ${zone.sourceVersion}`))].join('; ')}</summary>
        <div className="table-wrap"><table className="data">
          <caption className="sr-only">Reference boundaries</caption>
          <thead><tr><th scope="col">Name</th><th scope="col">Shape</th><th scope="col">Source</th>{canManage ? <th scope="col"><span className="sr-only">Actions</span></th> : null}</tr></thead>
          <tbody>{reference.map((zone) => <tr key={zone.id} className={editing === zone.id ? 'selected' : undefined}>
            <th scope="row">{zone.name}<div className="muted small mono">{zone.id}</div></th>
            <td>{zone.shape === 'circle' ? `Circle, ${zone.radiusM} m` : `Polygon, ${zone.points?.length ?? 0} points`}</td>
            <td>{zone.sourceAuthority} {zone.sourceVersion}</td>
            {canManage ? <td className="row-action"><div className="button-row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="btn small" onClick={() => editZone(zone)} aria-label={`Edit ${zone.name}`}>Edit</button>
              <button type="button" className="btn small danger" onClick={() => setToDelete(zone)} aria-label={`Deactivate ${zone.name}`}>Deactivate</button></div></td> : null}
          </tr>)}</tbody></table></div>
      </details>
    </Panel> : null}
    {!canManage ? <p className="muted small">Your role can view zones but not change them.</p> : null}
    <ConfirmDialog open={!!toDelete} tone="crit" busy={deleting} title={`Deactivate "${toDelete?.name ?? ''}"?`}
      body={toDelete?.type === 'reference' ? 'The boundary will no longer be drawn on maps. Mission validation is not affected.' : 'Missions validated after this will no longer be checked against this zone.'}
      target={toDelete ? [['Zone', toDelete.id], ['Type', GEOFENCE_TYPE_LABEL[toDelete.type]], ['Source', `${toDelete.sourceAuthority} ${toDelete.sourceVersion}`]] : []}
      consequences={toDelete?.type === 'reference' ? ['Operators lose this boundary as map context.'] : toDelete?.type === 'restricted' ? ['Routes through this restricted area will stop being flagged.'] : ['Routes may fail validation if they relied on this authorised area.']}
      requireAck ackLabel="I have confirmed this zone should no longer apply." confirmLabel="Deactivate zone"
      onCancel={() => setToDelete(null)} onConfirm={() => { void removeZone(); }} />
  </div>;
}

/* ------------------------------------------------------------------ Health */

type Check = { state: 'checking' | 'up' | 'down'; detail: string; at: number | null };
const CHECK_TONE: Record<Check['state'], { tone: Tone; label: string }> = {
  checking: { tone: 'info', label: 'Checking' }, up: { tone: 'ok', label: 'Operational' }, down: { tone: 'crit', label: 'Unavailable' },
};

export function Health() {
  const token = useAuthStore((s) => s.accessToken);
  const expiresAt = useAuthStore((s) => s.expiresAt);
  const user = useAuthStore((s) => s.user);
  const aircraft = useOperationsStore((s) => s.aircraft);
  const loadedAt = useOperationsStore((s) => s.loadedAt);
  const fleetError = useOperationsStore((s) => s.error);
  const geofenceError = useOperationsStore((s) => s.geofenceError);
  const zoneCount = useOperationsStore((s) => s.geofences.length);
  const streamState = useOperationsStore((s) => s.streamState);
  const selectedMissionId = useOperationsStore((s) => s.selectedMissionId);
  const sim = useLiveStore((s) => s.sim);
  const simLink = useLiveStore((s) => s.link);
  const simQueue = useLiveStore((s) => s.queue.length);
  const now = useNow(1000);
  const [backend, setBackend] = useState<Check>({ state: 'checking', detail: 'Contacting the backend…', at: null });
  const [database, setDatabase] = useState<Check>({ state: 'checking', detail: 'Checking…', at: null });
  const [run, setRun] = useState(0);

  useEffect(() => {
    let active = true;
    setBackend((c) => ({ ...c, state: 'checking' })); setDatabase((c) => ({ ...c, state: 'checking' }));
    void api.health().then((r) => { if (active) setBackend({ state: r.status === 'UP' ? 'up' : 'down', detail: r.status === 'UP' ? 'The API is responding.' : `The API reported ${r.status}.`, at: Date.now() }); })
      .catch((e: unknown) => { if (active) setBackend({ state: 'down', detail: e instanceof Error ? e.message : 'No response from the API.', at: Date.now() }); });
    if (token) void api.readiness(token).then((r) => { if (active) setDatabase({ state: r.checks.database === 'UP' ? 'up' : 'down', detail: r.checks.database === 'UP' ? 'The database answered a readiness query.' : 'The database readiness query failed.', at: Date.now() }); })
      .catch((e: unknown) => { if (active) setDatabase({ state: 'down', detail: e instanceof Error ? e.message : 'Readiness check failed.', at: Date.now() }); });
    return () => { active = false; };
  }, [token, run]);

  const fleet = aircraft.map((a) => aircraftStatus(a, now));
  const current = fleet.filter((f) => f.status === 'connected').length;
  const stream = streamStatus(streamState, !!selectedMissionId);
  const rows: { name: string; tone: Tone; label: string; detail: string; at?: number | null }[] = [
    { name: 'Backend API', ...CHECK_TONE[backend.state], detail: backend.detail, at: backend.at },
    { name: 'Database', ...CHECK_TONE[database.state], detail: database.detail, at: database.at },
    { name: 'Fleet and mission data', tone: fleetError ? 'crit' : loadedAt ? 'ok' : 'info', label: fleetError ? 'Error' : loadedAt ? 'Current' : 'Loading',
      detail: fleetError ?? `Refreshed every 15 s. ${loadedAt ? `Last refresh ${ago(loadedAt, now)}.` : ''}`, at: loadedAt },
    { name: 'Aircraft links', tone: !aircraft.length ? 'neutral' : current === aircraft.length ? 'ok' : 'warn', label: aircraft.length ? `${current} of ${aircraft.length} connected` : 'No aircraft',
      detail: aircraft.length ? 'Based on each aircraft heartbeat (stale after 30 s). See Aircraft for detail.' : 'No aircraft are assigned to your missions.' },
    { name: 'Live update stream', tone: stream.tone, label: stream.label, detail: `${stream.detail} Opened from Live Operations for the selected mission.` },
    { name: 'Geofence data', tone: geofenceError || !zoneCount ? 'warn' : 'ok', label: geofenceError ? 'Unavailable' : zoneCount ? `${zoneCount} zone${zoneCount === 1 ? '' : 's'} loaded` : 'No zones defined',
      detail: geofenceError ?? (zoneCount ? 'Authoritative zones are available for route checks.' : 'Route checks cannot confirm that missions stay in authorised airspace until zones are added.') },
    { name: 'Your session', tone: token ? 'ok' : 'crit', label: token ? 'Signed in' : 'Signed out',
      detail: token ? `${user ? `${user.name}, ${ROLE_LABEL[user.role]}. ` : ''}${expiresAt ? `Expires in ${formatAge(Math.max(0, expiresAt - now))}.` : 'Expiry not provided by the backend.'}` : 'Sign in to continue.' },
  ];

  return <div className="page">
    <PageHeader title="System health" description="Status of the services this console depends on, as seen from this browser."
      actions={<button type="button" className="btn" onClick={() => setRun((n) => n + 1)}><RefreshCw size={16} aria-hidden />Check again</button>} />
    <Panel flush title="Services">
      <ul className="health-list" style={{ padding: '0 var(--s4)' }} aria-live="polite">{rows.map((r) => <li key={r.name}>
        <strong>{r.name}</strong><StatusBadge tone={r.tone} label={r.label} />
        <span className="health-detail">{r.detail}{r.at ? ` Checked ${utc(r.at)}.` : ''}</span>
      </li>)}</ul>
    </Panel>
    {sim ? <Panel title={<span className="row">Training simulation <DemoLabel /></span>}>
      <p className="small">Simulated link: <strong>{simLink === 'connected' ? 'connected' : 'lost'}</strong> · {simQueue} simulated records awaiting upload. This does not reflect any real aircraft.</p>
    </Panel> : null}
    <p className="muted small">Aircraft hardware health (battery cells, motors, companion computer) is limited to what the aircraft agent reports. Additional checks need backend support.</p>
  </div>;
}

/* ------------------------------------------------------------------ Settings */

/** SHA-256 of the DER public key, grouped for reading aloud when comparing with an aircraft's configuration. */
async function fingerprint(base64: string): Promise<string> {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('').match(/.{4}/g)!.join(' ');
}

const KEY_PURPOSE: Record<string, string> = { mission: 'Mission manifests', command: 'Safety commands', assignment: 'Aircraft assignments' };

/** Public verification keys from GET /signing/keys. Private keys never leave the backend. */
function SigningKeysPanel() {
  const [keys, setKeys] = useState<(SigningKey & { fingerprint: string | null })[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let active = true;
    setError(null);
    api.signingKeys().then(async (result) => {
      const list = result.keys?.length ? result.keys : result.keyId && result.publicKey
        ? [{ algorithm: result.algorithm ?? '', purpose: result.purpose ?? 'mission', keyId: result.keyId, publicKey: result.publicKey }] : [];
      const withPrints = await Promise.all(list.map(async (key) => ({ ...key, fingerprint: globalThis.crypto?.subtle ? await fingerprint(key.publicKey).catch(() => null) : null })));
      if (active) setKeys(withPrints);
    }).catch((err) => { if (active) { setKeys(null); setError(err instanceof Error ? err.message : 'Signing keys could not be loaded.'); } });
    return () => { active = false; };
  }, [reload]);
  return <Panel title="Signing keys" description="Aircraft accept only missions and commands signed with these keys."
    actions={<button type="button" className="btn small" onClick={() => setReload((n) => n + 1)}><RefreshCw size={14} aria-hidden />Reload</button>} flush>
    {error ? <div className="panel-body"><Alert tone="warn" title="Signing keys could not be loaded.">{error}</Alert></div>
      : !keys ? <div className="panel-body"><Loading label="Loading signing keys…" /></div>
      : !keys.length ? <div className="panel-body"><p className="muted">The backend published no verification keys.</p></div>
      : <div className="table-wrap"><table className="data">
        <caption className="sr-only">Public signing keys</caption>
        <thead><tr><th scope="col">Used for</th><th scope="col">Key ID</th><th scope="col">Algorithm</th><th scope="col">SHA-256 fingerprint</th></tr></thead>
        <tbody>{keys.map((key) => <tr key={`${key.purpose}-${key.keyId}`}>
          <th scope="row">{KEY_PURPOSE[key.purpose] ?? key.purpose}</th><td className="mono small">{key.keyId}</td><td>{key.algorithm}</td>
          <td className="mono small">{key.fingerprint ?? <span className="muted">Not available in this browser</span>}</td></tr>)}</tbody>
      </table></div>}
    <div className="panel-footer">Compare the fingerprint with the key configured on each aircraft agent. These are public keys; the private signing keys stay on the backend.</div>
  </Panel>;
}

export function Settings() {
  const collapsed = useAuthStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useAuthStore((s) => s.toggleSidebar);
  const defaultProvider = MAP_PROVIDERS.find((provider) => provider.id === DEFAULT_MAP_PROVIDER);
  return <div className="page">
    <PageHeader title="Settings" description="Interface preferences for this browser, and the deployment configuration this console was built with." />
    <div className="grid-2">
      <Panel title="Interface">
        <label className="checkbox"><input type="checkbox" checked={collapsed} onChange={toggleSidebar} /> Start with the navigation collapsed</label>
        <p className="field-hint">Saved in this browser. Times are always shown in UTC so they match aircraft and backend records.</p>
      </Panel>
      <Panel title="Deployment">
        <dl className="kv-rows">
          <div><dt>API address</dt><dd><code>{import.meta.env.VITE_API_BASE_URL ?? '/api/v1'}</code></dd></div>
          <div><dt>Default map</dt><dd>{defaultProvider?.name ?? 'Not configured'}</dd></div>
        </dl>
        <p className="field-hint">Changed through environment settings (<code>VITE_API_BASE_URL</code>, <code>VITE_MAP_*</code>) and a rebuild.</p>
      </Panel>
    </div>
    <SigningKeysPanel />
    <Panel title="Map providers" flush>
      <div className="table-wrap"><table className="data">
        <thead><tr><th scope="col">Provider</th><th scope="col" className="num">Max zoom</th><th scope="col">Use</th></tr></thead>
        <tbody>{MAP_PROVIDERS.map((p) => <tr key={p.id}><th scope="row">{p.name}</th><td className="num">{p.maxZoom}</td>
          <td>{p.id === DEFAULT_MAP_PROVIDER ? <StatusBadge tone="info" label="Default" icon={null} /> : 'Selectable on maps'}</td></tr>)}</tbody>
      </table></div>
      <div className="panel-footer">Public tile services have their own availability and usage terms. Attribution is always shown on the map.</div>
    </Panel>
  </div>;
}
