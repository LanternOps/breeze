/**
 * No API or extension code opens a database cursor.
 *
 * A tenant policy can evaluate the caller's tenant context once per statement.
 * A cursor's query is one statement that stays open while the transaction
 * runs other statements, so in that form its later fetches keep the context
 * it was opened with, even when the transaction changes the context in
 * between; in the one-argument form they follow the changed context.
 * policyPredicateContextLifetime.integration.test.ts pins both behaviours.
 * This guard keeps every cursor out of the source, so the difference never
 * reaches a caller.
 *
 * Source-level on purpose: it reads every file under the scanned trees, so a
 * new cursor anywhere fails it, whatever imports it.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));

// `sql\`…\`.cursor(…)` is how the postgres driver opens a cursor; DECLARE …
// CURSOR is the SQL form, with every option PostgreSQL accepts before CURSOR.
const SOURCE_CURSOR = /\.cursor\s*\(|\bDECLARE\s+\w+\s+(?:BINARY\s+)?(?:(?:A|IN)SENSITIVE\s+)?(?:NO\s+)?(?:SCROLL\s+)?CURSOR\b/i;

// In a migration a cursor can also be a PL/pgSQL cursor variable: a bound
// declaration (`name CURSOR FOR …`, `name CURSOR (…) FOR …`, `name CURSOR IS
// …`), an unbound `refcursor`, or `OPEN name FOR …`. A `FOR row IN query
// LOOP` reads its query inside one statement and is not matched.
const MIGRATION_CURSOR = new RegExp(
  [
    SOURCE_CURSOR.source,
    String.raw`\brefcursor\b`,
    String.raw`\b\w+\s+(?:NO\s+)?(?:SCROLL\s+)?CURSOR\s*(?:\(|FOR\b|IS\b)`,
    String.raw`\bOPEN\s+\w+\s+(?:NO\s+)?(?:SCROLL\s+)?FOR\b`,
  ].join('|'),
  'i',
);

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.turbo', 'coverage']);
const SCANNED = /\.(?:[cm]?[jt]sx?|sql)$/;

interface ScanOptions {
  skip?: RegExp;
  // Remove SQL line comments before matching (migration headers talk about
  // pagination "cursors").
  stripSqlComments?: boolean;
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) out.push(...filesUnder(full));
    } else if (entry.isFile() && SCANNED.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function scannedFiles(roots: string[], options: ScanOptions = {}): string[] {
  return roots
    .flatMap((root) => filesUnder(join(REPO, root)))
    .map((file) => relative(REPO, file).split('\\').join('/'))
    .filter((file) => !options.skip?.test(file))
    .sort();
}

function hitsIn(file: string, text: string, pattern: RegExp, options: ScanOptions = {}): string[] {
  const hits: string[] = [];
  text.split('\n').forEach((raw, index) => {
    const line = options.stripSqlComments ? raw.replace(/--.*$/, '') : raw;
    if (pattern.test(line)) hits.push(`${file}:${index + 1}: ${raw.trim()}`);
  });
  return hits;
}

function scan(roots: string[], pattern: RegExp, options: ScanOptions = {}): string[] {
  return scannedFiles(roots, options).flatMap((file) =>
    hitsIn(file, readFileSync(join(REPO, file), 'utf8'), pattern, options),
  );
}

function migrationRoots(): string[] {
  const extensionRoots = readdirSync(join(REPO, 'ee'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `ee/${entry.name}/migrations`);
  return ['apps/api/migrations', ...extensionRoots];
}

describe('database cursors', () => {
  it('no API or extension code opens a database cursor', () => {
    const roots = ['apps/api/src', 'ee'];
    const files = scannedFiles(roots, { skip: /\.test\.ts$/ });
    // The scan reads the trees it names.
    expect(files).toContain('apps/api/src/db/index.ts');
    expect(files.some((file) => file.startsWith('ee/'))).toBe(true);

    const hits = scan(roots, SOURCE_CURSOR, { skip: /\.test\.ts$/ });
    expect(hits).toEqual([]);
  });

  it('no migration declares or opens a server-side cursor', () => {
    const roots = migrationRoots();
    const files = scannedFiles(roots).filter((file) => file.endsWith('.sql'));
    expect(files.length).toBeGreaterThan(100);

    const hits = scan(roots, MIGRATION_CURSOR, { stripSqlComments: true });
    expect(hits).toEqual([]);
  });

  it('the patterns match each cursor form and not pagination wording', () => {
    for (const source of [
      'const rows = sql`SELECT id FROM devices`.cursor(100);',
      'await tx`SELECT 1`.cursor(async (rows) => {});',
      'DECLARE c CURSOR FOR SELECT 1',
      'declare report_rows no scroll cursor for select 1',
      'DECLARE c BINARY INSENSITIVE SCROLL CURSOR WITH HOLD FOR SELECT 1',
    ]) {
      expect(SOURCE_CURSOR.test(source), source).toBe(true);
      expect(MIGRATION_CURSOR.test(source), source).toBe(true);
    }
    for (const source of [
      '  pending CURSOR FOR SELECT id FROM public.devices;',
      '  pending CURSOR (p_org uuid) FOR SELECT id FROM public.devices WHERE org_id = p_org;',
      '  pending refcursor;',
      '  OPEN pending FOR SELECT id FROM public.devices;',
      '  OPEN pending SCROLL FOR EXECUTE q;',
    ]) {
      expect(MIGRATION_CURSOR.test(source), source).toBe(true);
    }
    for (const source of [
      'const cursor = encodeCursor(lastId);',
      'nextCursor: page.cursor,',
      '  FOR r IN SELECT id FROM public.devices LOOP',
    ]) {
      expect(SOURCE_CURSOR.test(source), source).toBe(false);
      expect(MIGRATION_CURSOR.test(source), source).toBe(false);
    }
    expect(
      hitsIn('m.sql', 'visited with a keyset cursor (last id)\n-- keyset cursor (last id), so', MIGRATION_CURSOR, {
        stripSqlComments: true,
      }),
    ).toEqual(['m.sql:1: visited with a keyset cursor (last id)']);
  });
});
