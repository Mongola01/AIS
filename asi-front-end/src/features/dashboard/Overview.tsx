import { Link } from 'react-router-dom';
import { LiveMap } from '../live-operations/LiveMap';
import { STATUS_LABEL, useTelemetryView } from '../live-operations/Telemetry';
import { useLiveStore } from '../../store/liveStore';
import { fmtUtc } from '../../utils/format';

export default function Overview() {
  const { sim, last, link } = useTelemetryView();
  const { rf, cam, events, buffer, queue, missionLabel } = useLiveStore();
  const status = sim?.status ?? 'idle';
  const cards: [string, string][] = [
    ['Aircraft link', sim ? (link === 'lost' ? 'Link lost' : 'Connected (sim)') : 'No aircraft'],
    ['Battery', last ? `${last.battery.toFixed(0)}% / ${last.voltage.toFixed(1)} V` : '-'],
    ['GPS altitude', last ? `${last.alt.toFixed(0)} m` : '-'], ['Heading', last ? `${last.heading.toFixed(0)}°` : '-'],
    ['Ground speed', last ? `${last.speed.toFixed(1)} m/s` : '-'], ['Compute temp', last ? `${last.tempC.toFixed(1)} °C` : '-'],
    ['Cellular', link === 'lost' ? 'No link' : last?.lteDbm != null ? `${last.lteDbm} dBm` : '-'],
    ['RF anomalies', String(rf.length)], ['AI camera alerts', String(cam.length)], ['Sync queue', String(buffer.length + queue.length)],
  ];
  return (
    <div className="overview">
      <section className="overview-mission">
        <p className="eyebrow">CURRENT OPERATION</p><h2>Mission status</h2>
        <p className="big"><span className={`pill ${status}`}>{STATUS_LABEL[status]}</span> {missionLabel}</p>
        <div className="row wrap"><Link className="btn primary" to="/live">Open Live Operations</Link><Link className="btn" to="/planning">Mission Planning</Link></div>
        {!sim ? <p className="muted small">No simulation running. Start a demo mission from Live Operations. All values here are simulated.</p> : null}
      </section>
      <dl className="cards">{cards.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
      <section className="ov-map"><LiveMap /></section>
      <section className="overview-events"><h3>Recent events</h3>
        {events.length === 0 ? <p className="muted small">No events yet.</p> : <ul className="events">
          {events.slice(0, 8).map((e) => <li key={e.id} className={e.level}><time>{fmtUtc(e.t)}</time> {e.text}</li>)}</ul>}</section>
    </div>
  );
}
