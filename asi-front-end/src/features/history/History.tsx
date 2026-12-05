import { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import { CircleMarker, MapContainer, Polyline, TileLayer, Tooltip, useMap } from 'react-leaflet';
import { History as HistoryIcon, Pause, Play, SkipBack, SkipForward, StepBack, StepForward } from 'lucide-react';
import { api } from '../../services/api';
import type { TelemetryRecord } from '../../types';
import { useAuthStore } from '../../store/authStore';
import { useOperationsStore } from '../../store/operationsStore';
import { useLiveStore } from '../../store/liveStore';
import { MAP_PROVIDERS, DEFAULT_MAP_PROVIDER } from '../../services/mapProviders';
import { Alert, DemoLabel, EmptyState, Loading, PageHeader, Panel, StatusBadge } from '../../components/ui';
import { formatAge, missionStatus, shortId, utc } from '../../utils/status';
import { toRuns } from '../live-operations/offlineSync';

const TICK_MS = 250;
const GAP_MS = 30_000;
const SPEEDS = [1, 2, 4, 8, 16] as const;
const SOURCE_LABEL: Record<TelemetryRecord['source'], { label: string; detail: string }> = {
  live: { label: 'Live', detail: 'Received while the aircraft was connected.' },
  recovered: { label: 'Recovered', detail: 'Stored on the aircraft during a link outage and uploaded afterwards.' },
  historical: { label: 'Historical', detail: 'Loaded from the backend archive.' },
};
const TRACK_STYLE = { live: { color: '#1c8fd6', weight: 3 }, recovered: { color: '#d08a00', weight: 3, dashArray: '6 6' }, historical: { color: '#586577', weight: 3 } };

function FitTrack({ points }: { points: [number, number][] }) {
  const map = useMap();
  const fitted = useRef('');
  useEffect(() => {
    const key = `${points.length}:${points[0]?.join(',')}`;
    if (points.length > 1 && fitted.current !== key) { map.fitBounds(L.latLngBounds(points), { padding: [24, 24], maxZoom: 17 }); fitted.current = key; }
  }, [map, points]);
  return null;
}

export default function History() {
  const token = useAuthStore((s) => s.accessToken);
  const missions = useOperationsStore((s) => s.missions);
  const selectedMissionId = useOperationsStore((s) => s.selectedMissionId);
  const simRecords = useLiveStore((s) => s.records);
  const [source, setSource] = useState<string>(''); // mission id, or 'training'
  const [records, setRecords] = useState<TelemetryRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cursor, setCursor] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<typeof SPEEDS[number]>(4);

  const eligible = missions.filter((m) => m.status !== 'draft');
  useEffect(() => {
    if (source) return;
    if (eligible.length) setSource(eligible.find((m) => m.id === selectedMissionId)?.id ?? eligible[0].id);
    else if (simRecords.length) setSource('training');
  }, [eligible, selectedMissionId, simRecords.length, source]);

  const training = source === 'training';
  useEffect(() => {
    setPlaying(false); setCursor(0);
    if (!source || training || !token) { setRecords([]); setError(null); return; }
    let active = true;
    setLoading(true);
    api.telemetry(source, token).then((data) => { if (active) { setRecords(data); setError(null); } })
      .catch((e: unknown) => { if (active) { setRecords([]); setError(e instanceof Error ? e.message : 'Telemetry could not be loaded.'); } })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [source, training, token]);

  const ordered = useMemo(() => [...(training ? simRecords : records)].sort((a, b) => a.t - b.t || a.seq - b.seq), [training, simRecords, records]);
  const rec = ordered[Math.min(cursor, ordered.length - 1)];
  const points = useMemo(() => ordered.map((r) => [r.lat, r.lng] as [number, number]), [ordered]);
  const runs = useMemo(() => toRuns(ordered), [ordered]);
  const gaps = useMemo(() => ordered.slice(1).flatMap((r, i) => r.t - ordered[i].t > GAP_MS ? [{ from: ordered[i].t, to: r.t, index: i + 1 }] : []), [ordered]);
  const start = ordered[0]?.t ?? 0, end = ordered.at(-1)?.t ?? 0;

  // Real playback: advances a clock by TICK_MS × speed and moves to the latest record at or before it.
  const clock = useRef(0);
  useEffect(() => { if (!playing && rec) clock.current = rec.t; }, [rec, playing]);
  useEffect(() => {
    if (!playing || ordered.length < 2) return;
    const id = window.setInterval(() => {
      clock.current += TICK_MS * speed;
      setCursor((current) => {
        let next = current;
        while (next < ordered.length - 1 && ordered[next + 1].t <= clock.current) next += 1;
        // Skip across a data gap (after showing the last record before it for 1 s of recording time)
        // instead of waiting through it in real time.
        if (next === current && next < ordered.length - 1 && ordered[next + 1].t - ordered[next].t > GAP_MS
          && clock.current - ordered[next].t >= 1000) {
          next += 1;
          clock.current = ordered[next].t;
        }
        if (next >= ordered.length - 1) setPlaying(false);
        return next;
      });
    }, TICK_MS);
    return () => window.clearInterval(id);
  }, [playing, speed, ordered]);

  const step = (delta: number) => { setPlaying(false); setCursor((c) => Math.max(0, Math.min(ordered.length - 1, c + delta))); };
  const mission = eligible.find((m) => m.id === source);
  const provider = MAP_PROVIDERS.find((p) => p.id === DEFAULT_MAP_PROVIDER) ?? MAP_PROVIDERS[0];

  return <div className="page">
    <PageHeader title="Flight replay" description="Step through or play back the telemetry recorded for a mission. Positions are shown exactly as recorded; gaps where no data was received are marked, not filled in." />
    {!eligible.length && !simRecords.length ? <EmptyState icon={HistoryIcon} title="Nothing to replay yet">Telemetry is recorded once a submitted mission is flown. Commanders see the missions they planned; analysts see every mission.</EmptyState> : <>
      <div className="filters">
        <div className="field grow"><label htmlFor="replay-source">Recording</label>
          <select id="replay-source" value={source} onChange={(e) => setSource(e.target.value)}>
            {eligible.map((m) => <option key={m.id} value={m.id}>Mission {shortId(m.id)} · {missionStatus(m.status).label}{m.assignedAircraft ? ` · ${m.assignedAircraft}` : ''}</option>)}
            {simRecords.length ? <option value="training">Training simulation (this browser, simulated)</option> : null}
          </select></div>
      </div>
      {training ? <Alert tone="demo" title="Training simulation">These records were generated in this browser and do not come from an aircraft.</Alert> : null}
      {error ? <Alert tone="crit" live="assertive" title="Telemetry could not be loaded.">{error}</Alert> : null}
      {loading ? <Loading label="Loading telemetry…" /> : !rec ? <EmptyState compact icon={HistoryIcon} title="No telemetry recorded">
        {mission ? 'The backend holds no telemetry for this mission yet.' : 'No records.'}</EmptyState> : <div className="split">
        <div className="stack">
          <div className="replay-map">
            <MapContainer center={[rec.lat, rec.lng]} zoom={15} scrollWheelZoom style={{ height: '100%' }}>
              <TileLayer attribution={provider.attribution} url={provider.url} maxZoom={provider.maxZoom} />
              <FitTrack points={points} />
              {runs.map((run, i) => <Polyline key={i} positions={run.pts} pathOptions={TRACK_STYLE[run.source]} />)}
              <CircleMarker center={[rec.lat, rec.lng]} radius={8} pathOptions={{ color: '#ffffff', fillColor: '#1c5bb8', fillOpacity: 1, weight: 3 }}>
                <Tooltip permanent direction="right">{utc(rec.t)}</Tooltip></CircleMarker>
            </MapContainer>
          </div>
          <Panel title="Playback">
            <label htmlFor="replay-pos" className="field-label">Position in recording</label>
            <input id="replay-pos" type="range" min={0} max={ordered.length - 1} value={cursor} aria-valuetext={`${utc(rec.t, true)}, record ${cursor + 1} of ${ordered.length}`}
              onChange={(e) => { setPlaying(false); setCursor(Number(e.target.value)); }} />
            <div className="row between small muted"><span className="mono">{utc(start, true)}</span><span>Record {cursor + 1} of {ordered.length}</span><span className="mono">{utc(end, true)}</span></div>
            <div className="replay-controls" style={{ marginTop: 'var(--s3)' }}>
              <button type="button" className="btn" onClick={() => step(-ordered.length)} disabled={cursor === 0}><SkipBack size={16} aria-hidden />Start</button>
              <button type="button" className="btn" onClick={() => step(-1)} disabled={cursor === 0}><StepBack size={16} aria-hidden />Previous</button>
              <button type="button" className="btn primary" disabled={ordered.length < 2} onClick={() => { if (cursor >= ordered.length - 1) setCursor(0); setPlaying(!playing); }}>
                {playing ? <><Pause size={16} aria-hidden />Pause</> : <><Play size={16} aria-hidden />Play</>}</button>
              <button type="button" className="btn" onClick={() => step(1)} disabled={cursor >= ordered.length - 1}>Next<StepForward size={16} aria-hidden /></button>
              <button type="button" className="btn" onClick={() => step(ordered.length)} disabled={cursor >= ordered.length - 1}>End<SkipForward size={16} aria-hidden /></button>
              <div className="field" style={{ margin: 0, flexDirection: 'row', alignItems: 'center', gap: 'var(--s2)' }}>
                <label htmlFor="replay-speed">Speed</label>
                <select id="replay-speed" value={speed} onChange={(e) => setSpeed(Number(e.target.value) as typeof SPEEDS[number])} style={{ width: 'auto' }}>
                  {SPEEDS.map((s) => <option key={s} value={s}>{s}×</option>)}</select>
              </div>
            </div>
            <p className="field-hint" aria-live="polite">{playing ? `Playing at ${speed}× recorded time. Data gaps are skipped.` : 'Paused.'}</p>
          </Panel>
        </div>
        <div className="stack">
          <Panel title="At this moment">
            <dl className="kv-rows">
              <div><dt>Time</dt><dd className="mono">{utc(rec.t, true)}</dd></div>
              <div><dt>Position</dt><dd className="mono">{rec.lat.toFixed(5)}, {rec.lng.toFixed(5)}</dd></div>
              <div><dt>Altitude</dt><dd>{rec.alt.toFixed(1)} m</dd></div>
              <div><dt>Ground speed</dt><dd>{rec.speed.toFixed(1)} m/s</dd></div>
              <div><dt>Heading</dt><dd>{rec.heading.toFixed(0)}°</dd></div>
              <div><dt>Battery</dt><dd>{rec.battery.toFixed(0)}% · {rec.voltage.toFixed(2)} V</dd></div>
              <div><dt>Cellular</dt><dd>{rec.lteDbm == null ? 'Not reported' : `${rec.lteDbm} dBm`}</dd></div>
              <div><dt>Record source</dt><dd><StatusBadge tone={rec.source === 'recovered' ? 'warn' : 'neutral'} label={SOURCE_LABEL[rec.source].label} title={SOURCE_LABEL[rec.source].detail} /></dd></div>
            </dl>
          </Panel>
          <Panel title="Recording summary">
            <dl className="kv-rows">
              <div><dt>Duration</dt><dd>{formatAge(end - start)}</dd></div>
              <div><dt>Records</dt><dd>{ordered.length}</dd></div>
              <div><dt>Recovered after outages</dt><dd>{ordered.filter((r) => r.source === 'recovered').length}</dd></div>
              <div><dt>Gaps over 30 s</dt><dd>{gaps.length}</dd></div>
            </dl>
            {gaps.length ? <ul className="record-list" aria-label="Data gaps">{gaps.slice(0, 6).map((g) => <li key={g.from}>
              <time>{utc(g.from)}</time><span>No data for {formatAge(g.to - g.from)} <button type="button" className="link" onClick={() => { setPlaying(false); setCursor(g.index); }}>Go to end of gap</button></span></li>)}</ul> : null}
            <div className="ops-map-legend" style={{ position: 'static', maxWidth: 'none', marginTop: 'var(--s3)' }}>
              <span><i className="legend-live" /> Live</span><span><i className="legend-recovered" /> Recovered</span>
            </div>
          </Panel>
          {training ? <p className="small"><DemoLabel /> Simulated recording.</p> : null}
        </div>
      </div>}
    </>}
  </div>;
}
