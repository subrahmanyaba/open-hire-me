'use client';

import * as React from 'react';
import { scoreTone, toneFill, type Tone } from '@/lib/status';
import { cn, humanize, pct100 } from '@/lib/utils';

/** Labeled horizontal bar for a 0..100 value. */
export function ScoreBar({
  label,
  value,
  hint,
  tone,
  suffix = '',
  max = 100,
  className,
}: {
  label: React.ReactNode;
  value: number | null | undefined;
  hint?: React.ReactNode;
  tone?: Tone;
  suffix?: string;
  max?: number;
  className?: string;
}) {
  const pct = value == null ? 0 : Math.max(0, Math.min(100, (value / max) * 100));
  const t = tone ?? scoreTone(value == null ? null : pct);
  return (
    <div className={cn('space-y-1', className)}>
      <div className="flex items-baseline justify-between gap-2 text-sm">
        <span className="truncate font-medium">{label}</span>
        <span className="tabular shrink-0 text-muted-foreground">{value == null ? '—' : `${Math.round(value * 10) / 10}${suffix}`}</span>
      </div>
      <div
        className="h-2 w-full overflow-hidden rounded-full bg-muted"
        role="meter"
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={value ?? undefined}
        aria-label={typeof label === 'string' ? label : undefined}
      >
        <div className={cn('h-full rounded-full transition-all duration-500', toneFill[t])} style={{ width: `${pct}%` }} />
      </div>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

/** Semi-circular gauge for a 0..100 score (match overallScore, caliber score). */
export function ScoreGauge({ value, label = 'Score', size = 180 }: { value: number | null | undefined; label?: string; size?: number }) {
  const pct = pct100(value);
  const r = 70;
  const circumference = Math.PI * r;
  const filled = pct == null ? 0 : (pct / 100) * circumference;
  const tone = scoreTone(pct);
  const stroke: Record<Tone, string> = {
    green: '#10b981',
    amber: '#f59e0b',
    red: '#ef4444',
    neutral: '#94a3b8',
    slate: '#94a3b8',
    sky: '#0ea5e9',
    blue: '#3b82f6',
    indigo: '#6366f1',
    violet: '#8b5cf6',
    fuchsia: '#d946ef',
    teal: '#14b8a6',
    cyan: '#06b6d4',
  };
  return (
    <figure className="flex flex-col items-center" aria-label={`${label}: ${pct == null ? 'not available' : Math.round(pct)} out of 100`}>
      <svg width={size} height={size * 0.6} viewBox="0 0 180 105" role="img" aria-hidden>
        <path d="M 20 95 A 70 70 0 0 1 160 95" fill="none" stroke="currentColor" className="text-muted" strokeWidth="14" strokeLinecap="round" />
        <path
          d="M 20 95 A 70 70 0 0 1 160 95"
          fill="none"
          stroke={stroke[tone]}
          strokeWidth="14"
          strokeLinecap="round"
          strokeDasharray={`${filled} ${circumference}`}
          style={{ transition: 'stroke-dasharray 600ms ease' }}
        />
        <text x="90" y="88" textAnchor="middle" className="fill-foreground" fontSize="34" fontWeight="700">
          {pct == null ? '—' : Math.round(pct)}
        </text>
      </svg>
      <figcaption className="-mt-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</figcaption>
    </figure>
  );
}

/** Horizontal stacked bar + legend showing rubric weights. */
export function WeightsChart({ items }: { items: { key: string; label?: string; weight: number; description?: string }[] }) {
  const total = items.reduce((s, i) => s + (Number.isFinite(i.weight) ? i.weight : 0), 0) || 1;
  const palette: Tone[] = ['indigo', 'teal', 'amber', 'fuchsia', 'sky', 'green', 'violet', 'red', 'cyan', 'blue'];
  return (
    <div className="space-y-3">
      <div className="flex h-3 w-full overflow-hidden rounded-full bg-muted" aria-hidden>
        {items.map((i, idx) => (
          <div key={i.key} className={cn(toneFill[palette[idx % palette.length]])} style={{ width: `${(i.weight / total) * 100}%` }} />
        ))}
      </div>
      <ul className="space-y-2.5">
        {items.map((i, idx) => {
          const pct = (i.weight / total) * 100;
          return (
            <li key={i.key} className="space-y-1">
              <div className="flex items-center justify-between gap-2 text-sm">
                <span className="flex items-center gap-2 font-medium">
                  <span className={cn('h-2.5 w-2.5 rounded-sm', toneFill[palette[idx % palette.length]])} aria-hidden />
                  {i.label ?? humanize(i.key)}
                </span>
                <span className="tabular text-muted-foreground">{pct.toFixed(0)}%</span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div className={cn('h-full rounded-full', toneFill[palette[idx % palette.length]])} style={{ width: `${pct}%` }} />
              </div>
              {i.description && <p className="text-xs text-muted-foreground">{i.description}</p>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function StatCard({ label, value, icon: Icon, hint }: { label: string; value: React.ReactNode; icon?: React.ComponentType<{ className?: string }>; hint?: React.ReactNode }) {
  return (
    <div className="rounded-lg border bg-card p-4 shadow-sm">
      <div className="flex items-center justify-between">
        <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
        {Icon && <Icon className="h-4 w-4 text-muted-foreground" />}
      </div>
      <p className="tabular mt-2 text-2xl font-semibold">{value}</p>
      {hint && <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}
