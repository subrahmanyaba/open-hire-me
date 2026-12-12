import { defineConfig } from 'tsup';

/** Production bundle for the MCP server image. npm dependencies stay external (installed with `npm ci --omit=dev`). */
export default defineConfig({
  entry: { main: 'src/main.ts' },
  outDir: 'dist',
  format: ['esm'],
  platform: 'node',
  target: 'node20',
  bundle: true,
  // Workspace packages ship TypeScript source: compile them in (tsup would otherwise externalize package.json deps).
  noExternal: ['@platform/shared'],
  sourcemap: true,
  clean: true,
  dts: false,
  minify: false,
  esbuildPlugins: [
    {
      name: 'externalize-node-modules',
      setup(build) {
        build.onResolve({ filter: /^[^./]/ }, (args) =>
          args.path === '@platform/shared' || args.path.startsWith('@platform/shared/')
            ? undefined
            : { path: args.path, external: true },
        );
      },
    },
  ],
});
