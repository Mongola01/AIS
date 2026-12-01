import { useEffect, useState } from 'react';
import { api, type GeofenceResponse } from '../../services/api';
import { useAuthStore } from '../../store/authStore';
import { useLiveStore } from '../../store/liveStore';
import { hasPermission } from '../../services/permissions';

export function Geofences() {
  const token = useAuthStore((s) => s.accessToken);
  const role = useAuthStore((s) => s.user?.role);
  const [zones, setZones] = useState<GeofenceResponse[]>([]);
  const [visible, setVisible] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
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
    if (!window.confirm(`Deactivate geofence "${id}"? Authoritative geofences cannot be changed through this API.`)) return;
    try {
      await api.deleteGeofence(id, token);
      setZones((current) => current.filter((zone) => zone.id !== id));
      setError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not delete the geofence.');
    }
  };

  return <div className="feature-page"><section className="panel">
    <h2>Airspace & Geofences</h2>
    <p className="banner warn">Backend geofence writes are non-authoritative. Mission submission requires trusted authoritative data provisioned outside this interface.</p>
    {loading ? <p className="muted" role="status">Loading backend geofences…</p> : null}
    {error ? <p className="field-err" role="alert">{error}</p> : null}
    {!loading && !error && zones.length === 0 ? <p className="muted">No active backend geofences are available.</p> : null}
    {visible ? zones.map((zone) => <div className="zone-row" key={zone.id}>
      <span className={`pill ${zone.type === 'restricted' ? 'aborted' : 'completed'}`}>{zone.type}</span>
      <strong>{zone.name}</strong><span>{zone.authoritative ? 'Authoritative' : 'Non-authoritative'} · {zone.sourceAuthority} {zone.sourceVersion} · Max {zone.maxAltM} m</span>
      {canManage ? <button className="btn small danger" onClick={() => { void removeZone(zone.id); }}>Deactivate</button> : null}
    </div>) : null}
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
    return () => { active = false; };
  }, []);

  const components: [string, string, string][] = [
    ['ASI backend API', health, healthError ?? (health === 'online' ? 'Health endpoint responding' : 'Checking service')],
    ['Operator session', token ? 'online' : 'unavailable', token ? 'Authenticated bearer session in memory' : 'Not authenticated'],
    ['Demo telemetry link', live.link === 'connected' ? 'online' : 'warning', live.link],
    ['Demo synchronization', live.queue.length ? 'warning' : 'online', `${live.queue.length} queued records`],
  ];
  return <div className="feature-page"><section className="panel">
    <h2>System Health</h2>
    <p className="muted">Backend health and browser-side demo status. Hardware health is not exposed by the current API.</p>
    <div className="health-grid">{components.map(([name, status, detail]) =>
      <article className="panel inset" key={name}><div className="row"><i className={`health-dot ${status}`} /><strong>{name}</strong></div>
        <p>{detail}</p><small className="muted">{status.toUpperCase()}</small></article>)}</div>
    {healthError ? <p className="field-err" role="alert">{healthError}</p> : null}
    <button className="btn" onClick={() => { useAuthStore.getState().logout(); location.reload(); }}>Sign out</button>
  </section></div>;
}

export function Settings() {
  return <div className="feature-page"><section className="panel">
    <h2>Settings</h2><p className="muted">The API base URL can be set with <code>VITE_API_BASE_URL</code>. Vite proxies <code>/api</code> to the backend on port 8080 during development.</p>
    <label className="field">Map layer<select><option>OpenStreetMap</option><option>Terrain (external tiles)</option></select></label>
  </section></div>;
}
