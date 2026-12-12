import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (e.name === 'node_modules' ? [] : files(join(dir, e.name))) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [],
  );
}

describe('decoupling', () => {
  it('never imports apps/api, apps/web or @platform/* internals - only the REST API', () => {
    const offenders = [...files(join(root, 'src')), ...files(join(root, 'test')), ...files(join(root, 'scripts'))].filter((f) =>
      /from\s+['"](@platform\/(api|web|shared)|(\.\.\/)+(api|web)\/|.*apps\/(api|web))/.test(readFileSync(f, 'utf8')),
    );
    expect(offenders).toEqual([]);
  });
});
