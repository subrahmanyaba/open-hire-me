import * as React from 'react';

const REDACTED = /\[REDACTED_[A-Z_]+\]/g;

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Renders text with (a) evidence quotes highlighted as <mark> and (b) [REDACTED_*] tokens styled as chips.
 */
export function HighlightedText({ text, quotes = [] }: { text: string; quotes?: string[] }) {
  const usable = quotes.map((q) => q.trim()).filter((q) => q.length >= 4);
  const parts: React.ReactNode[] = [];
  const pattern = new RegExp(
    [REDACTED.source, ...usable.sort((a, b) => b.length - a.length).map(escapeRe)].join('|'),
    'gi',
  );
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = pattern.exec(text)) !== null) {
    if (m[0].length === 0) {
      pattern.lastIndex++;
      continue;
    }
    if (m.index > last) parts.push(text.slice(last, m.index));
    const tok = m[0];
    if (/^\[REDACTED_/.test(tok)) {
      parts.push(
        <span key={i++} className="mx-0.5 rounded bg-slate-500/15 px-1 font-mono text-[11px] text-slate-600 dark:text-slate-300" title="Removed by PIIRedactor before scoring">
          {tok}
        </span>,
      );
    } else {
      parts.push(
        <mark key={i++} className="rounded bg-amber-300/50 px-0.5 text-foreground dark:bg-amber-400/30">
          {tok}
        </mark>,
      );
    }
    last = m.index + tok.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}
