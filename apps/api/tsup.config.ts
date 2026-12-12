import { defineConfig } from 'tsup';

/**
 * Production bundle for the API image: one ESM file per entrypoint.
 * - The @platform/shared workspace (TypeScript source) is compiled into the bundle.
 * - Every other bare import (fastify, @prisma/client, bullmq, the LLM SDKs, node:*) stays external and is loaded
 *   from node_modules at runtime, so the runtime image installs production dependencies with `npm ci --omit=dev`.
 */
export default defineConfig({
  entry: {
    main: 'src/main.ts',
    worker: 'src/worker.ts',
    seed: 'prisma/seed.ts',
  },
  outDir: 'dist',
  format: ['esm'],
  platform: 'node',
  target: 'node20',
  bundle: true,
  // Workspace packages ship TypeScript source: compile them in (tsup would otherwise externalize package.json deps).
  noExternal: ['@platform/shared'],
  splitting: true,
  sourcemap: true,
  clean: true,
  dts: false,
  minify: false,
  shims: false,
  esbuildPlugins: [
    {
      name: 'externalize-node-modules',
      setup(build) {
        // Bare specifiers (not relative / absolute paths) are external unless they belong to the workspace.
        build.onResolve({ filter: /^[^./]/ }, (args) => {
          if (args.path === '@platform/shared' || args.path.startsWith('@platform/shared/')) return undefined;
          return { path: args.path, external: true };
        });
      },
    },
  ],
});
