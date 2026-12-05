import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { useAuthStore, type SessionEndReason } from '../../store/authStore';
import { Alert } from '../../components/ui';

const END_MESSAGE: Record<SessionEndReason, { tone: 'info' | 'warn'; title: string; body: string }> = {
  'signed-out': { tone: 'info', title: 'You have signed out.', body: 'Your session was ended on this device. Sign in again to continue.' },
  expired: { tone: 'warn', title: 'Your session expired.', body: 'For security, sessions end automatically. Sign in again to resume. Planning drafts saved on this device are kept.' },
  rejected: { tone: 'warn', title: 'The server ended your session.', body: 'Your sign-in is no longer accepted, for example because it expired or was revoked. Sign in again to continue.' },
};

function Frame({ children }: { children: ReactNode }) {
  useEffect(() => { document.title = 'Sign in · ASI-GCS'; }, []);
  return (
    <main className="auth">
      <section className="auth-card" aria-labelledby="auth-title">
        <div className="auth-head">
          <span className="brand-mark" aria-hidden>ASI</span>
          <span className="brand-text"><strong style={{ color: '#fff' }}>ASI-GCS</strong><small>Ground Control Station</small></span>
        </div>
        <div className="auth-body">{children}</div>
        <p className="auth-foot">Authorized operators only. Access and commands are recorded by the backend. Research deployment, University of Malawi.</p>
      </section>
    </main>
  );
}

export function AuthFlow() {
  const stage = useAuthStore((s) => s.stage);
  return <Frame>{stage === 'mfa' ? <Mfa /> : <Login />}</Frame>;
}

function Login() {
  const login = useAuthStore((s) => s.login);
  const endReason = useAuthStore((s) => s.endReason);
  const [name, setName] = useState('');
  const [pw, setPw] = useState('');
  const [show, setShow] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = (e: FormEvent) => { e.preventDefault(); setErr(login(name, pw)); };
  const message = endReason ? END_MESSAGE[endReason] : null;
  return (
    <form onSubmit={submit} noValidate aria-describedby={err ? 'login-err' : undefined}>
      <h2 id="auth-title">Sign in</h2>
      <p className="muted">Step 1 of 2: enter your operator credentials.</p>
      {message ? <Alert tone={message.tone} title={message.title} live="polite" className="auth-message">{message.body}</Alert> : null}
      <div className="field"><label htmlFor="op">Username</label>
        <input id="op" autoComplete="username" value={name} onChange={(e) => setName(e.target.value)} aria-invalid={!!err && !name.trim()} /></div>
      <div className="field"><label htmlFor="pw">Password</label>
        <div className="pw"><input id="pw" type={show ? 'text' : 'password'} autoComplete="current-password" maxLength={72} value={pw} onChange={(e) => setPw(e.target.value)} aria-invalid={!!err && !pw} />
          <button type="button" className="btn" aria-label={show ? 'Hide password' : 'Show password'} aria-pressed={show} onClick={() => setShow(!show)}>{show ? <EyeOff size={16} aria-hidden /> : <Eye size={16} aria-hidden />}</button></div></div>
      {err ? <p id="login-err" role="alert" className="field-err">{err}</p> : null}
      <button className="btn primary" type="submit">Continue</button>
    </form>
  );
}

function Mfa() {
  const { verifyMfa, cancelMfa } = useAuthStore();
  const [code, setCode] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { ref.current?.focus(); }, []);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setLoading(true);
    void verifyMfa(code).then(setErr).finally(() => setLoading(false));
  };
  return (
    <form onSubmit={submit} noValidate>
      <h2 id="auth-title">Verify your identity</h2>
      <p className="muted">Step 2 of 2: enter the 6-digit code from your authenticator app. Codes change every 30 seconds.</p>
      <div className="field"><label htmlFor="code">Verification code</label>
        <input id="code" ref={ref} inputMode="numeric" maxLength={6} autoComplete="one-time-code" value={code} aria-invalid={!!err}
          aria-describedby={err ? 'mfa-err' : 'mfa-hint'} className="mono" onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} />
        <span id="mfa-hint" className="field-hint">Digits only.</span></div>
      {err ? <p id="mfa-err" role="alert" className="field-err">{err}</p> : null}
      <div className="row between">
        <button type="button" className="btn" onClick={cancelMfa} disabled={loading}>Back</button>
        <button className="btn primary" type="submit" disabled={loading} aria-busy={loading}>{loading ? 'Verifying…' : 'Verify and sign in'}</button>
      </div>
    </form>
  );
}
