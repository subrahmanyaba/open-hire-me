import path from 'node:path';
import type { NextConfig } from 'next';
import { staticSecurityHeaders } from './lib/security-headers';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Standalone output keeps the Docker image small; trace from the monorepo root (server at apps/web/server.js).
  output: 'standalone',
  outputFileTracingRoot: path.resolve(process.cwd(), '../..'),
  // Allows importing TS source from workspace packages if ever needed.
  transpilePackages: ['@platform/shared'],
  // Content-Security-Policy is per request (nonce) and set in middleware.ts; the rest is static.
  async headers() {
    return [{ source: '/:path*', headers: staticSecurityHeaders() }];
  },
};

export default nextConfig;
