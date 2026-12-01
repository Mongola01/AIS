import { useState, type FormEvent } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { useAuthStore } from '../../store/authStore';

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <div className="auth">
      <section className="auth-card">
        <div className="brand"><span className="brand-mark" aria-hidden>◈</span><span><strong>ASI-AIHS</strong><small>GROUND CONTROL</small></span></div>
        <p className="banner info">Sign in with an operator account provisioned by the system administrator.</p>
        {children}
        <p className="muted small">University of Malawi · Collaborative Research Team · Research deployment</p>
      </section>
    </div>
  );
}

export function AuthFlow() {
  const stage = useAuthStore((s) => s.stage);
  return <Frame>{stage === 'mfa' ? <Mfa /> : <Login />}</Frame>;
}

function Login() {
  const login = useAuthStore((s) => s.login);
  const [name, setName] = useState('');
  const [pw, setPw] = useState('');
  const [show, setShow] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = (e: FormEvent) => { e.preventDefault(); setErr(login(name, pw)); };
  return (
    <form onSubmit={submit} noValidate>
      <h2>Authorized operations. Secure access.</h2>
      <div className="field"><label htmlFor="op">Operator name</label>
        <input id="op" autoComplete="username" value={name} onChange={(e) => setName(e.target.value)} placeholder="Operator username" /></div>
      <div className="field"><label htmlFor="pw">Password</label>
        <div className="pw"><input id="pw" type={show ? 'text' : 'password'} autoComplete="current-password" maxLength={72} value={pw} onChange={(e) => setPw(e.target.value)} />
          <button type="button" className="icon-btn" aria-label={show ? 'Hide password' : 'Show password'} onClick={() => setShow(!show)}>{show ? <EyeOff size={15} /> : <Eye size={15} />}</button></div></div>
      {err ? <p role="alert" className="field-err">{err}</p> : null}
      <button className="btn primary" type="submit">Continue</button>
    </form>
  );
}

function Mfa() {
  const { verifyMfa, cancelMfa } = useAuthStore();
  const [code, setCode] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setLoading(true);
    void verifyMfa(code).then(setErr).finally(() => setLoading(false));
  };
  return (
    <form onSubmit={submit} noValidate>
      <h2>Verify your identity</h2>
      <p className="muted">Enter the 6-digit code from your authenticator app.</p>
      <div className="field"><label htmlFor="code">Verification code</label>
        <input id="code" inputMode="numeric" maxLength={6} autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} /></div>
      {err ? <p role="alert" className="field-err">{err}</p> : null}
      <div className="row"><button type="button" className="btn" onClick={cancelMfa} disabled={loading}>Back</button><button className="btn primary" type="submit" disabled={loading}>{loading ? 'Verifying…' : 'Verify'}</button></div>
    </form>
  );
}
