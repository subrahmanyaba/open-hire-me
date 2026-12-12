/**
 * Security headers for the web app. Pure functions (no Next imports) so next.config.ts and middleware.ts share them.
 *
 * CSP: a per-request nonce (set by middleware.ts) + 'strict-dynamic' lets Next's own bootstrap scripts and the
 * theme script run while every other inline/injected script is blocked. Styles allow 'unsafe-inline' because
 * React/Radix set inline style attributes (positioning, animations); no script can be injected that way.
 * connect-src is limited to this origin and the API origin from NEXT_PUBLIC_API_URL.
 */

const DEFAULT_API = 'http://localhost:4000/api';

/** Origin of NEXT_PUBLIC_API_URL (inlined at build time), or null if it is relative / unparsable. */
export function apiOrigin(raw: string | undefined = process.env.NEXT_PUBLIC_API_URL): string | null {
  try {
    return new URL(raw || DEFAULT_API).origin;
  } catch {
    return null;
  }
}

export function buildCsp(nonce: string, opts: { dev?: boolean; apiUrl?: string } = {}): string {
  const dev = opts.dev ?? process.env.NODE_ENV !== 'production';
  const api = apiOrigin(opts.apiUrl ?? process.env.NEXT_PUBLIC_API_URL);
  const connect = ["'self'", api].filter(Boolean) as string[];
  // Dev only: React Refresh needs eval, HMR uses a websocket.
  if (dev) connect.push('ws:', 'wss:');
  const directives: Record<string, string[]> = {
    'default-src': ["'self'"],
    'script-src': ["'self'", `'nonce-${nonce}'`, "'strict-dynamic'", ...(dev ? ["'unsafe-eval'"] : [])],
    'style-src': ["'self'", "'unsafe-inline'"],
    'img-src': ["'self'", 'data:', 'blob:'],
    'font-src': ["'self'", 'data:'],
    'connect-src': connect,
    'object-src': ["'none'"],
    'base-uri': ["'self'"],
    'form-action': ["'self'"],
    'frame-ancestors': ["'none'"],
    'frame-src': ["'none'"],
    'worker-src': ["'self'", 'blob:'],
    'manifest-src': ["'self'"],
  };
  return Object.entries(directives)
    .map(([k, v]) => `${k} ${v.join(' ')}`)
    .join('; ');
}

/** Static headers sent on every response (CSP is added per request by the middleware). */
export function staticSecurityHeaders(production = process.env.NODE_ENV === 'production'): { key: string; value: string }[] {
  const headers = [
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
    { key: 'X-Frame-Options', value: 'DENY' },
    { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
    {
      key: 'Permissions-Policy',
      value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), magnetometer=(), gyroscope=(), accelerometer=(), browsing-topics=()',
    },
  ];
  // HSTS only in production (browsers ignore it over plain http, but never pin a dev origin to https).
  if (production) headers.push({ key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' });
  return headers;
}
