import { useState, type FormEvent } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { useAuthStore } from '../../store/authStore';
import { ROLE_LABEL } from '../../services/permissions';
import type { Role } from '../../types';

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <div className="auth">
      <section className="auth-card">
        <div className="brand"><span className="brand-mark" aria-hidden>◈</span><span><strong>ASI-AIHS</strong><small>GROUND CONTROL</small></span></div>
        <p className="banner warn">SIMULATED authentication. No credentials are verified, stored or sent anywhere. Not a security control.</p>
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
  const { login, preferredRole } = useAuthStore();
  const [name, setName] = useState('');
  const [pw, setPw] = useState('');
  const [show, setShow] = useState(false);
  const [role, setRole] = useState<Role>(preferredRole);
  const [err, setErr] = useState<string | null>(null);
  const submit = (e: FormEvent) => { e.preventDefault(); setErr(login(name, pw, role)); };
  return (
    <form onSubmit={submit} noValidate>
      <h2>Authorized operations. Secure access.</h2>
      <div className="field"><label htmlFor="op">Operator name</label>
        <input id="op" autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. T. Banda" /></div>
      <div className="field"><label htmlFor="pw">Password (demo: any value)</label>
        <div className="pw"><input id="pw" type={show ? 'text' : 'password'} autoComplete="off" value={pw} onChange={(e) => setPw(e.target.value)} />
          <button type="button" className="icon-btn" aria-label={show ? 'Hide password' : 'Show password'} onClick={() => setShow(!show)}>{show ? <EyeOff size={15} /> : <Eye size={15} />}</button></div></div>
      <fieldset><legend>Demo role</legend>
        {(Object.keys(ROLE_LABEL) as Role[]).map((r) => (
          <label key={r} className="radio"><input type="radio" name="role" checked={role === r} onChange={() => setRole(r)} /> {ROLE_LABEL[r]}</label>))}
      </fieldset>
      {err ? <p role="alert" className="field-err">{err}</p> : null}
      <button className="btn primary" type="submit">Continue</button>
    </form>
  );
}

function Mfa() {
  const { verifyMfa, cancelMfa } = useAuthStore();
  const [code, setCode] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const submit = (e: FormEvent) => { e.preventDefault(); setErr(verifyMfa(code)); };
  return (
    <form onSubmit={submit} noValidate>
      <h2>Verify your identity</h2>
      <p className="muted">Enter any 6 digits. This step is simulated.</p>
      <div className="field"><label htmlFor="code">Verification code</label>
        <input id="code" inputMode="numeric" maxLength={6} autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} /></div>
      {err ? <p role="alert" className="field-err">{err}</p> : null}
      <div className="row"><button type="button" className="btn" onClick={cancelMfa}>Back</button><button className="btn primary" type="submit">Verify</button></div>
    </form>
  );
}
