import { useLiveStore } from '../../store/liveStore';
import { utc } from '../../utils/status';

/* Training simulation only. Backend telemetry is shown by LiveOperations from the operations store. */

export const STATUS_LABEL = { idle: 'Idle', inflight: 'In flight', loitering: 'Holding position', rtl: 'Returning to launch', aborted: 'Aborted', completed: 'Completed' } as const;

export function useTelemetryView() {
  const sim = useLiveStore((s) => s.sim);
  const records = useLiveStore((s) => s.records);
  const link = useLiveStore((s) => s.link);
  const last = [...records].reverse().find((r) => r.source === 'live');
  const ageS = sim && last && link === 'lost' ? Math.round((sim.t - last.t) / 1000) : 0;
  return { sim, last, link, ageS };
}

export function TelemetryGrid() {
  const { last, link, ageS } = useTelemetryView();
  const v = (x: number | undefined, d: number, u: string) => (x === undefined ? null : `${x.toFixed(d)}${u}`);
  const items: [string, string | null][] = [
    ['Latitude', v(last?.lat, 5, '°')], ['Longitude', v(last?.lng, 5, '°')], ['Altitude', v(last?.alt, 1, ' m')],
    ['Heading', v(last?.heading, 0, '°')], ['Ground speed', v(last?.speed, 1, ' m/s')], ['Battery', v(last?.battery, 0, '%')],
    ['Voltage', v(last?.voltage, 1, ' V')], ['Computer temp.', v(last?.tempC, 1, ' °C')],
    ['Cellular', link === 'lost' ? 'No link' : last?.lteDbm != null ? `${last.lteDbm} dBm` : null],
    ['Telemetry', link === 'lost' ? `Stale · last update ${ageS} s ago` : last ? `Simulated · ${utc(last.t)}` : null],
  ];
  return (
    <dl className={`kv cols-2 tele${link === 'lost' ? ' stale-values' : ''}`}>
      {items.map(([k, val]) => <div key={k}><dt>{k}</dt><dd className={val === null ? 'unavailable' : undefined}>{val ?? 'No data'}</dd></div>)}
    </dl>
  );
}
