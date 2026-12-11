// The graphics kit (B4 slice 0): the canvas's shared pictures and blocks, in
// plain SVG and CSS, so every screen draws them the same way. Colours, sizes
// and corners follow the canvas "Taper Desk: complete mockup".

import { useId, useState, type ReactNode } from "react";
import { ApiError, cardsApi } from "./api";
import { Icon } from "./icons";
import { avatarColour, barHeights, initials, ringDash, share, sparkline } from "./kit-math";

export type Tone = "green" | "amber" | "red" | "indigo" | "gray";

/** A rounded label. With a dot it is a status ("On track"); without, a tag ("Product", "Internal"). */
export function Pill({ tone = "gray", dot = true, children }: { tone?: Tone; dot?: boolean; children: ReactNode }) {
  return <span className={`pill pill-${tone}`}>{dot && <span className="pill-dot" aria-hidden="true" />}{children}</span>;
}

/** Round initials in the person's own colour. `soft` is the pale version the canvas uses for the person signed in. */
export function Avatar({ name, seed, size = 24, max = 2, soft = false }: { name: string; seed?: string; size?: number; max?: number; soft?: boolean }) {
  const style = soft
    ? { width: size, height: size, fontSize: Math.round(size * 0.43) }
    : { width: size, height: size, fontSize: Math.round(size * 0.46), background: avatarColour(seed ?? name) };
  return <span className={soft ? "avatar soft" : "avatar"} style={style} title={name} aria-hidden="true">{initials(name, max)}</span>;
}

/** A small line chart with a light fill and a dot on the latest value. */
export function Sparkline({ values, label, colour = "#4F46E5", width = 96, height = 30 }: { values: readonly number[]; label: string; colour?: string; width?: number; height?: number }) {
  const g = sparkline(values, width, height);
  return (
    <svg className="sparkline" width={width} height={height} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label={label}>
      <polygon points={g.area} fill={colour} opacity=".10" />
      <polyline points={g.line} fill="none" stroke={colour} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={g.end.x} cy={g.end.y} r="3" fill={colour} />
    </svg>
  );
}

/** A number card: a label, a big figure, an optional sparkline and an optional note in a pill. */
export function StatCard({ label, value, spark, note, noteTone = "gray", plainNote = false, onClick }: {
  label: string; value: ReactNode; spark?: { values: readonly number[]; label: string; colour?: string }; note?: ReactNode; noteTone?: Tone;
  /** The note as a plain line rather than a pill (Overview's "First replies on time: 94%"). */
  plainNote?: boolean;
  /** Makes the whole card a button that opens the screen behind the number. */
  onClick?: () => void;
}) {
  const body = (
    <>
      <span className="stat-label">{label}</span>
      <span className="stat-row">
        <span className="stat-value">{value}</span>
        {spark && <Sparkline values={spark.values} label={spark.label} {...(spark.colour ? { colour: spark.colour } : {})} />}
      </span>
      {note !== undefined && note !== null && (plainNote ? <span className="stat-note">{note}</span> : <span><Pill tone={noteTone}>{note}</Pill></span>)}
    </>
  );
  return onClick
    ? <button type="button" className="stat-card stat-link" onClick={onClick}>{body}</button>
    : <div className="stat-card">{body}</div>;
}

/** A thin bar showing a share of a whole. */
export function ProgressBar({ value, whole = 1, tone = "indigo", label }: { value: number; whole?: number; tone?: Tone; label: string }) {
  const pct = Math.round(share(value, whole) * 1000) / 10;
  return (
    <div className="bar-track" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
      <div className={`bar-fill fill-${tone}`} style={{ width: `${pct}%` }} />
    </div>
  );
}

/** A ring with the share in the middle (a percent done, never a percent sure). */
export function Ring({ value, whole = 1, label, tone = "green", size = 76, text, textSize }: { value: number; whole?: number; label: string; tone?: Tone; size?: number; text?: string; textSize?: number }) {
  const stroke = Math.round(size * 0.092);
  const r = size / 2 - stroke / 2;
  const { drawn, circumference } = ringDash(share(value, whole), r);
  const c = size / 2;
  return (
    <svg className="ring" width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label}>
      <circle cx={c} cy={c} r={r} fill="none" stroke="#E2E8F0" strokeWidth={stroke} />
      <circle className={`ring-${tone}`} cx={c} cy={c} r={r} fill="none" strokeWidth={stroke} strokeLinecap="round"
        strokeDasharray={`${drawn} ${circumference}`} transform={`rotate(-90 ${c} ${c})`} />
      <text x="50%" y="50%" dy=".35em" textAnchor="middle" fontSize={textSize ?? Math.round(size * 0.28)} fontWeight="700" fill="#0F172A">{text ?? `${Math.round(share(value, whole) * 100)}%`}</text>
    </svg>
  );
}

/** A plain bar chart: one bar per label, the tallest filling the plot. */
export function BarChart({ bars, label, height = 170, colour = "#C7D2FE", values = false }: { bars: readonly { label: string; value: number; colour?: string }[]; label: string; height?: number; colour?: string; values?: boolean }) {
  const width = 300, base = height - 22, plot = base - (values ? 26 : 10);
  const hs = barHeights(bars.map((b) => b.value), plot);
  const slot = width / Math.max(1, bars.length);
  const bw = Math.min(42, slot * 0.56);
  return (
    <svg className="bar-chart" viewBox={`0 0 ${width} ${height}`} width="100%" role="img" aria-label={label}>
      <line x1="0" x2={width} y1={base} y2={base} stroke="#E5E7EB" />
      {bars.map((b, i) => {
        const x = slot * i + (slot - bw) / 2;
        return (
          <g key={`${b.label}-${i}`}>
            <rect x={x} y={base - hs[i]!} width={bw} height={hs[i]!} rx="3" fill={b.colour ?? colour} />
            {values && <text x={x + bw / 2} y={base - hs[i]! - 6} fontSize="12" fill="#0F172A" textAnchor="middle">{b.value}</text>}
            <text x={x + bw / 2} y={height - 6} fontSize="11" fill="#5B6576" textAnchor="middle">{b.label}</text>
          </g>
        );
      })}
    </svg>
  );
}

/** Steps along a line ("Received, We are on it, Fix in progress, Done"), the current one and those before it filled. */
export function Stepper({ steps, current, label }: { steps: readonly string[]; current: number; label: string }) {
  return (
    <ol className="stepper" aria-label={label}>
      {steps.map((s, i) => (
        <li key={s} className={i <= current ? "step done" : "step"} aria-current={i === current ? "step" : undefined}>
          <span className="step-dot" aria-hidden="true" />{s}
        </li>
      ))}
    </ol>
  );
}

/** A white card with a heading, an optional line under it and optional actions on the right. */
export function Card({ title, subtitle, actions, children, className }: { title?: ReactNode; subtitle?: ReactNode; actions?: ReactNode; children?: ReactNode; className?: string }) {
  // A titled card is a region named by its heading, so a screen reader can jump to it (B4 slice 6).
  const headId = useId();
  return (
    <section className={className ? `kit-card ${className}` : "kit-card"} aria-labelledby={title ? headId : undefined}>
      {(title || actions) && (
        <div className="kit-card-head">
          <div>{title && <h3 id={headId}>{title}</h3>}{subtitle && <p className="kit-sub">{subtitle}</p>}</div>
          {actions && <div className="kit-actions">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

/** The page's own heading, its line under it, and its buttons on the right. */
export function PageHead({ title, subtitle, actions, crumb }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; crumb?: ReactNode }) {
  return (
    <div className="page-head">
      <div className="page-head-text">
        {crumb && <div className="crumb">{crumb}</div>}
        <h1>{title}</h1>
        {subtitle && <p className="page-sub">{subtitle}</p>}
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </div>
  );
}

export interface SuggestionProps {
  /** The card's key and fingerprint from the server, for Dismiss. */
  card: { key: string; fingerprint: string };
  title: ReactNode;
  body: ReactNode;
  /** The data it comes from, so a person can check it (B3 rule 2). */
  because: ReactNode;
  /** One or two buttons. A card never changes anything by itself (B3). */
  actions?: ReactNode;
  /** Called once the dismissal is saved, so the page can drop the card. */
  onDismissed?: () => void;
}

/**
 * A suggestion card (B3): a title, a sentence or two, the "Because" line and
 * its buttons. Dismiss hides it for this person until the data behind it
 * changes; the card disappears at once and comes back with a note if saving
 * the dismissal fails.
 */
export function SuggestionCard({ card, title, body, because, actions, onDismissed }: SuggestionProps) {
  const [gone, setGone] = useState(false);
  const [error, setError] = useState("");
  if (gone) return null;
  async function dismiss() {
    setGone(true);
    setError("");
    try {
      await cardsApi.dismiss(card.key, card.fingerprint);
      onDismissed?.();
    } catch (e) {
      setGone(false);
      setError(e instanceof ApiError ? e.message : "Can't reach the server. Try again.");
    }
  }
  return (
    <section className="suggestion" aria-label="Suggestion">
      <div className="suggestion-top">
        <span className="suggestion-icon" aria-hidden="true"><Icon name="sparkle" size={15} color="#fff" /></span>
        <div className="suggestion-text">
          <b className="suggestion-title">{title}</b>
          <div className="suggestion-body">{body}</div>
        </div>
      </div>
      <p className="suggestion-because"><b>Because</b> {because}</p>
      {error && <p role="alert" className="error">{error}</p>}
      <div className="suggestion-actions">
        {actions}
        <button type="button" className="ghost" onClick={() => void dismiss()}>Dismiss</button>
      </div>
    </section>
  );
}
