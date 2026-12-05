import { useId, useState, type ReactNode } from 'react';
import { AlertOctagon, AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, CircleDashed, CircleSlash, FlaskConical, Info, Loader2, type LucideIcon } from 'lucide-react';
import type { Tone } from '../../utils/status';

/* Each tone has its own icon shape, so status is readable without colour (WCAG 1.4.1). */
const TONE_ICON: Record<Tone, LucideIcon> = {
  ok: CheckCircle2, warn: AlertTriangle, crit: AlertOctagon, info: Info, neutral: CircleSlash, demo: FlaskConical,
};

/** Status label with tone colour and a tone-specific icon. */
export function StatusBadge({ tone, label, title, icon, className = '' }: { tone: Tone; label: ReactNode; title?: string; icon?: LucideIcon | null; className?: string }) {
  const Icon = icon === undefined ? TONE_ICON[tone] : icon;
  return <span className={`badge tone-${tone} ${className}`} title={title}>{Icon ? <Icon size={13} aria-hidden /> : null}{label}</span>;
}

/** Busy indicator for an in-flight request. */
export function Pending({ label }: { label: string }) {
  return <span className="badge tone-info"><Loader2 size={13} aria-hidden className="spin" />{label}</span>;
}

/** Inline alert. Use role="alert" only for errors that need immediate attention. */
export function Alert({ tone = 'info', title, children, actions, live, className = '' }: {
  tone?: Tone; title?: ReactNode; children?: ReactNode; actions?: ReactNode; live?: 'polite' | 'assertive'; className?: string;
}) {
  const Icon = TONE_ICON[tone];
  const role = live === 'assertive' ? 'alert' : live === 'polite' ? 'status' : undefined;
  return <div className={`alert tone-${tone} ${className}`} role={role}>
    <Icon size={18} aria-hidden />
    <div className="alert-body">{title ? <strong className="alert-title">{title}</strong> : null}{children}</div>
    {actions ? <div className="alert-actions">{actions}</div> : null}
  </div>;
}

/** Explains why an area is empty and what to do next. */
export function EmptyState({ icon: Icon = CircleDashed, title, children, action, compact }: {
  icon?: LucideIcon; title: string; children?: ReactNode; action?: ReactNode; compact?: boolean;
}) {
  return <div className={`empty${compact ? ' compact' : ''}`}>
    <Icon size={compact ? 20 : 28} aria-hidden />
    <h3>{title}</h3>
    {children ? <p>{children}</p> : null}
    {action}
  </div>;
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return <div className="loading" role="status"><span className="spinner" aria-hidden />{label}</div>;
}

/** Page introduction under the top bar. The top bar already shows the page title as the single h1, so the
 *  title here is only exposed to assistive technology as the region name. */
export function PageHeader({ title, description, actions }: { title: string; description?: ReactNode; actions?: ReactNode }) {
  return <header className="page-intro" aria-label={`${title} introduction`}>
    <div>{description ? <p>{description}</p> : null}</div>
    {actions ? <div className="button-row">{actions}</div> : null}
  </header>;
}

/** Panel with an optional header. `collapsible` gives progressive disclosure with a real button. */
export function Panel({ title, description, actions, children, footer, flush, collapsible, defaultOpen = true, className = '', headingLevel = 2, id }: {
  title?: ReactNode; description?: ReactNode; actions?: ReactNode; children: ReactNode; footer?: ReactNode; flush?: boolean;
  collapsible?: boolean; defaultOpen?: boolean; className?: string; headingLevel?: 2 | 3; id?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const bodyId = useId();
  const H = headingLevel === 2 ? 'h2' : 'h3';
  return <section className={`panel ${className}`} aria-labelledby={title ? `${bodyId}-h` : undefined} id={id}>
    {title ? <div className="panel-header">
      <div>
        <H id={`${bodyId}-h`}>{collapsible
          ? <button type="button" className="disclosure" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
            {open ? <ChevronDown size={16} aria-hidden /> : <ChevronRight size={16} aria-hidden />}{title}</button>
          : title}</H>
        {description ? <p>{description}</p> : null}
      </div>
      {actions ? <div className="button-row">{actions}</div> : null}
    </div> : null}
    <div id={bodyId} className={`panel-body${flush ? ' flush' : ''}`} hidden={collapsible && !open}>{children}</div>
    {footer && (!collapsible || open) ? <div className="panel-footer">{footer}</div> : null}
  </section>;
}

export function Metric({ label, value, detail, tone }: { label: string; value: ReactNode; detail?: ReactNode; tone?: Tone }) {
  return <div className="metric">
    <span className="metric-label">{label}</span>
    <span className="metric-value" style={tone && tone !== 'neutral' ? { color: `var(--${tone})` } : undefined}>{value}</span>
    {detail ? <span className="metric-detail">{detail}</span> : null}
  </div>;
}

/** Key/value value that is explicitly unavailable rather than blank or zero. */
export function Value({ children, unit }: { children: ReactNode; unit?: string }) {
  if (children === null || children === undefined || children === '') return <span className="unavailable">Not reported</span>;
  return <>{children}{unit ? ` ${unit}` : ''}</>;
}

/** Clearly marks simulated content so it cannot be mistaken for operational data. */
export function DemoLabel({ children = 'Simulated' }: { children?: ReactNode }) {
  return <StatusBadge tone="demo" label={children} title="Generated in this browser for training and demonstration. Not operational data." />;
}

/** WAI-ARIA tabs: arrow keys move between tabs, only the active tab is in the tab order. */
export function Tabs<T extends string>({ tabs, value, onChange, label }: { tabs: { id: T; label: ReactNode }[]; value: T; onChange: (id: T) => void; label: string }) {
  const base = useId();
  const move = (index: number) => {
    const next = tabs[(index + tabs.length) % tabs.length];
    onChange(next.id);
    document.getElementById(`${base}-${next.id}`)?.focus();
  };
  return <div className="tabs" role="tablist" aria-label={label}>
    {tabs.map((tab, index) => <button key={tab.id} id={`${base}-${tab.id}`} type="button" role="tab" aria-selected={tab.id === value}
      tabIndex={tab.id === value ? 0 : -1} onClick={() => onChange(tab.id)}
      onKeyDown={(e) => {
        if (e.key === 'ArrowRight') { e.preventDefault(); move(index + 1); }
        if (e.key === 'ArrowLeft') { e.preventDefault(); move(index - 1); }
        if (e.key === 'Home') { e.preventDefault(); move(0); }
        if (e.key === 'End') { e.preventDefault(); move(tabs.length - 1); }
      }}>{tab.label}</button>)}
  </div>;
}
