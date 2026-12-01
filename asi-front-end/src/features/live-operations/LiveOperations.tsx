import { useEffect, useState } from 'react';
import { OctagonX, Pause, Play, RotateCcw, Undo2, Wifi, WifiOff, X } from 'lucide-react';
import { LiveMap } from './LiveMap';
import { STATUS_LABEL, TelemetryGrid } from './Telemetry';
import { ConfirmDialog } from '../../components/modals/ConfirmDialog';
import { useLiveStore, type Command } from '../../store/liveStore';
import { useAuthStore } from '../../store/authStore';
import { useMissionStore } from '../../store/missionStore';
import { hasPermission } from '../../services/permissions';
import { fmtUtc } from '../../utils/format';
import { isTerminal } from './simEngine';
import { useBackendMissionData } from './useBackendMissionData';

const DIALOGS: Record<Command, { title: string; body: string; consequences: string[]; confirm: string; tone: 'warn' | 'crit'; ack?: boolean }> = {
  loiter: { title: 'Pause / Loiter?', body: 'Confirm queuing a loiter command for the active mission.', tone: 'warn', confirm: 'Confirm Pause / Loiter',
    consequences: ['Backend commands may expire before the aircraft retrieves them.', 'Queueing does not confirm delivery or execution.', 'Demo mode only changes simulated state.'] },
  rtl: { title: 'Return to Launch?', body: 'Confirm queuing a return-to-launch command for the active mission.', tone: 'warn', confirm: 'Confirm Return to Launch',
    consequences: ['Backend commands may expire before the aircraft retrieves them.', 'Queueing does not confirm delivery or execution.', 'Demo mode only changes simulated state.'] },
  abort: { title: 'Abort Mission?', body: 'Confirm queuing an abort command for the active mission.', tone: 'crit', confirm: 'Abort Mission', ack: true,
    consequences: ['Backend commands may expire before the aircraft retrieves them.', 'Queueing does not confirm delivery or execution.', 'Demo mode only changes simulated state.'] },
};

function Emergency() {
  const { sim, link, command } = useLiveStore();
  const backendCommandBusy = useLiveStore((s) => s.backendCommandBusy);
  const mission = useMissionStore();
  const role = useAuthStore((s) => s.user?.role);
  const [pending, setPending] = useState<Command | null>(null);
  if (!hasPermission(role, 'mission:execute')) return null; // hidden entirely for roles without the permission
  const canAbort = hasPermission(role, 'mission:abort');
  const flying = !!sim && !isTerminal(sim.status) && sim.status !== 'idle';
  const backendMission = mission.status === 'submitted' && !!mission.backendMissionId;
  const backendAssigned = backendMission && !!mission.assignedAircraft;
  const off = backendMission
    ? !backendAssigned || backendCommandBusy
    : !flying || link === 'lost';
  const d = pending ? DIALOGS[pending] : null;
  return (
    <section className="panel emergency" aria-label="Emergency commands">
      <h3>Emergency commands</h3>
      <div className="cmds">
        <button className="btn warnbtn" disabled={off} onClick={() => setPending('loiter')}><Pause size={14} /> {backendMission ? 'Queue Loiter' : sim?.status === 'loitering' ? 'Resume mission' : 'Pause / Loiter'}</button>
        <button className="btn warnbtn" disabled={off} onClick={() => setPending('rtl')}><Undo2 size={14} /> Return to Launch</button>
        {canAbort ? <button className="btn crit" disabled={off} onClick={() => setPending('abort')}><OctagonX size={14} /> Abort Mission</button> : null}
      </div>
      <p className="muted small">{backendMission
        ? backendAssigned ? `Two-step confirmation · Backend queues commands for ${mission.assignedAircraft}; delivery is not confirmed.`
          : 'Assign this submitted mission to a provisioned aircraft before queueing commands.'
        : link === 'lost' ? 'Demo commands unavailable: no telemetry link.' : 'Two-step confirmation · Commander only · Demo simulation commands'}</p>
      {d ? <ConfirmDialog open title={d.title} body={d.body} consequences={d.consequences} confirmLabel={d.confirm} tone={d.tone} requireAck={d.ack}
        onCancel={() => setPending(null)} onConfirm={() => { command(pending as Command); setPending(null); }} /> : null}
    </section>
  );
}

export default function LiveOperations() {
  useBackendMissionData();
  const s = useLiveStore();
  const backendMissionId = useMissionStore((m) => m.backendMissionId);
  const backendMissionStatus = useMissionStore((m) => m.status);
  const assignedAircraft = useMissionStore((m) => m.assignedAircraft);
  const refreshBackendCommands = useLiveStore((l) => l.refreshBackendCommands);
  const refreshBackendData = useLiveStore((l) => l.refreshBackendData);
  useEffect(() => {
    if (!backendMissionId) return;
    void refreshBackendCommands();
    const timer = window.setInterval(() => { void refreshBackendCommands(); }, 10000);
    return () => window.clearInterval(timer);
  }, [backendMissionId, refreshBackendCommands]);
  const canExec = hasPermission(useAuthStore((a) => a.user?.role), 'mission:execute');
  const flying = !!s.sim && !isTerminal(s.sim.status) && s.sim.status !== 'idle';
  const status = s.sim?.status ?? 'idle';
  return (
    <div className="plan">
      <div className="plan-map">
        <div className={`linkbar ${!backendMissionId && s.link === 'lost' ? 'lost' : ''}`} role="status">
          {backendMissionId ? <><Wifi size={14} /> BACKEND MISSION · {assignedAircraft ?? 'not assigned'} · telemetry polled every 10 seconds</>
            : s.link === 'lost' ? <><WifiOff size={14} /> DEMO CELLULAR OFFLINE · telemetry is stale · onboard recording continues · {s.buffer.length} records buffered</>
              : <><Wifi size={14} /> SIMULATION · {s.sim ? 'link nominal' : 'no aircraft connected'}</>}
        </div>
        <LiveMap />
        {s.notice ? <div className={`toast ${s.notice.kind}`} role="status">{s.notice.text}<button className="icon-btn" aria-label="Dismiss" onClick={s.dismiss}><X size={12} /></button></div> : null}
      </div>
      <aside className="plan-panel" aria-label="Live operations">
        <section className="panel"><h3>Mission status</h3>
          <p className="big"><span className={`pill ${backendMissionId ? backendMissionStatus : status}`}>{backendMissionId ? backendMissionStatus : STATUS_LABEL[status]}</span> <small className="muted">{backendMissionId ? `Backend mission ${backendMissionId}` : s.missionLabel}</small></p>
          {canExec ? (
            <div className="row wrap">
              <button className="btn primary" onClick={s.start} disabled={flying || !!backendMissionId}><Play size={13} /> Start demo mission</button>
              <button className="btn" onClick={s.toggleRun} disabled={!s.sim}>{s.running ? <><Pause size={13} /> Pause clock</> : <><Play size={13} /> Resume clock</>}</button>
              <button className="btn" onClick={s.reset} disabled={!s.sim}><RotateCcw size={13} /> Reset</button>
              <label className="small">Speed <select value={s.speedMult} onChange={(e) => s.setSpeed(Number(e.target.value))}>{[1, 4, 8, 16].map((m) => <option key={m} value={m}>{m}×</option>)}</select></label>
            </div>) : <p className="muted small">View only. Mission execution is available to Mission Commanders.</p>}
          {canExec ? <div className="row wrap"><button className="btn small" disabled={!flying || s.link === 'lost'} onClick={() => s.setLink('lost')}>Simulate LTE drop</button>
            <button className="btn small" disabled={!flying || s.link === 'connected'} onClick={() => s.setLink('connected')}>Restore LTE</button></div> : null}
          <p className="muted small">{backendMissionId ? 'Demo simulation controls are disabled while a backend mission is active.' : 'A scripted LTE interruption occurs automatically at ~35% of the demo route (restored at ~55%).'}</p>
        </section>
        <section className="panel"><h3>{backendMissionId ? 'Backend telemetry' : 'Telemetry (simulated)'}</h3>
          {backendMissionId && s.backendDataError ? <p className="field-err" role="alert">{s.backendDataError}</p> : null}
          <TelemetryGrid />
          {backendMissionId ? <button className="btn small" disabled={s.backendDataBusy} onClick={() => { void refreshBackendData(); }}>
            {s.backendDataBusy ? 'Refreshing…' : 'Refresh telemetry and detections'}
          </button> : null}
        </section>
        <Emergency />
        {backendMissionId ? <section className="panel"><h3>Backend command queue</h3>
          {s.backendCommands.length === 0 ? <p className="muted small">No backend commands recorded for this mission.</p> : <ul className="events">
            {s.backendCommands.map((c) => <li key={c.id}><strong>{c.type.toUpperCase()}</strong> · {c.status}
              {c.createdAt ? <> · {c.createdAt}</> : null}{c.expiresAt ? <> · expires {c.expiresAt}</> : null}</li>)}</ul>}
          <button className="btn small" onClick={() => { void refreshBackendCommands(); }}>Refresh command history</button>
        </section> : null}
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
