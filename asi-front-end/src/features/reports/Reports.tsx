import { useEffect, useState } from 'react';
import { CircleAlert, CheckCircle2, FileJson2, FileSpreadsheet, Printer } from 'lucide-react';
import { useLiveStore } from '../../store/liveStore';
import { useMissionStore } from '../../store/missionStore';
import { useAuthStore } from '../../store/authStore';
import { hasPermission } from '../../services/permissions';
import { api } from '../../services/api';
import { useBackendMissionData } from '../live-operations/useBackendMissionData';

function save(name: string, data: BlobPart, type: string) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  URL.revokeObjectURL(url);
}

function csvCell(value: unknown) {
  const text = String(value ?? '');
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replaceAll('"', '""')}"`;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : null;
}

function count(value: unknown) {
  return Array.isArray(value) ? value.length : 0;
}

export default function Reports() {
  useBackendMissionData();
  const records = useLiveStore((s) => s.records);
  const rf = useLiveStore((s) => s.rf);
  const cam = useLiveStore((s) => s.cam);
  const events = useLiveStore((s) => s.events);
  const role = useAuthStore((s) => s.user?.role);
  const token = useAuthStore((s) => s.accessToken);
  const missionId = useMissionStore((s) => s.backendMissionId);
  const [notice, setNotice] = useState('');
  const [backendReport, setBackendReport] = useState<Record<string, unknown> | null>(null);
  const [backendError, setBackendError] = useState<string | null>(null);
  const [backendLoading, setBackendLoading] = useState(false);
  const permitted = hasPermission(role, 'report:export');

  useEffect(() => {
    let active = true;
    if (!missionId || !token) {
      setBackendReport(null);
      setBackendError(null);
      return () => { active = false; };
    }
    setBackendLoading(true);
    void api.report(missionId, token).then((report) => {
      if (active) {
        setBackendReport(report);
        setBackendError(null);
      }
    }).catch((error: unknown) => {
      if (active) setBackendError(error instanceof Error ? error.message : 'Could not load the backend report.');
    }).finally(() => { if (active) setBackendLoading(false); });
    return () => { active = false; };
  }, [missionId, token]);

  const exportBackend = async (format: 'pdf' | 'csv' | 'json') => {
    if (!missionId || !token) return setNotice('A submitted backend mission and active session are required.');
    try {
      const blob = await api.exportReport(missionId, format, token);
      save(`mission-${missionId}.${format}`, blob, blob.type || 'application/octet-stream');
      setNotice(`${format.toUpperCase()} report downloaded from the backend.`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Backend report export failed.');
    }
  };

  const report = { id: 'ASI-DEMO-024', generatedAt: new Date().toISOString(), operator: 'Demo Operator',
    aircraft: 'ASI-UAV-01 (simulated)', telemetry: records, rfDetections: rf, cameraDetections: cam, events };
  const exportJson = () => {
    save('asi-demo-report.json', JSON.stringify(report, null, 2), 'application/json');
    setNotice('Demo JSON report downloaded.');
  };
  const exportTelemetry = () => {
    const rows = [['seq', 'utc', 'latitude', 'longitude', 'altitude_m', 'heading_deg', 'speed_mps', 'battery_pct', 'source'],
      ...records.map((r) => [r.seq, new Date(r.t).toISOString(), r.lat, r.lng, r.alt, r.heading, r.speed, r.battery, r.source])];
    save('asi-demo-telemetry.csv', rows.map((row) => row.map(csvCell).join(',')).join('\r\n'), 'text/csv;charset=utf-8');
    setNotice('Demo telemetry CSV downloaded.');
  };
  const exportRf = () => {
    const rows = [['id', 'utc', 'frequency_mhz', 'signal_dbm', 'latitude', 'longitude', 'classification', 'confidence'],
      ...rf.map((d) => [d.id, new Date(d.t).toISOString(), d.freqMHz, d.dbm, d.lat, d.lng, d.classification, d.confidence])];
    save('asi-demo-rf.csv', rows.map((row) => row.map(csvCell).join(',')).join('\r\n'), 'text/csv;charset=utf-8');
    setNotice('Demo radio observations CSV downloaded.');
  };
  const when = (time: number) => new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(time) + ' UTC';
  const duration = records.length > 1 ? Math.max(0, records.at(-1)!.t - records[0].t) : 0;
  const mission = record(backendReport?.mission);
  const integrity = record(backendReport?.integrity);

  return <div className="feature-page reports-page">
    {missionId ? <section className="report-section">
      <header className="page-intro"><div><p className="eyebrow">BACKEND MISSION RECORD</p><h2>Compliance report</h2>
        <p className="muted">Report data and integrity metadata are served by the backend.</p></div>
        <span className={`status-badge ${backendReport ? 'status-ready' : 'status-empty'}`}>
          {backendReport ? <><CheckCircle2 size={16} />Backend data loaded</>
            : <><CircleAlert size={16} />{backendLoading ? 'Loading report' : 'Report unavailable'}</>}
        </span>
      </header>
      {backendError ? <p className="notice warning" role="alert">{backendError}</p> : null}
      {mission ? <dl className="report-fields">
        <div><dt>Mission name</dt><dd>{String(mission.name ?? '—')}</dd></div>
        <div><dt>Mission identifier</dt><dd>{String(mission.id ?? missionId)}</dd></div>
        <div><dt>Status</dt><dd>{String(mission.status ?? '—')}</dd></div>
        <div><dt>Created</dt><dd>{String(mission.createdAt ?? '—')}</dd></div>
        <div><dt>Submitted</dt><dd>{String(mission.submittedAt ?? 'Not submitted')}</dd></div>
        <div><dt>Telemetry records</dt><dd>{count(backendReport?.trajectory)}</dd></div>
        <div><dt>RF detections</dt><dd>{count(backendReport?.rfDetections)}</dd></div>
        <div><dt>Camera detections</dt><dd>{count(backendReport?.cameraDetections)}</dd></div>
        <div><dt>Integrity</dt><dd>{String(integrity?.algorithm ?? integrity?.status ?? 'Unavailable')}</dd></div>
        {integrity?.value ? <div><dt>Report HMAC</dt><dd className="small">{String(integrity.value)}</dd></div> : null}
      </dl> : null}
      <div className="export-actions">
        <button className="btn primary" disabled={!permitted || !backendReport} onClick={() => { void exportBackend('json'); }}><FileJson2 size={18} />Backend JSON</button>
        <button className="btn" disabled={!permitted || !backendReport} onClick={() => { void exportBackend('csv'); }}><FileSpreadsheet size={18} />Backend CSV</button>
        <button className="btn" disabled={!permitted || !backendReport} onClick={() => { void exportBackend('pdf'); }}><Printer size={18} />Backend PDF</button>
      </div>
      {!permitted ? <p className="notice warning">Your role can view reports but cannot export them.</p> : null}
    </section> : null}

    <header className="page-intro"><div><p className="eyebrow">MISSION RECORD · SIMULATED</p><h2>Demo report</h2>
      <p className="muted">Browser-side simulation records are shown separately from backend mission records.</p></div>
      <span className={`status-badge ${records.length ? 'status-ready' : 'status-empty'}`}>{records.length
        ? <><CheckCircle2 size={16} />Data available</> : <><CircleAlert size={16} />Waiting for flight data</>}</span>
    </header>
    <section className="report-section"><h3>Demo mission summary</h3><dl className="report-fields">
      <div><dt>Mission name</dt><dd>Lilongwe spectrum survey</dd></div><div><dt>Mission identifier</dt><dd>ASI-DEMO-024</dd></div>
      <div><dt>Operator</dt><dd>Demo Operator</dd></div><div><dt>Aircraft</dt><dd>ASI-UAV-01 (simulated)</dd></div>
      <div><dt>Mission date</dt><dd>{records.length ? when(records[0].t) : 'Not recorded'}</dd></div>
      <div><dt>Recording period</dt><dd>{records.length ? `${when(records[0].t)} – ${when(records.at(-1)!.t)}` : 'No flight data recorded'}</dd></div>
      <div><dt>Flight duration</dt><dd>{records.length > 1 ? `${Math.floor(duration / 60000)} min ${Math.floor(duration / 1000) % 60} sec` : 'Not available'}</dd></div>
      <div><dt>Mission status</dt><dd>{records.length ? 'Simulated flight data recorded' : 'Not started in this session'}</dd></div>
    </dl></section>
    <section className="report-section"><h3>Available demo information</h3>
      <p className="section-hint">Counts show records saved in this browser session.</p>
      <div className="availability-grid">
        <article><span>Flight data</span><strong>{records.length ? `${records.length} records` : 'No records available'}</strong></article>
        <article><span>Radio signals detected</span><strong>{rf.length}</strong></article>
        <article><span>AI camera detections</span><strong>{cam.length}</strong></article>
        <article><span>Connectivity interruptions</span><strong>{events.filter((e) => /connection/i.test(e.text)).length}</strong></article>
        <article><span>Safety events</span><strong>{events.filter((e) => e.level === 'crit' || e.level === 'warn').length}</strong></article>
        <article><span>Data synchronization</span><strong>{useLiveStore.getState().queue.length ? 'In progress' : 'Saved on this device'}</strong></article>
      </div>
      {!records.length ? <div className="empty-report"><CircleAlert size={22} /><div><h4>No demo flight data available</h4>
        <p>Start a simulated mission in Live Operations to create demo records.</p></div><a className="btn primary" href="/live">Open Live Operations</a></div> : null}
    </section>
    <section className="report-section"><h3>Demo report contents</h3><ul className="contents-list">
      <li>Mission identification and operator details</li><li>Recorded aircraft telemetry and flight positions</li>
      <li>Radio signal observations ({rf.length})</li><li>AI camera detections ({cam.length})</li><li>Connectivity and safety event log</li>
    </ul><p className="notice info">Demo exports are simulated browser-side records, not operational flight records or aviation approvals.</p></section>
    <section className="report-section export-section"><div><h3>Export demo data</h3>
      <p className="section-hint">Use the separate backend export controls above for compliance exports.</p></div>
      {!permitted ? <p className="notice warning">Your role cannot export reports.</p> : null}
      <div className="export-actions">
        <button className="btn primary" disabled={!permitted} onClick={exportJson}><FileJson2 size={18} />Download JSON</button>
        <button className="btn" disabled={!permitted || !records.length} onClick={exportTelemetry}><FileSpreadsheet size={18} />Export telemetry CSV</button>
        <button className="btn" disabled={!permitted || !rf.length} onClick={exportRf}><FileSpreadsheet size={18} />Export radio observations CSV</button>
        <button className="btn" onClick={() => { window.print(); setNotice('Print dialog opened.'); }}><Printer size={18} />Print</button>
      </div>
      {notice ? <p className="notice success" role="status">{notice}</p> : null}
    </section>
  </div>;
}
