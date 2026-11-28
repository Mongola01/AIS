export const fmtUtc = (t: number): string => new Date(t).toISOString().slice(11, 19) + 'Z';
export const fmtDur = (s: number): string => `${Math.floor(s / 60)}m ${String(Math.round(s % 60)).padStart(2, '0')}s`;
