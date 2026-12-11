import path from 'node:path';
import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // Standalone output keeps the Docker image small; trace from the monorepo root (server at apps/web/server.js).
  output: 'standalone',
  outputFileTracingRoot: path.resolve(process.cwd(), '../..'),
  // Allows importing TS source from workspace packages if ever needed.
  transpilePackages: ['@platform/shared'],
};

export default nextConfig;
