import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { AudioWaveform, Camera, RefreshCw } from 'lucide-react';
import { api } from '../../services/api';
import type { CameraDetection, RFDetection } from '../../types';
import { useAuthStore } from '../../store/authStore';
import { useOperationsStore } from '../../store/operationsStore';
import { useLiveStore } from '../../store/liveStore';
import { Alert, DemoLabel, EmptyState, Loading, Metric, PageHeader, Panel, StatusBadge, Tabs } from '../../components/ui';
import { ago, isActiveMission, missionStatus, shortId, utc } from '../../utils/status';
import { useNow } from '../../utils/useNow';
import { hasPermission } from '../../services/permissions';

type Tab = 'rf' | 'camera' | 'training';
type Review = 'all' | 'new' | 'reviewed';

const reviewBadge = (status: RFDetection['status'], source?: RFDetection['source']) => status === 'reviewed'
  ? <StatusBadge tone="ok" label="Reviewed" title="Marked as reviewed in the backend." />
  : <StatusBadge tone="warn" label="Unverified" title={source === 'operator' ? 'Entered by an operator; not yet reviewed by an analyst.' : 'Reported by the aircraft; not yet reviewed by an analyst.'} />;
const pct = (value: number) => `${Math.round(value * 100)}%`;
const coords = (lat: number, lng: number) => `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
const localDateTime = () => {
  const date = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000);
  return date.toISOString().slice(0, 16);
};

/** Scatter of recorded detections: frequency against received level. Plots only backend records. */
function DetectionChart({ detections, selectedId, onSelect }: { detections: RFDetection[]; selectedId: string | null; onSelect: (id: string) => void }) {
  if (!detections.length) return null;
  const W = 900, H = 240, L = 56, R = 16, T = 12, B = 36;
  const fMin = Math.min(...detections.map((d) => d.freqMHz)), fMax = Math.max(...detections.map((d) => d.freqMHz));
  const dMin = Math.min(-110, ...detections.map((d) => d.dbm)), dMax = Math.max(-30, ...detections.map((d) => d.dbm));
  const span = fMax - fMin || 1;
  const lo = fMin - span * 0.05, hi = fMax + span * 0.05;
  const x = (f: number) => L + ((f - lo) / (hi - lo)) * (W - L - R);
  const y = (dbm: number) => T + ((dMax - dbm) / (dMax - dMin)) * (H - T - B);
  const ticks = [dMax, (dMax + dMin) / 2, dMin].map(Math.round);
  return <figure style={{ margin: 0 }}>
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label={`Recorded detections: ${detections.length} points from ${fMin} to ${fMax} MHz, levels ${Math.min(...detections.map((d) => d.dbm))} to ${Math.max(...detections.map((d) => d.dbm))} dBm. The same data is listed in the table below.`}>
      {ticks.map((t) => <g key={t}><line x1={L} x2={W - R} y1={y(t)} y2={y(t)} stroke="#e3e7ec" /><text x={L - 8} y={y(t) + 4} textAnchor="end" fontSize="11" fill="#586577">{t}</text></g>)}
      <line x1={L} x2={L} y1={T} y2={H - B} stroke="#aab4c1" /><line x1={L} x2={W - R} y1={H - B} y2={H - B} stroke="#aab4c1" />
      <text x={L} y={H - 12} fontSize="11" fill="#586577">{lo.toFixed(0)} MHz</text>
      <text x={W - R} y={H - 12} fontSize="11" fill="#586577" textAnchor="end">{hi.toFixed(0)} MHz</text>
      <text x={12} y={T + 8} fontSize="11" fill="#586577">dBm</text>
      {detections.map((d) => {
        const sel = d.id === selectedId;
        return <circle key={d.id} cx={x(d.freqMHz)} cy={y(d.dbm)} r={sel ? 7 : 5} onClick={() => onSelect(d.id)} style={{ cursor: 'pointer' }}
          fill={d.status === 'reviewed' ? '#17703f' : '#ffffff'} stroke={sel ? '#1c5bb8' : d.status === 'reviewed' ? '#17703f' : '#855400'} strokeWidth={sel ? 3 : 2}>
          <title>{`${d.freqMHz} MHz · ${d.dbm} dBm · ${d.status === 'reviewed' ? 'reviewed' : 'unverified'}`}</title></circle>;
      })}
    </svg>
    <figcaption className="field-hint">Each point is one recorded detection. Filled = reviewed, hollow = unverified. This is not a live spectrum sweep.</figcaption>
  </figure>;
}

export default function RFIntelligence() {
  const token = useAuthStore((s) => s.accessToken);
  const missions = useOperationsStore((s) => s.missions);
  const selectedMissionId = useOperationsStore((s) => s.selectedMissionId);
  const simRf = useLiveStore((s) => s.rf);
  const simCam = useLiveStore((s) => s.cam);
  const now = useNow(5000);
  const [missionId, setMissionId] = useState('');
  const [tab, setTab] = useState<Tab>('rf');
  const [review, setReview] = useState<Review>('all');
  const [query, setQuery] = useState('');
  const [rf, setRf] = useState<RFDetection[]>([]);
  const [camera, setCamera] = useState<CameraDetection[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadedAt, setLoadedAt] = useState<number | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const role = useAuthStore((s) => s.user?.role);
  const canReview = hasPermission(role, 'rf:review');
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewResult, setReviewResult] = useState<{ tone: 'ok' | 'crit'; text: string } | null>(null);
  const canRecord = hasPermission(role, 'rf:record');
  const [recordBusy, setRecordBusy] = useState(false);
  const [recordResult, setRecordResult] = useState<{ tone: 'ok' | 'crit'; text: string } | null>(null);
  const [rfInput, setRfInput] = useState({ freqMHz: '', dbm: '', classification: '', confidence: '50', lat: '', lng: '', t: localDateTime() });
  const [cameraInput, setCameraInput] = useState({ label: 'Human', confidence: '50', lat: '', lng: '', t: localDateTime() });

  const recordRf = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!token || !missionId) return;
    setRecordBusy(true); setRecordResult(null);
    try {
      const value = await api.recordRfDetection(missionId, {
        freqMHz: Number(rfInput.freqMHz), dbm: Number(rfInput.dbm), classification: rfInput.classification.trim(),
        confidence: Number(rfInput.confidence) / 100, lat: Number(rfInput.lat), lng: Number(rfInput.lng), t: new Date(rfInput.t).getTime(),
      }, token);
      setRf((items) => [value, ...items.filter((item) => item.id !== value.id)]);
      setSelected(value.id);
      setRecordResult({ tone: 'ok', text: 'RF detection recorded and marked as operator-entered.' });
    } catch (err) {
      setRecordResult({ tone: 'crit', text: err instanceof Error ? err.message : 'The backend refused the RF detection.' });
    } finally { setRecordBusy(false); }
  };

  const recordCamera = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!token || !missionId) return;
    setRecordBusy(true); setRecordResult(null);
    try {
      const value = await api.recordCameraDetection(missionId, {
        label: cameraInput.label, confidence: Number(cameraInput.confidence) / 100,
        lat: Number(cameraInput.lat), lng: Number(cameraInput.lng), t: new Date(cameraInput.t).getTime(),
      }, token);
      setCamera((items) => [value, ...items.filter((item) => item.id !== value.id)]);
      setRecordResult({ tone: 'ok', text: 'Camera detection recorded and marked as operator-entered.' });
    } catch (err) {
      setRecordResult({ tone: 'crit', text: err instanceof Error ? err.message : 'The backend refused the camera detection.' });
    } finally { setRecordBusy(false); }
  };

  // Marks one detection reviewed. The table only changes once the backend returns the stored record.
  const markReviewed = async (detection: RFDetection) => {
    if (!token || !missionId) return;
    setReviewBusy(true);
    setReviewResult(null);
    try {
      const updated = await api.reviewRfDetection(missionId, detection.id, token);
      setRf((items) => items.map((item) => item.id === updated.id ? updated : item));
      setReviewResult({ tone: 'ok', text: `Recorded as reviewed${updated.reviewedBy ? ` by ${updated.reviewedBy}` : ''}.` });
    } catch (err) {
      setReviewResult({ tone: 'crit', text: `Not marked reviewed: ${err instanceof Error ? err.message : 'the backend refused the request.'}` });
    } finally {
      setReviewBusy(false);
    }
  };

  const eligible = missions.filter((m) => m.status !== 'draft');
  const mission = eligible.find((m) => m.id === missionId);
  useEffect(() => {
    if (missionId || !eligible.length) return;
    setMissionId(eligible.find((m) => m.id === selectedMissionId)?.id ?? eligible[0].id);
  }, [eligible, missionId, selectedMissionId]);

  useEffect(() => {
    if (!missionId || !token) return;
    let active = true;
    setLoading(true);
    void Promise.allSettled([api.rfDetections(missionId, token), api.cameraDetections(missionId, token)]).then(([r, c]) => {
      if (!active) return;
      setRf(r.status === 'fulfilled' ? r.value : []);
      setCamera(c.status === 'fulfilled' ? c.value : []);
      const failure = [r, c].find((x): x is PromiseRejectedResult => x.status === 'rejected');
      setError(failure ? (failure.reason instanceof Error ? failure.reason.message : 'Detections could not be loaded.') : null);
      setLoadedAt(Date.now());
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [missionId, token, reload]);
  // Active missions keep receiving detections: refresh every 30 s while one is selected.
  useEffect(() => {
    if (!mission || !isActiveMission(mission.status)) return;
    const id = window.setInterval(() => setReload((n) => n + 1), 30_000);
    return () => window.clearInterval(id);
  }, [mission]);

  const term = query.trim().toLowerCase();
  const rfRows = useMemo(() => [...rf].sort((a, b) => b.t - a.t).filter((d) => (review === 'all' || d.status === review)
    && (!term || `${d.classification} ${d.freqMHz}`.toLowerCase().includes(term))), [rf, review, term]);
  const camRows = useMemo(() => [...camera].sort((a, b) => b.t - a.t).filter((d) => !term || d.label.toLowerCase().includes(term)), [camera, term]);
  const byFrequency = useMemo(() => {
    const groups = new Map<number, { count: number; strongest: number; first: number; last: number }>();
    for (const d of rf) {
      const key = Math.round(d.freqMHz);
      const g = groups.get(key);
      if (!g) groups.set(key, { count: 1, strongest: d.dbm, first: d.t, last: d.t });
      else groups.set(key, { count: g.count + 1, strongest: Math.max(g.strongest, d.dbm), first: Math.min(g.first, d.t), last: Math.max(g.last, d.t) });
    }
    return [...groups.entries()].sort((a, b) => b[1].count - a[1].count);
  }, [rf]);
  const active = rf.find((d) => d.id === selected);
  const latest = Math.max(0, ...rf.map((d) => d.t), ...camera.map((d) => d.t));
  const hasTraining = simRf.length > 0 || simCam.length > 0;

  return <div className="page">
    <PageHeader title="Detections" description="Review aircraft reports or enter RF and camera observations for a mission. Every record shows whether it came from the aircraft or an operator."
      actions={<button type="button" className="btn" disabled={!missionId || loading} onClick={() => setReload((n) => n + 1)}><RefreshCw size={16} aria-hidden />{loading ? 'Loading…' : 'Refresh'}</button>} />

    {!eligible.length && !hasTraining ? <EmptyState icon={AudioWaveform} title="No missions with detections">Detections are recorded during submitted missions. Commanders see the missions they planned; analysts see every mission.</EmptyState> : <>
      <div className="filters" role="search" aria-label="Filter detections">
        {eligible.length ? <div className="field grow"><label htmlFor="det-mission">Mission</label>
          <select id="det-mission" value={missionId} onChange={(e) => { setMissionId(e.target.value); setSelected(null); }}>
            {eligible.map((m) => <option key={m.id} value={m.id}>{shortId(m.id)} · {missionStatus(m.status).label}{m.assignedAircraft ? ` · ${m.assignedAircraft}` : ''}</option>)}
          </select></div> : null}
        {tab === 'rf' ? <div className="field"><label htmlFor="det-review">Review status</label>
          <select id="det-review" value={review} onChange={(e) => setReview(e.target.value as Review)}>
            <option value="all">All</option><option value="new">Unverified</option><option value="reviewed">Reviewed</option>
          </select></div> : null}
        <div className="field grow"><label htmlFor="det-search">{tab === 'camera' ? 'Search label' : 'Search classification or MHz'}</label>
          <input id="det-search" type="search" value={query} onChange={(e) => setQuery(e.target.value)} /></div>
      </div>

      {error ? <Alert tone="warn" live="polite" title="Some detections could not be loaded.">{error}</Alert> : null}

      {mission ? <div className="metrics" role="group" aria-label="Detection summary">
        <Metric label="RF detections" value={rf.length} detail={`${rf.filter((d) => d.status !== 'reviewed').length} unverified`} />
        <Metric label="Distinct frequencies" value={byFrequency.length} detail="Rounded to 1 MHz" />
        <Metric label="Camera detections" value={camera.length} detail="All unverified" />
        <Metric label="Latest detection" value={latest ? ago(latest, now) : '—'} detail={loadedAt ? `List loaded ${utc(loadedAt)}${isActiveMission(mission.status) ? ' · refreshes every 30 s' : ''}` : undefined} />
      </div> : null}

      <Tabs label="Detection type" value={tab} onChange={(t) => { setTab(t); setSelected(null); }} tabs={[
        { id: 'rf', label: `RF (${rf.length})` }, { id: 'camera', label: `Camera (${camera.length})` },
        ...(hasTraining ? [{ id: 'training' as const, label: 'Training simulation' }] : []),
      ]} />

      {recordResult ? <Alert tone={recordResult.tone} live="polite">{recordResult.text}</Alert> : null}
      {mission && canRecord && tab === 'rf' ? <Panel title="Record an RF detection" description="Enter a field observation. It will be labeled operator-entered." collapsible defaultOpen={false}>
        <form className="stack" onSubmit={(event) => { void recordRf(event); }}>
          <div className="grid-3">
            <div className="field"><label htmlFor="rf-frequency">Frequency (MHz)</label><input id="rf-frequency" type="number" min="100" max="6000" step="any" required value={rfInput.freqMHz} onChange={(e) => setRfInput({ ...rfInput, freqMHz: e.target.value })} /></div>
            <div className="field"><label htmlFor="rf-level">Signal level (dBm)</label><input id="rf-level" type="number" min="-160" max="30" step="any" required value={rfInput.dbm} onChange={(e) => setRfInput({ ...rfInput, dbm: e.target.value })} /></div>
            <div className="field"><label htmlFor="rf-confidence">Confidence (%)</label><input id="rf-confidence" type="number" min="0" max="100" step="1" required value={rfInput.confidence} onChange={(e) => setRfInput({ ...rfInput, confidence: e.target.value })} /></div>
            <div className="field"><label htmlFor="rf-lat">Latitude</label><input id="rf-lat" type="number" min="-90" max="90" step="any" required value={rfInput.lat} onChange={(e) => setRfInput({ ...rfInput, lat: e.target.value })} /></div>
            <div className="field"><label htmlFor="rf-lng">Longitude</label><input id="rf-lng" type="number" min="-180" max="180" step="any" required value={rfInput.lng} onChange={(e) => setRfInput({ ...rfInput, lng: e.target.value })} /></div>
            <div className="field"><label htmlFor="rf-time">Observed at</label><input id="rf-time" type="datetime-local" required value={rfInput.t} onChange={(e) => setRfInput({ ...rfInput, t: e.target.value })} /></div>
          </div>
          <div className="field"><label htmlFor="rf-classification">Classification</label><input id="rf-classification" maxLength={120} required value={rfInput.classification} onChange={(e) => setRfInput({ ...rfInput, classification: e.target.value })} placeholder="e.g. Unknown transmitter" /></div>
          <div className="button-row"><button type="submit" className="btn primary" disabled={recordBusy}>{recordBusy ? 'Saving…' : 'Save RF detection'}</button></div>
        </form>
      </Panel> : null}
      {mission && canRecord && tab === 'camera' ? <Panel title="Record a camera detection" description="Log a visual observation. It will be labeled operator-entered." collapsible defaultOpen={false}>
        <form className="stack" onSubmit={(event) => { void recordCamera(event); }}>
          <div className="grid-3">
            <div className="field"><label htmlFor="camera-label">Detection label</label><select id="camera-label" value={cameraInput.label} onChange={(e) => setCameraInput({ ...cameraInput, label: e.target.value })}>
              <option>Human</option><option>Antenna</option><option>Obstacle</option><option>Structure</option><option>Radio equipment</option>
            </select></div>
            <div className="field"><label htmlFor="camera-confidence">Confidence (%)</label><input id="camera-confidence" type="number" min="0" max="100" step="1" required value={cameraInput.confidence} onChange={(e) => setCameraInput({ ...cameraInput, confidence: e.target.value })} /></div>
            <div className="field"><label htmlFor="camera-time">Observed at</label><input id="camera-time" type="datetime-local" required value={cameraInput.t} onChange={(e) => setCameraInput({ ...cameraInput, t: e.target.value })} /></div>
            <div className="field"><label htmlFor="camera-lat">Latitude</label><input id="camera-lat" type="number" min="-90" max="90" step="any" required value={cameraInput.lat} onChange={(e) => setCameraInput({ ...cameraInput, lat: e.target.value })} /></div>
            <div className="field"><label htmlFor="camera-lng">Longitude</label><input id="camera-lng" type="number" min="-180" max="180" step="any" required value={cameraInput.lng} onChange={(e) => setCameraInput({ ...cameraInput, lng: e.target.value })} /></div>
          </div>
          <div className="button-row"><button type="submit" className="btn primary" disabled={recordBusy}>{recordBusy ? 'Saving…' : 'Save camera detection'}</button></div>
        </form>
      </Panel> : null}

      {loading && !loadedAt ? <Loading label="Loading detections…" /> : null}

      {tab === 'rf' && mission ? <div className="split">
        <div className="stack">
          <Panel title="Detections by frequency and level" flush={false}>
            {rf.length ? <DetectionChart detections={rfRows} selectedId={selected} onSelect={(id) => { setSelected(id); setReviewResult(null); }} />
              : <EmptyState compact icon={AudioWaveform} title="No RF detections recorded">The aircraft has not reported RF detections for this mission.</EmptyState>}
          </Panel>
          {rf.length ? <Panel title={`Detection log (${rfRows.length})`} flush>
            {rfRows.length ? <div className="table-wrap" style={{ maxHeight: 480 }}><table className="data">
              <caption className="sr-only">RF detections, newest first. Times are UTC.</caption>
              <thead><tr><th scope="col">Time (UTC)</th><th scope="col" className="num">Frequency</th><th scope="col" className="num">Level</th><th scope="col">Classification</th><th scope="col">Source</th>
                <th scope="col" className="num">Reported confidence</th><th scope="col">Review</th><th scope="col"><span className="sr-only">Details</span></th></tr></thead>
              <tbody>{rfRows.map((d) => <tr key={d.id} className={selected === d.id ? 'selected' : undefined}>
                <td className="mono nowrap">{utc(d.t, true)}</td><td className="num">{d.freqMHz} MHz</td><td className="num">{d.dbm} dBm</td>
                <td>{d.classification || <span className="muted">Unclassified</span>}</td><td>{d.source === 'operator' ? `Operator-entered${d.recordedBy ? ` by ${d.recordedBy}` : ''}` : 'Aircraft'}</td><td className="num">{pct(d.confidence)}</td><td>{reviewBadge(d.status, d.source)}</td>
                <td className="row-action"><button type="button" className="btn small" aria-pressed={selected === d.id} onClick={() => { setSelected(d.id); setReviewResult(null); }}>Details</button></td>
              </tr>)}</tbody></table></div>
              : <div className="panel-body"><p className="muted">No detections match these filters.</p></div>}
          </Panel> : null}
        </div>
        <div className="stack">
          <Panel title="Selected detection">
            {active ? <dl className="kv-rows">
              <div><dt>Frequency</dt><dd>{active.freqMHz} MHz</dd></div>
              <div><dt>Received level</dt><dd>{active.dbm} dBm</dd></div>
              <div><dt>Classification</dt><dd>{active.classification || 'Unclassified'}</dd></div>
              <div><dt>Reported confidence</dt><dd>{pct(active.confidence)}</dd></div>
              <div><dt>Source</dt><dd>{active.source === 'operator' ? `Operator-entered${active.recordedBy ? ` by ${active.recordedBy}` : ''}` : 'Aircraft'}</dd></div>
              <div><dt>Review status</dt><dd>{reviewBadge(active.status)}</dd></div>
              {active.reviewedAt ? <div><dt>Reviewed</dt><dd>{active.reviewedBy ?? 'Unknown operator'} · <span className="mono">{utc(active.reviewedAt, true)}</span></dd></div> : null}
              <div><dt>Recorded</dt><dd className="mono">{utc(active.t, true)}</dd></div>
              <div><dt>Location</dt><dd className="mono">{coords(active.lat, active.lng)}</dd></div>
              <div><dt>Aircraft</dt><dd className="mono">{mission.assignedAircraft ?? 'Not recorded'}</dd></div>
              <div><dt>Record ID</dt><dd className="mono small">{active.id}</dd></div>
            </dl> : <p className="muted small">Choose Details on a row, or a point on the chart.</p>}
            {active ? <div className="review-actions">
              {active.status === 'reviewed' ? null : canReview
                ? <button type="button" className="btn primary" disabled={reviewBusy} aria-busy={reviewBusy} onClick={() => { void markReviewed(active); }}>
                  {reviewBusy ? 'Recording…' : 'Mark as reviewed'}</button>
                : <p className="muted small">Your role can view detections but not review them.</p>}
              {reviewResult ? <Alert tone={reviewResult.tone} live={reviewResult.tone === 'crit' ? 'assertive' : 'polite'} className="small">{reviewResult.text}</Alert> : null}
              <p className="field-hint">Reviewing records who checked the detection and when. The aircraft's classification and confidence are kept unchanged.</p>
            </div> : null}
          </Panel>
          {byFrequency.length ? <Panel title="Frequency summary" flush>
            <div className="table-wrap"><table className="data">
              <caption className="sr-only">Detections grouped by frequency</caption>
              <thead><tr><th scope="col" className="num">MHz</th><th scope="col" className="num">Count</th><th scope="col" className="num">Strongest</th><th scope="col">Last seen</th></tr></thead>
              <tbody>{byFrequency.slice(0, 12).map(([f, g]) => <tr key={f}><td className="num">{f}</td><td className="num">{g.count}</td><td className="num">{g.strongest} dBm</td><td className="nowrap">{ago(g.last, now)}</td></tr>)}</tbody>
            </table></div>
          </Panel> : null}
        </div>
      </div> : null}

      {tab === 'camera' && mission ? <Panel title={`Camera detections (${camRows.length})`} flush>
        {camRows.length ? <div className="table-wrap"><table className="data">
          <caption className="sr-only">Camera detections, newest first</caption>
          <thead><tr><th scope="col">Time (UTC)</th><th scope="col">Label</th><th scope="col" className="num">Reported confidence</th><th scope="col">Location</th><th scope="col">Source</th><th scope="col">Review</th></tr></thead>
          <tbody>{camRows.map((d) => <tr key={d.id}><td className="mono nowrap">{utc(d.t, true)}</td><td>{d.label}</td><td className="num">{pct(d.confidence)}</td>
            <td className="mono">{coords(d.lat, d.lng)}</td><td>{d.source === 'operator' ? `Operator-entered${d.recordedBy ? ` by ${d.recordedBy}` : ''}` : 'Aircraft'}</td><td><StatusBadge tone="warn" label="Unverified" title={d.source === 'operator' ? 'Operator-entered observation; not independently verified.' : 'Automatic classification; no review workflow exists for camera detections.'} /></td></tr>)}</tbody>
        </table></div> : <div className="panel-body"><EmptyState compact icon={Camera} title={camera.length ? 'No detections match this search' : 'No camera detections recorded'}>
          {camera.length ? 'Clear the search to see all camera detections.' : 'The aircraft has not reported camera detections for this mission.'}</EmptyState></div>}
      </Panel> : null}

      {tab === 'training' ? <Panel title={<span className="row">Training simulation detections <DemoLabel /></span>} flush>
        <div className="panel-body"><Alert tone="demo">Generated in this browser by the training simulation. These are not real observations and are never sent to the backend.</Alert></div>
        <div className="table-wrap"><table className="data">
          <thead><tr><th scope="col">Time (UTC)</th><th scope="col">Type</th><th scope="col">Details</th></tr></thead>
          <tbody>{[...simRf.map((d) => ({ id: d.id, t: d.t, type: 'RF', text: `${d.freqMHz} MHz · ${d.dbm} dBm · ${d.classification}` })),
            ...simCam.map((d) => ({ id: d.id, t: d.t, type: 'Camera', text: d.label }))].sort((a, b) => b.t - a.t).map((r) =>
            <tr key={`${r.type}-${r.id}`}><td className="mono nowrap">{utc(r.t)}</td><td>{r.type} (simulated)</td><td>{r.text}</td></tr>)}</tbody>
        </table></div>
      </Panel> : null}
    </>}
  </div>;
}
