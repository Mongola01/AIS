import { useLiveStore } from '../../store/liveStore';
import { useMissionStore } from '../../store/missionStore';
import { fmtUtc } from '../../utils/format';

export const STATUS_LABEL = { idle: 'Idle', inflight: 'In flight', loitering: 'Loitering', rtl: 'Return to launch', aborted: 'Aborted', completed: 'Completed' } as const;

export function useTelemetryView() {
  const { sim, records, link } = useLiveStore();
  const backendMissionId = useMissionStore((s) => s.backendMissionId);
  const last = backendMissionId ? records.at(-1) : [...records].reverse().find((r) => r.source === 'live');
  const ageS = sim && last && link === 'lost' ? Math.round((sim.t - last.t) / 1000) : 0;
  return { sim, last, link, ageS };
}

export function TelemetryGrid() {
  const { last, link, ageS } = useTelemetryView();
  const backendMissionId = useMissionStore((s) => s.backendMissionId);
  const v = (x: number | undefined, d: number, u: string) => (x === undefined ? '-' : `${x.toFixed(d)}${u}`);
  const items: [string, string][] = [
    ['Latitude', v(last?.lat, 5, '°')], ['Longitude', v(last?.lng, 5, '°')], ['GPS altitude', v(last?.alt, 1, ' m')],
    ['Heading', v(last?.heading, 0, '°')], ['Ground speed', v(last?.speed, 1, ' m/s')], ['Battery', v(last?.battery, 0, '%')],
    ['Voltage', v(last?.voltage, 1, ' V')], ['Compute temp', v(last?.tempC, 1, ' °C')],
    ['Cellular', !backendMissionId && link === 'lost' ? 'No link' : last?.lteDbm != null ? `${last.lteDbm} dBm` : '-'],
    ['Telemetry', backendMissionId ? last ? `Backend · ${fmtUtc(last.t)}` : 'No backend data'
      : link === 'lost' ? `STALE · ${ageS}s` : last ? `Live · ${fmtUtc(last.t)}` : 'No data'],
  ];
  return (
    <dl className={`tele${!backendMissionId && link === 'lost' ? ' stale' : ''}`}>
      {items.map(([k, val]) => <div key={k}><dt>{k}</dt><dd>{val}</dd></div>)}
    </dl>
  );
}
