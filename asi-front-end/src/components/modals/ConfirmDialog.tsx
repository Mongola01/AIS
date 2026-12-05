import { useEffect, useId, useRef, useState } from 'react';

interface Props {
  open: boolean; title: string; body: string; consequences: string[]; confirmLabel: string;
  tone: 'warn' | 'crit'; requireAck?: boolean; onConfirm: () => void; onCancel: () => void;
  /** What the action applies to, e.g. [['Aircraft', 'asi-drone-001'], ['Mission', '1a2b3c4d']]. Shown before the buttons. */
  target?: [string, string][];
  /** Extra context line, e.g. whether this affects a real aircraft or only the simulation. */
  note?: string;
  ackLabel?: string;
  /** While the confirmed action is in progress both buttons are disabled. */
  busy?: boolean;
}

/** Modal with focus trap + Escape. Safe default focus is "Cancel". Backdrop clicks never confirm. */
export function ConfirmDialog({ open, title, body, consequences, confirmLabel, tone, requireAck, onConfirm, onCancel, target, note, ackLabel, busy }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [ack, setAck] = useState(false);
  const id = useId();
  useEffect(() => { if (open) { setAck(false); cancelRef.current?.focus(); } }, [open]);
  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { if (!busy) onCancel(); return; }
      if (e.key !== 'Tab' || !ref.current) return;
      const f = Array.from(ref.current.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),select,textarea,a[href]'));
      if (!f.length) return;
      const first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('keydown', onKey); prev?.focus(); };
  }, [open, onCancel, busy]);
  if (!open) return null;
  return (
    <div className="modal-back">
      <div ref={ref} className={`modal ${tone}`} role="alertdialog" aria-modal="true" aria-labelledby={`${id}-t`} aria-describedby={`${id}-b`}>
        <h2 id={`${id}-t`}>{title}</h2>
        <p id={`${id}-b`}>{body}</p>
        {target?.length ? <dl className="target">{target.map(([k, v]) => <div key={k} style={{ display: 'contents' }}><dt>{k}</dt><dd className="mono">{v}</dd></div>)}</dl> : null}
        {consequences.length ? <ul>{consequences.map((c) => <li key={c}>{c}</li>)}</ul> : null}
        {note ? <p className="muted small">{note}</p> : null}
        {requireAck ? <label className="checkbox"><input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /> {ackLabel ?? 'I understand this cannot be undone.'}</label> : null}
        <div className="row">
          <button ref={cancelRef} type="button" className="btn" onClick={onCancel} disabled={busy}>Cancel</button>
          <button type="button" className={`btn ${tone === 'crit' ? 'crit' : 'warnbtn'}`} disabled={busy || (requireAck && !ack)} aria-busy={busy} onClick={onConfirm}>{busy ? 'Sending…' : confirmLabel}</button>
        </div>
      </div>
    </div>
  );
}
