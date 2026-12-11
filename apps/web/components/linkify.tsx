import * as React from 'react';
import Link from 'next/link';

// Absolute URLs, or bare in-app paths for the candidate flows.
const LINK_RE = /(https?:\/\/[^\s<>"')\]]+)|((?<![\w/])\/(?:schedule|interview)\/[A-Za-z0-9_\-.~%]+)/g;

const INTERNAL = /^\/(schedule|interview)\//;

function internalPath(href: string): string | null {
  if (href.startsWith('/')) return INTERNAL.test(href) ? href : null;
  try {
    const u = new URL(href);
    return INTERNAL.test(u.pathname) ? u.pathname + u.search : null;
  } catch {
    return null;
  }
}

/** Renders plain text with clickable links. /schedule and /interview links route inside this app. */
export function Linkify({ text }: { text: string }) {
  const out: React.ReactNode[] = [];
  let last = 0;
  let i = 0;
  for (const m of text.matchAll(LINK_RE)) {
    const idx = m.index ?? 0;
    let href = m[0];
    // Trim trailing punctuation that is almost never part of the link.
    const trail = /[.,;:!?]+$/.exec(href)?.[0] ?? '';
    if (trail) href = href.slice(0, -trail.length);
    if (idx > last) out.push(text.slice(last, idx));
    const internal = internalPath(href);
    const cls = 'break-all font-medium text-primary underline underline-offset-2 hover:text-primary/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm';
    out.push(
      internal ? (
        <Link key={i++} href={internal} className={cls}>
          {href}
        </Link>
      ) : (
        <a key={i++} href={href} target="_blank" rel="noreferrer noopener" className={cls}>
          {href}
        </a>
      ),
    );
    if (trail) out.push(trail);
    last = idx + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return <>{out}</>;
}

/** Extracts the first in-app /schedule or /interview path from text. */
export function findAppLink(text: string, kind: 'schedule' | 'interview'): string | null {
  for (const m of text.matchAll(LINK_RE)) {
    const p = internalPath(m[0].replace(/[.,;:!?]+$/, ''));
    if (p && p.startsWith(`/${kind}/`)) return p;
  }
  return null;
}
