import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';
import { format, formatDistanceToNowStrict, isValid, parseISO } from 'date-fns';

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

function toDate(value: string | Date | null | undefined): Date | null {
  if (!value) return null;
  const d = typeof value === 'string' ? parseISO(value) : value;
  return isValid(d) ? d : null;
}

export function fmtRelative(value: string | Date | null | undefined): string {
  const d = toDate(value);
  return d ? `${formatDistanceToNowStrict(d)} ago` : '—';
}

export function fmtDateTime(value: string | Date | null | undefined): string {
  const d = toDate(value);
  return d ? format(d, 'MMM d, yyyy HH:mm') : '—';
}

export function fmtTime(value: string | Date | null | undefined): string {
  const d = toDate(value);
  return d ? format(d, 'HH:mm') : '';
}

export function fmtDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

export function durationBetween(start?: string | null, end?: string | null): number | null {
  const s = toDate(start);
  const e = toDate(end);
  return s && e ? e.getTime() - s.getTime() : null;
}

/** Turns an ENUM_LIKE value into "Enum like". */
export function humanize(value: string | null | undefined): string {
  if (!value) return '—';
  const s = value.replace(/[_-]+/g, ' ').toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Normalizes a score to 0..100. Values in [0,1] are treated as fractions, values in (1,10] as a 10-point scale,
 * anything larger as already being a percentage.
 */
export function toPct(score: number | null | undefined): number | null {
  if (score == null || !Number.isFinite(score)) return null;
  let v = score;
  if (v <= 1) v *= 100;
  else if (v <= 10) v *= 10;
  return Math.max(0, Math.min(100, v));
}

export function shortId(id: string | null | undefined): string {
  if (!id) return '—';
  return id.length > 8 ? id.slice(-8) : id;
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function asArray<T = unknown>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

export function asString(v: unknown): string | undefined {
  return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : undefined;
}

export function asNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}
