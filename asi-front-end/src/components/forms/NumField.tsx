import { useEffect, useId, useState } from 'react';

interface Props { label: string; value: number; unit?: string; step?: number; disabled?: boolean; onCommit: (v: number) => string | null }
/** Text-entry number field: commits on blur/Enter; rejects NaN/Infinity and shows the store's range error. */
export function NumField({ label, value, unit, step = 1, disabled, onCommit }: Props) {
  const id = useId();
  const [text, setText] = useState(String(value));
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { setText(String(value)); setErr(null); }, [value]);
  const commit = () => {
    const v = Number(text.trim());
    if (text.trim() === '' || !Number.isFinite(v)) { setErr(`${label} must be a finite number.`); return; }
    if (v === value) { setErr(null); return; }
    setErr(onCommit(v));
  };
  return (
    <div className="field">
      <label htmlFor={id}>{label}{unit ? <span className="muted"> ({unit})</span> : null}</label>
      <input id={id} inputMode="decimal" step={step} value={text} disabled={disabled} aria-invalid={err !== null}
        aria-describedby={err ? `${id}-e` : undefined} onChange={(e) => setText(e.target.value)} onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter') commit(); }} />
      {err ? <span id={`${id}-e`} role="alert" className="field-err">{err}</span> : null}
    </div>
  );
}
