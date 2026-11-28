import { useEffect, useRef, useState } from 'react';

interface Props {
  open: boolean; title: string; body: string; consequences: string[]; confirmLabel: string;
  tone: 'warn' | 'crit'; requireAck?: boolean; onConfirm: () => void; onCancel: () => void;
}
/** Modal with focus trap + Escape. Safe default focus is "Cancel". Backdrop clicks never confirm. */
export function ConfirmDialog({ open, title, body, consequences, confirmLabel, tone, requireAck, onConfirm, onCancel }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [ack, setAck] = useState(false);
  useEffect(() => { if (open) { setAck(false); cancelRef.current?.focus(); } }, [open]);
  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { onCancel(); return; }
      if (e.key !== 'Tab' || !ref.current) return;
      const f = Array.from(ref.current.querySelectorAll<HTMLElement>('button:not(:disabled),input'));
      if (!f.length) return;
      const first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('keydown', onKey); prev?.focus(); };
  }, [open, onCancel]);
  if (!open) return null;
  return (
    <div className="modal-back">
      <div ref={ref} className={`modal ${tone}`} role="alertdialog" aria-modal="true" aria-labelledby="dlg-t" aria-describedby="dlg-b">
        <h2 id="dlg-t">{title}</h2>
        <p id="dlg-b">{body}</p>
        <ul>{consequences.map((c) => <li key={c}>{c}</li>)}</ul>
        <p className="muted small">DEMO: this changes the simulated mission state only. No command is sent to any aircraft.</p>
        {requireAck ? <label className="radio"><input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /> I understand this cannot be undone.</label> : null}
        <div className="row">
          <button ref={cancelRef} className="btn" onClick={onCancel}>Cancel</button>
          <button className={`btn ${tone === 'crit' ? 'crit' : 'warnbtn'}`} disabled={requireAck && !ack} onClick={onConfirm}>{confirmLabel}</button>
        </div>
      </div>
    </div>
  );
}
