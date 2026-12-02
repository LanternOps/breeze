/**
 * #12956 W02: the web parser tests (`apps/web/src/lib/wispTrustReport.test.ts`,
 * `apps/web/src/lib/wispConcernProposal.test.ts`) read real route bodies from
 * committed files under the web app's `src/lib/__fixtures__/wispTrust/`. The
 * API integration tests that produce those bodies call {@link captureWispTrustFixture}:
 *
 *  - with `WISP_TRUST_FIXTURE_DIR` set, the live body is written there (the
 *    regenerate path);
 *  - without it, the live body's SHAPE is compared with the committed file, so
 *    a route change that the committed fixture no longer matches fails here
 *    instead of leaving the web parsers testing a body the API no longer sends.
 *
 * The shape is every object's key set (array elements merged), the string
 * values of the enum-like fields named in {@link ENUM_FIELDS}, and the HTTP
 * status where the file carries one. Ids, timestamps, counts and free text are
 * not compared: they change on every run.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The committed fixtures, from this file: apps/api/src/__tests__/helpers → apps/web/src/lib/__fixtures__/wispTrust. */
export const COMMITTED_WISP_TRUST_FIXTURE_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../web/src/lib/__fixtures__/wispTrust',
);

/** Fields whose string values are a closed set the web parsers switch on. */
export const ENUM_FIELDS: ReadonlySet<string> = new Set([
  'state', 'verification', 'notRun', 'kind', 'code', 'withheld', 'invalidBy', 'requestRefusal',
  // W03b: the acting line and the canary report.
  'grantLevel', 'limitedBy', 'unavailable', 'label',
]);

export interface FixtureShape {
  /** Object path → its keys, sorted (array elements merged under `[]`). */
  keys: Record<string, string[]>;
  /** Path of an enum field → the string values seen there, sorted. */
  enums: Record<string, string[]>;
  /** The HTTP status, when the fixture is a `{ status, body }` capture. */
  status: number | null;
}

export function fixtureShape(value: unknown): FixtureShape {
  const keys = new Map<string, Set<string>>();
  const enums = new Map<string, Set<string>>();
  const add = (map: Map<string, Set<string>>, path: string, item: string) => {
    const set = map.get(path) ?? new Set<string>();
    set.add(item);
    map.set(path, set);
  };
  const walk = (node: unknown, path: string) => {
    if (Array.isArray(node)) {
      for (const element of node) walk(element, `${path}[]`);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    if (!keys.has(path)) keys.set(path, new Set());
    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      add(keys, path, key);
      const childPath = `${path}.${key}`;
      if (ENUM_FIELDS.has(key) && typeof child === 'string') add(enums, childPath, child);
      walk(child, childPath);
    }
  };
  walk(value, '$');
  const sorted = (map: Map<string, Set<string>>) =>
    Object.fromEntries([...map].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => [k, [...v].sort()]));
  const status = value && typeof value === 'object' && !Array.isArray(value)
    && typeof (value as { status?: unknown }).status === 'number'
    && 'body' in (value as object)
    ? (value as { status: number }).status
    : null;
  return { keys: sorted(keys), enums: sorted(enums), status };
}

/** Every difference between the committed shape and the live one, one line each. */
export function fixtureShapeDrift(committed: FixtureShape, live: FixtureShape): string[] {
  const drift: string[] = [];
  if (committed.status !== live.status) drift.push(`status: committed ${committed.status}, live ${live.status}`);
  for (const [label, a, b] of [['keys', committed.keys, live.keys], ['values', committed.enums, live.enums]] as const) {
    for (const path of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      const was = a[path] ?? [];
      const now = b[path] ?? [];
      const gone = was.filter((k) => !now.includes(k));
      const added = now.filter((k) => !was.includes(k));
      if (gone.length || added.length) {
        drift.push(`${label} at ${path}:${gone.length ? ` only in the committed fixture [${gone.join(', ')}]` : ''}${added.length ? ` only in the live body [${added.join(', ')}]` : ''}`);
      }
    }
  }
  return drift;
}

/**
 * Writes `content` as `<name>.json` under `WISP_TRUST_FIXTURE_DIR` when it is
 * set; otherwise throws when its shape differs from the committed fixture's.
 * `testFile` is the integration test path (from apps/api) named in the
 * regenerate command.
 */
export function captureWispTrustFixture(name: string, content: unknown, testFile: string): void {
  const dir = process.env.WISP_TRUST_FIXTURE_DIR;
  if (dir) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.json`), `${JSON.stringify(content, null, 2)}\n`);
    return;
  }
  const path = join(COMMITTED_WISP_TRUST_FIXTURE_DIR, `${name}.json`);
  const regenerate = `cd apps/api && WISP_TRUST_FIXTURE_DIR=${COMMITTED_WISP_TRUST_FIXTURE_DIR} `
    + `npx vitest run --config vitest.integration.config.ts ${testFile}`;
  let committed: unknown;
  try {
    committed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`The committed web fixture ${name}.json could not be read (${(err as Error).message}). Regenerate it:\n  ${regenerate}`);
  }
  const drift = fixtureShapeDrift(fixtureShape(committed), fixtureShape(JSON.parse(JSON.stringify(content))));
  if (drift.length > 0) {
    throw new Error(
      `The live body no longer matches the committed web fixture ${name}.json:\n  ${drift.join('\n  ')}\n`
      + `Regenerate the fixtures, then run the web parser tests against them:\n  ${regenerate}`,
    );
  }
}
