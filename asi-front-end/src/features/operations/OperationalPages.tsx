import { useEffect, useState, type FormEvent } from 'react';
import { api, type GeofenceResponse, type GeofenceWriteRequest } from '../../services/api';
import { useAuthStore } from '../../store/authStore';
import { useLiveStore } from '../../store/liveStore';
import { hasPermission } from '../../services/permissions';
import { DEFAULT_MAP_PROVIDER, MAP_PROVIDERS } from '../../services/mapProviders';

export function Geofences() {
  const token = useAuthStore((s) => s.accessToken);
  const role = useAuthStore((s) => s.user?.role);
  const [zones, setZones] = useState<GeofenceResponse[]>([]);
  const [visible, setVisible] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [type, setType] = useState<'authorized' | 'restricted'>('authorized');
  const [shape, setShape] = useState<'polygon' | 'circle'>('polygon');
  const [pointsText, setPointsText] = useState('');
  const [centerLat, setCenterLat] = useState('');
  const [centerLng, setCenterLng] = useState('');
  const [radiusM, setRadiusM] = useState('500');
  const [maxAltM, setMaxAltM] = useState('120');
  const [sourceAuthority, setSourceAuthority] = useState('');
  const [sourceVersion, setSourceVersion] = useState('');
  const canManage = hasPermission(role, 'geofence:manage');

  const loadZones = async () => {
    if (!token) {
      setError('Sign in to load backend geofences.');
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      setZones(await api.listGeofences(token));
      setError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not load backend geofences.');
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void loadZones(); }, [token]);

  const removeZone = async (id: string) => {
    if (!token) return setError('Your backend session has expired. Sign in again.');
    if (!window.confirm(`Deactivate authoritative geofence "${id}"?`)) return;
    try {
      await api.deleteGeofence(id, token);
      setZones((current) => current.filter((zone) => zone.id !== id));
      setError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not delete the geofence.');
    }
  };

  const editZone = (zone: GeofenceResponse) => {
    setId(zone.id);
    setName(zone.name);
    setType(zone.type);
    setShape(zone.shape);
    setPointsText(zone.points?.map((point) => `${point.lat}, ${point.lng}`).join('\n') ?? '');
    setCenterLat(zone.center ? String(zone.center.lat) : '');
    setCenterLng(zone.center ? String(zone.center.lng) : '');
    setRadiusM(String(zone.radiusM ?? 500));
    setMaxAltM(String(zone.maxAltM));
    setSourceAuthority(zone.sourceAuthority);
    setSourceVersion(zone.sourceVersion);
    setError(null);
  };

  const saveZone = async (event: FormEvent) => {
    event.preventDefault();
    if (!token) return setError('Your backend session has expired. Sign in again.');
    const normalizedId = id.trim();
    if (!normalizedId) return setError('Enter a geofence ID.');
    const number = (value: string, label: string) => {
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) throw new Error(`${label} must be a number.`);
      return parsed;
    };
    let payload: GeofenceWriteRequest;
    try {
      const common = {
        name: name.trim(), type, shape, maxAltM: number(maxAltM, 'Maximum altitude'),
        sourceAuthority: sourceAuthority.trim(), sourceVersion: sourceVersion.trim(),
      };
      if (!common.name || !common.sourceAuthority || !common.sourceVersion) throw new Error('Name, source authority, and source version are required.');
      if (shape === 'polygon') {
        const points = pointsText.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
          const values = line.split(',').map((part) => Number(part.trim()));
          if (values.length !== 2 || !values.every(Number.isFinite)) throw new Error('Enter polygon points as latitude, longitude, one point per line.');
          return { lat: values[0], lng: values[1] };
        });
        if (points.length < 3) throw new Error('A polygon needs at least three latitude, longitude points.');
        payload = { ...common, points };
      } else {
        payload = { ...common, center: { lat: number(centerLat, 'Center latitude'), lng: number(centerLng, 'Center longitude') }, radiusM: number(radiusM, 'Radius') };
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Check the geofence values.');
      return;
    }
    setSaving(true);
    try {
      await api.upsertGeofence(normalizedId, payload, token);
      setError(null);
      await loadZones();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not save the geofence.');
    } finally {
      setSaving(false);
    }
  };

  return <div className="feature-page"><section className="panel">
    <h2>Airspace & Geofences</h2>
    <p className="banner warn">Geofences saved here are marked authoritative and affect mission validation. Enter only verified boundaries, with their correct source and version.</p>
    {loading ? <p className="muted" role="status">Loading backend geofences…</p> : null}
    {error ? <p className="field-err" role="alert">{error}</p> : null}
    {!loading && !error && zones.length === 0 ? <p className="muted">No active backend geofences are available.</p> : null}
    {visible ? zones.map((zone) => <div className="zone-row" key={zone.id}>
      <span className={`pill ${zone.type === 'restricted' ? 'aborted' : 'completed'}`}>{zone.type}</span>
      <strong>{zone.name}</strong><span>{zone.authoritative ? 'Authoritative' : 'Non-authoritative'} · {zone.sourceAuthority} {zone.sourceVersion} · Max {zone.maxAltM} m</span>
      {canManage ? <button className="btn small" onClick={() => editZone(zone)}>Edit</button> : null}
      {canManage ? <button className="btn small danger" onClick={() => { void removeZone(zone.id); }}>Deactivate</button> : null}
    </div>) : null}
    {canManage ? <form className="zone-form" onSubmit={(event) => { void saveZone(event); }}>
      <h3>Authoritative geofence</h3>
      <p className="muted small">Use coordinates from an approved source. Polygon points are latitude, longitude, one per line.</p>
      <div className="grid2">
        <label className="field">ID<input required maxLength={64} value={id} onChange={(event) => setId(event.target.value)} placeholder="e.g. approved-zone-01" /></label>
        <label className="field">Name<input required maxLength={120} value={name} onChange={(event) => setName(event.target.value)} /></label>
        <label className="field">Type<select value={type} onChange={(event) => setType(event.target.value as typeof type)}><option value="authorized">Authorized</option><option value="restricted">Restricted</option></select></label>
        <label className="field">Shape<select value={shape} onChange={(event) => setShape(event.target.value as typeof shape)}><option value="polygon">Polygon</option><option value="circle">Circle</option></select></label>
        <label className="field">Maximum altitude (m)<input required type="number" min="0" max="10000" step="1" value={maxAltM} onChange={(event) => setMaxAltM(event.target.value)} /></label>
        <label className="field">Source authority<input required maxLength={120} value={sourceAuthority} onChange={(event) => setSourceAuthority(event.target.value)} placeholder="Issuing authority" /></label>
        <label className="field">Source version<input required maxLength={64} value={sourceVersion} onChange={(event) => setSourceVersion(event.target.value)} placeholder="Dataset/version" /></label>
      </div>
      {shape === 'polygon' ? <label className="field">Boundary points<textarea required rows={5} value={pointsText} onChange={(event) => setPointsText(event.target.value)} placeholder={'-15.38, 35.31\n-15.39, 35.32\n-15.40, 35.31'} /></label> : <div className="grid2">
        <label className="field">Center latitude<input required type="number" min="-90" max="90" step="any" value={centerLat} onChange={(event) => setCenterLat(event.target.value)} /></label>
        <label className="field">Center longitude<input required type="number" min="-180" max="180" step="any" value={centerLng} onChange={(event) => setCenterLng(event.target.value)} /></label>
        <label className="field">Radius (m)<input required type="number" min="1" max="1000000" step="1" value={radiusM} onChange={(event) => setRadiusM(event.target.value)} /></label>
      </div>}
      <div className="row"><button className="btn primary" type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save authoritative geofence'}</button>
        <button className="btn" type="button" onClick={() => { setId(''); setName(''); setPointsText(''); setCenterLat(''); setCenterLng(''); setSourceAuthority(''); setSourceVersion(''); }}>Clear form</button></div>
    </form> : null}
    <div className="row">
      <button className="btn small" onClick={() => setVisible((current) => !current)}>{visible ? 'Hide zones' : 'Show zones'}</button>
      <button className="btn small" onClick={() => { void loadZones(); }} disabled={loading}>Refresh from backend</button>
    </div>
    {!canManage ? <p className="muted">Your role can view but cannot manage geofences.</p> : null}
  </section></div>;
}

export function Health() {
  const live = useLiveStore();
  const token = useAuthStore((s) => s.accessToken);
  const [health, setHealth] = useState<'checking' | 'online' | 'unavailable'>('checking');
  const [healthError, setHealthError] = useState<string | null>(null);
  const [database, setDatabase] = useState<'checking' | 'online' | 'unavailable'>('checking');
  const [readinessError, setReadinessError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void api.health().then((result) => {
      if (active) {
        setHealth(result.status === 'UP' ? 'online' : 'unavailable');
        setHealthError(result.status === 'UP' ? null : `Backend returned status ${result.status}.`);
      }
    }).catch((error: unknown) => {
      if (active) {
        setHealth('unavailable');
        setHealthError(error instanceof Error ? error.message : 'Backend health check failed.');
      }
    });
    if (token) {
      void api.readiness(token).then((result) => {
        if (active) {
          setDatabase(result.checks.database === 'UP' ? 'online' : 'unavailable');
          setReadinessError(result.checks.database === 'UP' ? null : 'Database readiness check failed.');
        }
      }).catch((error: unknown) => {
        if (active) {
          setDatabase('unavailable');
          setReadinessError(error instanceof Error ? error.message : 'Protected readiness check failed.');
        }
      });
    } else {
      setDatabase('unavailable');
      setReadinessError('Sign in with mission:view to check protected readiness.');
    }
    return () => { active = false; };
  }, [token]);

  const components: [string, string, string][] = [
    ['ASI backend liveness', health, healthError ?? (health === 'online' ? 'Application is responding' : 'Checking service')],
    ['Database readiness', database, readinessError ?? (database === 'online' ? 'Authenticated readiness query succeeded' : 'Checking protected readiness')],
    ['Operator session', token ? 'online' : 'unavailable', token ? 'Authenticated bearer session in memory' : 'Not authenticated'],
    ['Demo telemetry link', live.link === 'connected' ? 'online' : 'warning', `Demo only · ${live.link}`],
    ['Demo synchronization', live.queue.length ? 'warning' : 'online', `Demo only · ${live.queue.length} queued records`],
  ];
  return <div className="feature-page"><section className="panel">
    <h2>System Health</h2>
    <p className="muted">Backend health and browser-side demo status. Hardware health is not exposed by the current API.</p>
    <div className="health-grid">{components.map(([name, status, detail]) =>
      <article className="panel inset" key={name}><div className="row"><i className={`health-dot ${status}`} /><strong>{name}</strong></div>
        <p>{detail}</p><small className="muted">{status.toUpperCase()}</small></article>)}</div>
    {healthError ? <p className="field-err" role="alert">{healthError}</p> : null}
    {readinessError && token ? <p className="field-err" role="alert">{readinessError}</p> : null}
    <button className="btn" onClick={() => { useAuthStore.getState().logout(); location.reload(); }}>Sign out</button>
  </section></div>;
}

export function Settings() {
  return <div className="feature-page"><section className="panel">
    <h2>Settings</h2><p className="muted">Deployment settings are supplied through environment configuration. Map layers can be selected during operations; this page reports configured providers.</p>
    <dl className="stats"><div><dt>API base URL</dt><dd><code>{import.meta.env.VITE_API_BASE_URL ?? '/api/v1'}</code></dd></div>
      <div><dt>Default map provider</dt><dd>{MAP_PROVIDERS.find((provider) => provider.id === DEFAULT_MAP_PROVIDER)?.name ?? 'Unavailable'}</dd></div></dl>
    <ul className="checks">{MAP_PROVIDERS.map((provider) => <li key={provider.id} className={provider.id === DEFAULT_MAP_PROVIDER ? 'passed' : 'warning'}>
      <strong>{provider.id === DEFAULT_MAP_PROVIDER ? 'DEFAULT' : 'AVAILABLE'}</strong> {provider.name}<small>Maximum zoom {provider.maxZoom}. Attribution is retained on the map.</small>
    </li>)}</ul>
    <p className="muted small">Change providers through <code>VITE_MAP_DEFAULT_PROVIDER</code> and the <code>VITE_MAP_*</code> settings, then rebuild the frontend. Public tile services have provider-specific availability and usage terms.</p>
  </section></div>;
}
