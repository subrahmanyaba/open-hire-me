/**
 * Required suite #1: architectural boundaries (docs/CONTRACTS.md "Import rules").
 *  - packages/shared never imports from apps/*
 *  - features/X never imports features/Y
 *  - features/X imports from core/ only core/contracts (feature *.test.ts files may also use core test wiring)
 *  - only core/server.ts, core/workers.ts, core/container.ts (and test/**) import feature index files
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const API_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = resolve(API_ROOT, '..', '..');
const API_SRC = join(API_ROOT, 'src');
const SHARED_SRC = join(REPO_ROOT, 'packages', 'shared', 'src');

const FEATURES = ['onboarding', 'sourcing', 'matching', 'outreach', 'interview', 'client-feedback'];
const FEATURE_IMPORTERS = ['core/server.ts', 'core/workers.ts', 'core/container.ts'];

export interface SourceFile {
  /** Absolute path */
  path: string;
  content: string;
}

export interface Violation {
  file: string;
  specifier: string;
  rule: string;
}

const IMPORT_RE =
  /(?:^|[\s;])(?:import|export)\s+(?:type\s+)?(?:[\w*{}\s,$]+?\s+from\s+)?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

export function extractImports(content: string): string[] {
  const stripped = content.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const out: string[] = [];
  for (const m of stripped.matchAll(IMPORT_RE)) out.push((m[1] ?? m[2] ?? m[3])!);
  return out;
}

const toPosix = (p: string) => p.split(sep).join('/');
const stripExt = (p: string) => p.replace(/\.(ts|tsx|js|mjs|cjs)$/, '').replace(/\/index$/, '');

/** Returns 'features/<name>' area, 'core', 'other' or null (outside api src). */
function featureOf(relFromSrc: string): string | null {
  const m = /^features\/([^/]+)\//.exec(relFromSrc + (relFromSrc.endsWith('/') ? '' : '/'));
  return m ? m[1]! : null;
}

export function findViolations(files: SourceFile[], roots = { apiSrc: API_SRC, sharedSrc: SHARED_SRC, repoRoot: REPO_ROOT }): Violation[] {
  const violations: Violation[] = [];
  const appsDir = toPosix(join(roots.repoRoot, 'apps'));
  const apiSrc = toPosix(roots.apiSrc);
  const sharedSrc = toPosix(roots.sharedSrc);

  for (const file of files) {
    const filePath = toPosix(file.path);
    const fileDir = filePath.slice(0, filePath.lastIndexOf('/'));
    for (const spec of extractImports(file.content)) {
      const isRelative = spec.startsWith('.');
      const target = isRelative ? toPosix(resolve(fileDir, spec)) : null;

      if (filePath.startsWith(sharedSrc + '/')) {
        if (/^@platform\/(api|web)/.test(spec) || (target && target.startsWith(appsDir + '/'))) {
          violations.push({ file: filePath, specifier: spec, rule: 'shared must not import apps/*' });
        }
        continue;
      }

      if (!filePath.startsWith(apiSrc + '/')) continue;
      const relFile = filePath.slice(apiSrc.length + 1);
      const fromFeature = featureOf(relFile);
      const isTestFile = /\.test\.ts$/.test(relFile);

      if (/^@platform\/(api|web)/.test(spec)) {
        violations.push({ file: filePath, specifier: spec, rule: 'api must not import apps via package name' });
        continue;
      }
      if (!target) continue; // npm package / @platform/shared
      if (!target.startsWith(apiSrc + '/') && !target.startsWith(apiSrc)) {
        // Outside src/: only tests may reach test/ helpers.
        if (fromFeature && !isTestFile) {
          violations.push({ file: filePath, specifier: spec, rule: 'feature imports outside src/' });
        }
        continue;
      }
      const relTarget = stripExt(target.slice(apiSrc.length + 1));
      const toFeature = featureOf(relTarget);

      if (fromFeature) {
        if (toFeature && toFeature !== fromFeature) {
          violations.push({ file: filePath, specifier: spec, rule: `feature '${fromFeature}' imports sibling feature '${toFeature}'` });
        } else if (!toFeature && relTarget !== 'core/contracts' && !isTestFile) {
          violations.push({ file: filePath, specifier: spec, rule: `feature '${fromFeature}' may only import core/contracts from core` });
        }
      } else if (toFeature) {
        if (!FEATURE_IMPORTERS.includes(relFile)) {
          violations.push({ file: filePath, specifier: spec, rule: `only ${FEATURE_IMPORTERS.join(', ')} may import features` });
        } else if (relTarget !== `features/${toFeature}`) {
          violations.push({ file: filePath, specifier: spec, rule: 'core may only import a feature through its index.ts' });
        }
      }
    }
  }
  return violations;
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry.startsWith('.')) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry)) out.push(full);
  }
  return out;
}

function load(dir: string): SourceFile[] {
  return walk(dir).map((path) => ({ path, content: readFileSync(path, 'utf8') }));
}

describe('architecture boundaries', () => {
  const apiFiles = load(API_SRC);
  const sharedFiles = load(SHARED_SRC);

  it('scans a meaningful number of files', () => {
    expect(apiFiles.length).toBeGreaterThan(5);
    expect(sharedFiles.length).toBeGreaterThan(5);
    for (const f of FEATURES) {
      expect(apiFiles.some((s) => toPosix(s.path).includes(`/features/${f}/index.ts`))).toBe(true);
    }
  });

  it('has no boundary violations in the real codebase', () => {
    const violations = findViolations([...apiFiles, ...sharedFiles]);
    const report = violations.map((v) => `${relative(REPO_ROOT, v.file)} -> '${v.specifier}': ${v.rule}`).join('\n');
    expect(violations, report).toEqual([]);
  });

  it('the web app talks to the API over HTTP only (no imports of apps/api source)', () => {
    const webRoot = join(REPO_ROOT, 'apps', 'web');
    const webFiles = ['app', 'components', 'lib'].flatMap((d) => walk(join(webRoot, d))).map((path) => ({ path, content: readFileSync(path, 'utf8') }));
    expect(webFiles.length).toBeGreaterThan(5);
    const offenders = webFiles.flatMap((f) =>
      extractImports(f.content)
        .filter((spec) => /^@platform\/api/.test(spec) || (spec.startsWith('.') && toPosix(resolve(dirname(f.path), spec)).includes('/apps/api/')))
        .map((spec) => `${relative(REPO_ROOT, f.path)} -> ${spec}`),
    );
    expect(offenders).toEqual([]);
  });

  it('shared package has no domain vocabulary in its source', () => {
    const domainWords = /\b(candidate|recruiter|outreach|interview|sourcing|JobMatch)\b/i;
    const offenders = sharedFiles.filter((f) => !f.path.endsWith('.test.ts') && domainWords.test(f.content));
    expect(offenders.map((f) => relative(REPO_ROOT, f.path))).toEqual([]);
  });

  describe('detector self-test (synthetic files)', () => {
    const feature = (name: string, file: string) => join(API_SRC, 'features', name, file);

    it('flags sibling feature imports (static, type-only, dynamic, multi-line)', () => {
      const v = findViolations([
        { path: feature('matching', 'agent/x.ts'), content: "import { a } from '../../sourcing/domain/dto';" },
        { path: feature('outreach', 'api/y.ts'), content: "import type { B } from '../../interview';" },
        { path: feature('interview', 'z.ts'), content: "const m = await import('../matching/index');" },
        { path: feature('client-feedback', 'w.ts'), content: "import {\n  a,\n  b,\n} from '../outreach/repository/repo';" },
        { path: feature('sourcing', 'e.ts'), content: "export { x } from '../onboarding/domain/x';" },
      ]);
      expect(v.map((x) => x.rule)).toEqual([
        "feature 'matching' imports sibling feature 'sourcing'",
        "feature 'outreach' imports sibling feature 'interview'",
        "feature 'interview' imports sibling feature 'matching'",
        "feature 'client-feedback' imports sibling feature 'outreach'",
        "feature 'sourcing' imports sibling feature 'onboarding'",
      ]);
    });

    it('allows own files, core/contracts, shared and npm packages', () => {
      const v = findViolations([
        {
          path: feature('matching', 'agent/agent.ts'),
          content: [
            "import { BaseAgent } from '@platform/shared';",
            "import type { FeatureContext } from '../../../core/contracts';",
            "import { dto } from '../domain/dto';",
            "import { z } from 'zod';",
            "// import { bad } from '../../sourcing/x';",
            "export const label = 'from ../../sourcing';",
          ].join('\n'),
        },
      ]);
      expect(v).toEqual([]);
    });

    it('flags features importing core internals (but not in feature test files)', () => {
      const v = findViolations([
        { path: feature('onboarding', 'api/routes.ts'), content: "import { buildServer } from '../../../core/server';" },
        { path: feature('onboarding', 'api/routes.test.ts'), content: "import { createTestContext } from '../../../core/container';" },
      ]);
      expect(v).toHaveLength(1);
      expect(v[0]!.rule).toMatch(/only import core\/contracts/);
    });

    it('flags non-composition-root files importing features', () => {
      const v = findViolations([
        { path: join(API_SRC, 'core', 'observability', 'routes.ts'), content: "import { x } from '../../features/matching/index';" },
        { path: join(API_SRC, 'core', 'server.ts'), content: "import { y } from '../features/matching/domain/y';" },
        { path: join(API_SRC, 'core', 'container.ts'), content: "import { createMatchingFeature } from '../features/matching/index';" },
      ]);
      expect(v.map((x) => x.rule)).toEqual([
        `only ${FEATURE_IMPORTERS.join(', ')} may import features`,
        'core may only import a feature through its index.ts',
      ]);
    });

    it('flags shared importing apps', () => {
      const v = findViolations([
        { path: join(SHARED_SRC, 'x.ts'), content: "import { a } from '@platform/api';\nimport { b } from '../../../apps/api/src/core/contracts';" },
      ]);
      expect(v).toHaveLength(2);
    });
  });
});
