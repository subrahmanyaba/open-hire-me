import * as React from 'react';
import { cn } from '@/lib/utils';
import { statusLabel, toneClasses, toneFor, type Tone } from '@/lib/status';

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  tone?: Tone;
}

export function Badge({ className, tone = 'neutral', ...props }: BadgeProps) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium',
        toneClasses[tone],
        className,
      )}
      {...props}
    />
  );
}

/** Badge whose color and label derive from a state / enum value. */
export function StatusBadge({ value, className, pulse }: { value: string | null | undefined; className?: string; pulse?: boolean }) {
  const tone = toneFor(value);
  const live = pulse ?? (value === 'RUNNING' || value === 'INTERVIEW_IN_PROGRESS' || value === 'IN_PROGRESS');
  return (
    <Badge tone={tone} className={className}>
      {live && (
        <span className="relative flex h-1.5 w-1.5" aria-hidden>
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-current opacity-60" />
          <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-current" />
        </span>
      )}
      {statusLabel(value)}
    </Badge>
  );
}
