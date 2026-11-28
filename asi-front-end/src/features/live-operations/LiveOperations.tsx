import { useState } from 'react';
import { OctagonX, Pause, Play, RotateCcw, Undo2, Wifi, WifiOff, X } from 'lucide-react';
import { LiveMap } from './LiveMap';
import { STATUS_LABEL, TelemetryGrid } from './Telemetry';
import { ConfirmDialog } from '../../components/modals/ConfirmDialog';
import { useLiveStore, type Command } from '../../store/liveStore';
import { useAuthStore } from '../../store/authStore';
import { hasPermission } from '../../services/permissions';
import { fmtUtc } from '../../utils/format';
import { isTerminal } from './simEngine';

const DIALOGS: Record<Command, { title: string; body: string; consequences: string[]; confirm: string; tone: 'warn' | 'crit'; ack?: boolean }> = {
  loiter: { title: 'Pause / Loiter?', body: 'The simulated aircraft will hold its current position.', tone: 'warn', confirm: 'Confirm Pause / Loiter',
    consequences: ['Mission status changes to Loitering.', 'Route progress stops until you resume.', 'Battery continues to drain.'] },
  rtl: { title: 'Return to Launch?', body: 'The simulated aircraft will abandon the route and fly to the launch point.', tone: 'warn', confirm: 'Confirm Return to Launch',
    consequences: ['Mission status changes to Return to Launch.', 'Remaining waypoints will not be flown.'] },
  abort: { title: 'Abort Mission?', body: 'The simulated mission will be terminated immediately.', tone: 'crit', confirm: 'Abort Mission', ack: true,
    consequences: ['Mission status changes to Aborted.', 'Mission execution stops and cannot be resumed.', 'Recorded data remains available for review.'] },
};

function Emergency() {
  const { sim, link, command } = useLiveStore();
  const role = useAuthStore((s) => s.user?.role);
  const [pending, setPending] = useState<Command | null>(null);
  if (!hasPermission(role, 'mission:execute')) return null; // hidden entirely for roles without the permission
  const canAbort = hasPermission(role, 'mission:abort');
  const flying = !!sim && !isTerminal(sim.status) && sim.status !== 'idle';
  const off = !flying || link === 'lost';
  const d = pending ? DIALOGS[pending] : null;
  return (
    <section className="panel emergency" aria-label="Emergency commands">
      <h3>Emergency commands</h3>
      <div className="cmds">
        <button className="btn warnbtn" disabled={off} onClick={() => setPending('loiter')}><Pause size={14} /> {sim?.status === 'loitering' ? 'Resume mission' : 'Pause / Loiter'}</button>
        <button className="btn warnbtn" disabled={off} onClick={() => setPending('rtl')}><Undo2 size={14} /> Return to Launch</button>
        {canAbort ? <button className="btn crit" disabled={off} onClick={() => setPending('abort')}><OctagonX size={14} /> Abort Mission</button> : null}
      </div>
      <p className="muted small">{link === 'lost' ? 'Flight commands unavailable: no telemetry link.' : 'Two-step confirmation · Commander only · DEMO commands'}</p>
      {d ? <ConfirmDialog open title={d.title} body={d.body} consequences={d.consequences} confirmLabel={d.confirm} tone={d.tone} requireAck={d.ack}
        onCancel={() => setPending(null)} onConfirm={() => { command(pending as Command); setPending(null); }} /> : null}
    </section>
  );
}

export default function LiveOperations() {
  const s = useLiveStore();
  const canExec = hasPermission(useAuthStore((a) => a.user?.role), 'mission:execute');
  const flying = !!s.sim && !isTerminal(s.sim.status) && s.sim.status !== 'idle';
  const status = s.sim?.status ?? 'idle';
  return (
    <div className="plan">
      <div className="plan-map">
        <div className={`linkbar ${s.link === 'lost' ? 'lost' : ''}`} role="status">
          {s.link === 'lost' ? <><WifiOff size={14} /> CELLULAR OFFLINE · telemetry is stale · onboard recording continues · {s.buffer.length} records buffered</>
            : <><Wifi size={14} /> SIMULATION · {s.sim ? 'link nominal' : 'no aircraft connected'}</>}
        </div>
        <LiveMap />
        {s.notice ? <div className={`toast ${s.notice.kind}`} role="status">{s.notice.text}<button className="icon-btn" aria-label="Dismiss" onClick={s.dismiss}><X size={12} /></button></div> : null}
      </div>
      <aside className="plan-panel" aria-label="Live operations">
        <section className="panel"><h3>Mission status</h3>
          <p className="big"><span className={`pill ${status}`}>{STATUS_LABEL[status]}</span> <small className="muted">{s.missionLabel}</small></p>
          {canExec ? (
            <div className="row wrap">
              <button className="btn primary" onClick={s.start} disabled={flying}><Play size={13} /> Start demo mission</button>
              <button className="btn" onClick={s.toggleRun} disabled={!s.sim}>{s.running ? <><Pause size={13} /> Pause clock</> : <><Play size={13} /> Resume clock</>}</button>
              <button className="btn" onClick={s.reset} disabled={!s.sim}><RotateCcw size={13} /> Reset</button>
              <label className="small">Speed <select value={s.speedMult} onChange={(e) => s.setSpeed(Number(e.target.value))}>{[1, 4, 8, 16].map((m) => <option key={m} value={m}>{m}×</option>)}</select></label>
            </div>) : <p className="muted small">View only. Mission execution is available to Mission Commanders.</p>}
          {canExec ? <div className="row wrap"><button className="btn small" disabled={!flying || s.link === 'lost'} onClick={() => s.setLink('lost')}>Simulate LTE drop</button>
            <button className="btn small" disabled={!flying || s.link === 'connected'} onClick={() => s.setLink('connected')}>Restore LTE</button></div> : null}
          <p className="muted small">A scripted LTE interruption occurs automatically at ~35% of the route (restored at ~55%).</p>
        </section>
        <section className="panel"><h3>Telemetry (simulated)</h3><TelemetryGrid /></section>
        <Emergency />
        <section className="panel"><h3>Offline synchronization</h3>
          <dl className="stats">
            <div><dt>Pending</dt><dd>{s.buffer.length + s.queue.length}</dd></div>
            <div><dt>Recovered</dt><dd>{s.recoveredCount}</dd></div>
            <div><dt>Duplicates dropped</dt><dd>{s.duplicates}</dd></div>
          </dl>
          <p className="muted small">{s.buffer.length + s.queue.length ? 'Archive pending verification.' : 'Archive verified (simulated).'}</p></section>
        <section className="panel"><h3>RF ({s.rf.length}) and AI camera ({s.cam.length}) alerts</h3>
          {s.rf.length + s.cam.length === 0 ? <p className="muted small">No detections yet.</p> : <ul className="alerts">
            {s.cam.map((c) => <li key={c.id}><b>AI</b> {c.label} {Math.round(c.confidence * 100)}% · {fmtUtc(c.t)}</li>)}
            {s.rf.map((d) => <li key={d.id}><b>RF</b> {d.id} · {d.freqMHz} MHz / {d.dbm} dBm · {fmtUtc(d.t)}</li>)}</ul>}
        </section>
        <section className="panel"><h3>Event log</h3>
          {s.events.length === 0 ? <p className="muted small">No events.</p> : <ul className="events">
            {s.events.slice(0, 25).map((e) => <li key={e.id} className={e.level}><time>{fmtUtc(e.t)}</time> {e.text}</li>)}</ul>}
        </section>
      </aside>
    </div>
  );
}
