import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Portal registration W10 (#11387, plan D5), spec §6 invariants 9 and 10:
 * `portal_users.browser_access` has no column default, and W10 dropped the W2
 * BEFORE INSERT fill trigger (`portal_users_browser_access_fill`) that derived
 * it for writers that omitted it (2027-02-28-120000-portal-users-drop-entra-
 * columns.sql). An omitted value is a NOT NULL error. That is the intended loud
 * failure: browser access is never granted by default.
 *
 * tsc covers most Drizzle inserts: the schema field has no `.default`, so an
 * insert that omits it does not compile. It cannot see one made through a
 * client typed `any` (`getTestDb() as any`), so this census covers both forms:
 *  - every raw `INSERT INTO portal_users (…)` in API source and tests, the
 *    seeds and the E2E fixtures names `browser_access` in its column list. The
 *    exceptions are migration-replay fixtures that exercise the trigger itself,
 *    listed here with a reason;
 *  - every Drizzle `.insert(portalUsers).values(…)` names `browserAccess`, or
 *    spreads `initialPortalAccountState(…)`, which returns it. No exceptions.
 */
const TRIGGER_FIXTURES: Record<string, string> = {
  // Seeds pre-W2 rows (no browser_access column yet) inside the rolled-back
  // replay of the W2 migration, which then backfills and installs the trigger.
  'apps/api/src/__tests__/integration/portalAccountFoundationsMigration.integration.test.ts':
    'W2 replay: rows written before browser_access exists / the fill trigger under test',
  // Proves the omitted-value insert now fails 23502 after the trigger drop (inv. 9).
  'apps/api/src/__tests__/integration/portalEntraColumnsDrop.integration.test.ts':
    'W10 drop: the deliberate omitted-browser_access insert that must fail NOT NULL',
};

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const ROOTS = [
  join(REPO_ROOT, 'apps', 'api', 'src'),
  join(REPO_ROOT, 'apps', 'api', 'scripts'),
  join(REPO_ROOT, 'e2e-tests'),
  join(REPO_ROOT, 'ee'),
];
const INSERT = /INSERT\s+INTO\s+(?:public\.)?"?portal_users"?\s*\(([^)]*)\)/gi;

function walk(dir: string, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return; // ee/ may be absent in a stripped checkout
  }
  for (const entry of entries) {
    if (entry === 'node_modules' || entry === 'dist' || entry === '.tsbuild') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|sql)$/.test(entry) && !/\.d\.ts$/.test(entry)) out.push(full);
  }
}

/** `file:line` of every raw portal_users insert whose column list omits browser_access. */
function insertsWithoutBrowserAccess(file: string, code: string): string[] {
  const hits: string[] = [];
  INSERT.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INSERT.exec(code)) !== null) {
    if (!/\bbrowser_access\b/.test(m[1]!)) hits.push(`${file}:${code.slice(0, m.index).split('\n').length}`);
  }
  return hits;
}

const DRIZZLE_INSERT = /\.insert\(\s*(?:\w+\.)?portalUsers\s*\)/g;

/** The balanced argument list that opens at `open` (strings are not parsed: good enough for a census). */
function argumentsAt(code: string, open: number): string {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === '(') depth++;
    else if (code[i] === ')' && --depth === 0) return code.slice(open, i + 1);
  }
  return code.slice(open);
}

/** `file:line` of every Drizzle portal_users insert whose values do not set browserAccess. */
function drizzleInsertsWithoutBrowserAccess(file: string, code: string): string[] {
  const hits: string[] = [];
  for (const m of code.matchAll(DRIZZLE_INSERT)) {
    const values = /^\s*\.values\(/.exec(code.slice(m.index + m[0].length));
    const args = values ? argumentsAt(code, m.index + m[0].length + values[0].length - 1) : '';
    if (!/\bbrowserAccess\b|\.\.\.initialPortalAccountState\(/.test(args)) {
      hits.push(`${file}:${code.slice(0, m.index).split('\n').length}`);
    }
  }
  return hits;
}

describe('every portal_users insert names browser_access (W10 D5)', () => {
  const files: string[] = [];
  for (const root of ROOTS) walk(root, files);
  const self = relative(REPO_ROOT, import.meta.filename).split('\\').join('/');

  it('scans a non-trivial tree (not vacuous)', () => {
    expect(files.length).toBeGreaterThan(1000);
  });

  it('no unclassified insert omits browser_access', () => {
    const offenders = files
      .map((f) => relative(REPO_ROOT, f).split('\\').join('/'))
      .filter((rel) => rel !== self && !(rel in TRIGGER_FIXTURES))
      .flatMap((rel) => insertsWithoutBrowserAccess(rel, readFileSync(join(REPO_ROOT, rel), 'utf8')));
    expect(offenders, 'name browser_access (password → granted, otherwise none)').toEqual([]);
  }, 30_000);

  it('no Drizzle insert omits browserAccess, not even through an `any`-typed client', () => {
    const sources = files
      .map((f) => relative(REPO_ROOT, f).split('\\').join('/'))
      .filter((rel) => rel !== self)
      .map((rel) => [rel, readFileSync(join(REPO_ROOT, rel), 'utf8')] as const);
    const sites = sources.reduce((n, [, code]) => n + [...code.matchAll(DRIZZLE_INSERT)].length, 0);
    expect(sites, 'the matcher found the known inserts (not vacuous)').toBeGreaterThan(50);
    const offenders = sources.flatMap(([rel, code]) => drizzleInsertsWithoutBrowserAccess(rel, code));
    expect(offenders, 'name browserAccess (password → granted, otherwise none)').toEqual([]);
  }, 30_000);

  it('every trigger-fixture exception still exists and still needs it', () => {
    for (const [rel, reason] of Object.entries(TRIGGER_FIXTURES)) {
      expect(reason.length, rel).toBeGreaterThan(10);
      expect(insertsWithoutBrowserAccess(rel, readFileSync(join(REPO_ROOT, rel), 'utf8')).length, rel).toBeGreaterThan(0);
    }
  });

  it('the matcher sees multi-line, quoted and schema-qualified inserts (not vacuous)', () => {
    expect(insertsWithoutBrowserAccess('x', 'INSERT INTO portal_users (\n  org_id,\n  email\n) VALUES ($1, $2)')).toEqual(['x:1']);
    expect(insertsWithoutBrowserAccess('x', 'insert into public."portal_users" (org_id, email) values (1, 2)')).toEqual(['x:1']);
    expect(insertsWithoutBrowserAccess('x', 'INSERT INTO portal_users (org_id, email, browser_access) VALUES (1, 2, 3)')).toEqual([]);
    expect(insertsWithoutBrowserAccess('x', 'INSERT INTO portal_user_identities (org_id) VALUES (1)')).toEqual([]);
  });

  it('the Drizzle matcher reads only the insert\'s own values (not vacuous)', () => {
    const hits = (code: string) => drizzleInsertsWithoutBrowserAccess('x', code);
    expect(hits('await admin().insert(portalUsers).values({ orgId: f(), email });')).toEqual(['x:1']);
    expect(hits('db\n  .insert(schema.portalUsers)\n  .values({ orgId })\n  .returning({ browserAccess: portalUsers.browserAccess })')).toEqual(['x:2']);
    expect(hits("db.insert(portalUsers).values({ orgId: f(), browserAccess: 'none' })")).toEqual([]);
    expect(hits("db.insert(portalUsers).values({ orgId, ...initialPortalAccountState('msp_invite') })")).toEqual([]);
    expect(hits('db.insert(portalUserIdentities).values({ orgId })')).toEqual([]);
  });
});
