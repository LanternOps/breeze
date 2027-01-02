// apps/api/src/middleware/poolLaneCoverage.test.ts
/**
 * #8840 PR-A contract: every exported auth middleware declares its pool lane.
 *
 * A new auth middleware that forgets to set a lane is charged `background`
 * (fail-safe: it can never take the interactive reserve), but its console
 * traffic would then queue behind agent ingest again. Same mechanism as the
 * cascade lists: grep, don't judge.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { POOL_LANE_BY_AUTH_MIDDLEWARE, PUBLIC_SIGN_IN_ROUTES } from './poolLane';

const SRC = join(__dirname, '..');

const FUNCTION_EXPORT = /export\s+(?:async\s+)?function\s+(\w*[Aa]uth\w*)\s*\(\s*c\s*:\s*Context\s*,\s*next\s*:\s*Next\b/g;
const CONST_EXPORT = /export\s+const\s+(\w*[Aa]uth\w*)\s*:\s*MiddlewareHandler\b/g;

interface FoundMiddleware {
  name: string;
  file: string;
  /** Source from the declaration to the end of its top-level block. */
  body: string;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts') && !entry.endsWith('.d.ts')) out.push(path);
  }
  return out;
}

/** Declaration through the first line that closes a top-level block. */
function declarationBody(source: string, start: number): string {
  const close = source.slice(start).search(/\n\}[;]?\s*(?:\n|$)/);
  return close === -1 ? source.slice(start) : source.slice(start, start + close + 3);
}

function findExportedAuthMiddlewares(files: string[]): FoundMiddleware[] {
  const found: FoundMiddleware[] = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const pattern of [FUNCTION_EXPORT, CONST_EXPORT]) {
      pattern.lastIndex = 0;
      for (const match of source.matchAll(pattern)) {
        found.push({ name: match[1]!, file, body: declarationBody(source, match.index!) });
      }
    }
  }
  return found;
}

const scanned = (): string[] => [
  ...sourceFiles(join(SRC, 'middleware')),
  join(SRC, 'routes', 'portal', 'auth.ts'),
];

describe('pool lane coverage (#8840)', () => {
  const fixtureDir = mkdtempSync(join(tmpdir(), 'pool-lane-coverage-'));
  afterAll(() => rmSync(fixtureDir, { recursive: true, force: true }));

  it('the walk finds both export forms, including a multi-line signature', () => {
    const fixture = join(fixtureDir, 'fakeAuth.ts');
    writeFileSync(fixture, [
      "import type { Context, MiddlewareHandler, Next } from 'hono';",
      'export async function fakeTenantAuthMiddleware(c: Context, next: Next) {',
      '  await next();',
      '}',
      'export async function fakeWrappedAuthMiddleware(',
      '  c: Context,',
      '  next: Next',
      '): Promise<void> {',
      "  return withPoolLane(c, 'interactive', async () => next());",
      '}',
      'export const fakeDeviceAuth: MiddlewareHandler = async (c, next) => {',
      '  await next();',
      '};',
      'export function notMiddlewareAuthHelper(token: string) { return token; }',
    ].join('\n'));
    const found = findExportedAuthMiddlewares([fixture]);
    expect(found.map((entry) => entry.name).sort()).toEqual([
      'fakeDeviceAuth',
      'fakeTenantAuthMiddleware',
      'fakeWrappedAuthMiddleware',
    ]);
    expect(found.find((entry) => entry.name === 'fakeWrappedAuthMiddleware')!.body).toContain('withPoolLane(');
    expect(found.find((entry) => entry.name === 'fakeTenantAuthMiddleware')!.body).not.toContain('withPoolLane(');
  });

  it('finds today\'s auth middlewares (the walk is not vacuous)', () => {
    const names = findExportedAuthMiddlewares(scanned()).map((entry) => entry.name).sort();
    expect(names).toEqual(expect.arrayContaining([
      'agentAuthMiddleware',
      'apiKeyAuthMiddleware',
      'authMiddleware',
      'bearerTokenAuthMiddleware',
      'clientAiAuthMiddleware',
      'helperAuth',
      'officeAddinTechAuthMiddleware',
      'partnerApiAuthMiddleware',
      'partnerServicePrincipalMcpAuthMiddleware',
      'portalAuthMiddleware',
    ]));
  });

  it('every exported auth middleware has a lane', () => {
    const missing = findExportedAuthMiddlewares(scanned())
      .filter((entry) => !(entry.name in POOL_LANE_BY_AUTH_MIDDLEWARE))
      .map((entry) => `${entry.name} (${relative(SRC, entry.file)})`);
    expect(missing, 'add each to POOL_LANE_BY_AUTH_MIDDLEWARE in middleware/poolLane.ts').toEqual([]);
  });

  it('every mapped interactive or agent middleware sets its lane in its own body', () => {
    const byName = new Map(findExportedAuthMiddlewares(scanned()).map((entry) => [entry.name, entry]));
    const problems: string[] = [];
    for (const [name, lane] of Object.entries(POOL_LANE_BY_AUTH_MIDDLEWARE)) {
      const entry = byName.get(name);
      if (!entry) {
        problems.push(`${name}: mapped but no longer exported (remove it from the map)`);
        continue;
      }
      if (lane === 'background') continue;
      const setsLane = new RegExp(`(?:withPoolLane\\(\\s*c\\s*,|runWithPoolLane\\()\\s*'${lane}'`).test(entry.body);
      if (!setsLane) problems.push(`${name} (${relative(SRC, entry.file)}): mapped '${lane}' but its body never calls withPoolLane(c, '${lane}', ...)`);
    }
    expect(problems).toEqual([]);
  });

  it('every public sign-in route exists in its router and takes no auth middleware', () => {
    const routers = [
      { prefix: '/api/v1/sso', file: 'routes/sso.ts', name: 'ssoRoutes' },
      // Mounted at /portal; the router's own paths start with /auth.
      { prefix: '/api/v1/portal', file: 'routes/portal/auth.ts', name: 'authRoutes' },
    ];
    for (const { method, path } of PUBLIC_SIGN_IN_ROUTES) {
      const router = routers.find((entry) => path.startsWith(`${entry.prefix}/`));
      expect(router, `${path}: only the SSO and portal sign-in routers belong here`).toBeDefined();
      const source = readFileSync(join(SRC, router!.file), 'utf8');
      const declaration = `${router!.name}.${method.toLowerCase()}('${path.slice(router!.prefix.length)}',`;
      const at = source.indexOf(declaration);
      expect(at, `${router!.file} has no ${declaration}`).toBeGreaterThan(-1);
      // The middlewares sit between the path and the handler, on the same line.
      expect(source.slice(at, source.indexOf('\n', at)), path).not.toMatch(/[Aa]uthMiddleware/);
    }
  });

  it('index.ts mounts publicAuthPoolLane() on every app-host request, right after tunnelHostClassifier()', () => {
    const index = readFileSync(join(SRC, 'index.ts'), 'utf8');
    const classifier = index.indexOf("app.use('*', tunnelHostClassifier());");
    const lane = index.indexOf("app.use('*', exceptTunnelSurface(publicAuthPoolLane()));");
    expect(classifier).toBeGreaterThan(index.indexOf("app.use('*', agentAdmission());"));
    expect(lane).toBeGreaterThan(classifier);
    // Nothing else is mounted between them.
    expect(index.slice(classifier, lane).match(/app\.use\(/g)).toHaveLength(1);
  });
});
