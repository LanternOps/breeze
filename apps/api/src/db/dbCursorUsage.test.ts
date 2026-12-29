/**
 * No API or extension code, and no migration, opens a database cursor.
 *
 * A tenant policy can evaluate the caller's tenant context once per statement.
 * A cursor's query is one statement that stays open while the transaction
 * runs other statements, so in that form its later fetches keep the context
 * read at its first fetch, even when the transaction changes the context in
 * between; in the one-argument form they follow the changed context.
 * policyPredicateContextLifetime.integration.test.ts pins both behaviours.
 * This guard keeps every cursor out of the source, so the difference never
 * reaches a caller.
 *
 * Source-level on purpose: it reads every file under the scanned trees, so a
 * new cursor anywhere fails it, whatever imports it. Comments are removed
 * before matching (`--` in SQL; `//` and comment-block lines in TypeScript
 * and JavaScript); the whole remaining text is matched, so a form split
 * across lines is still found.
 *
 * What it cannot see: a statement assembled at run time so that no keyword
 * sequence below appears in the source, a method reached through bracket
 * access (`q['cursor'](…)`), SQL in other apps or packages, and functions
 * created outside the repository. String literals are not removed, so prose
 * in a string that reads like a cursor form ("cannot declare a cursor here")
 * matches: the guard fails closed there, and the text has to be reworded.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));

// A cursor or statement name: an interpolated TypeScript value, a quoted
// identifier, or a bare word.
const NAME = String.raw`(?:\$\{[^}]*\}|"[^"]+"|[^\s;]+)`;
// The query after FOR / IS: optional block comments and an opening
// parenthesis may come first.
const QUERY = String.raw`(?:\s|/\*[\s\S]*?\*/)*\(?\s*(?:SELECT|WITH|VALUES|TABLE|EXECUTE)\b`;
// A cursor's argument list, with one level of nested parentheses.
const CURSOR_ARGS = String.raw`\((?:[^()]|\([^()]*\))*\)`;

const CURSOR_FORMS = [
  // postgres driver: sql`…`.cursor(…)
  String.raw`\.cursor\s*\(`,
  // SQL DECLARE … CURSOR, with the options PostgreSQL accepts in any order
  String.raw`\bDECLARE\s+${NAME}\s+(?:(?:BINARY|ASENSITIVE|INSENSITIVE|NO|SCROLL)\s+)*CURSOR\b`,
  // other clients that expose cursors or query streams
  String.raw`['"\x60](?:pg-cursor|pg-query-stream)['"\x60]`,
  String.raw`\bnew\s+(?:Cursor|QueryStream)\s*\(`,
  // PL/pgSQL cursor variables: unbound, bound, and OPEN … FOR
  String.raw`\brefcursor\b`,
  String.raw`\bCURSOR\s*(?:${CURSOR_ARGS}\s*)?(?:FOR|IS)\b${QUERY}`,
  String.raw`\bOPEN\s+${NAME}\s+(?:(?:NO\s+)?SCROLL\s+)?FOR\b${QUERY}`,
];
const CURSOR_USE = new RegExp(CURSOR_FORMS.join('|'), 'gi');

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.turbo', 'coverage']);
const SCANNED = /\.(?:[cm]?[jt]sx?|sql)$/;
const SKIP_FILES = /\.test\.ts$/;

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

function scannedFiles(roots: string[]): string[] {
  return roots
    .flatMap((root) => filesUnder(join(REPO, root)))
    .map((file) => relative(REPO, file).split('\\').join('/'))
    .filter((file) => !SKIP_FILES.test(file))
    .sort();
}

// Comments blanked line by line, so line numbers stay true.
function withoutComments(file: string, text: string): string {
  const sql = file.endsWith('.sql');
  return text
    .split('\n')
    .map((line) => {
      if (sql) return line.replace(/--.*$/, '');
      if (/^\s*(?:\/\*|\*)/.test(line)) return '';
      return line.replace(/(?<![:'"`\\])\/\/.*$/, '');
    })
    .join('\n');
}

function findCursorUses(file: string, text: string): string[] {
  const code = withoutComments(file, text);
  return [...code.matchAll(CURSOR_USE)].map((m) => `${file}:${code.slice(0, m.index).split('\n').length}: ${m[0]}`);
}

function scan(roots: string[]): string[] {
  return scannedFiles(roots).flatMap((file) => findCursorUses(file, readFileSync(join(REPO, file), 'utf8')));
}

function migrationRoots(): string[] {
  const extensionRoots = readdirSync(join(REPO, 'ee'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `ee/${entry.name}/migrations`);
  return ['apps/api/migrations', ...extensionRoots];
}

const matches = (file: string, source: string) => findCursorUses(file, source).length > 0;

describe('database cursors', () => {
  it('no API or extension code opens a database cursor', () => {
    const roots = ['apps/api/src', 'ee'];
    const files = scannedFiles(roots);
    // The scan reads the trees it names.
    expect(files).toContain('apps/api/src/db/index.ts');
    expect(files.some((file) => file.startsWith('ee/'))).toBe(true);
    expect(scan(roots)).toEqual([]);
  });

  it('no migration declares or opens a server-side cursor', () => {
    const roots = migrationRoots();
    expect(scannedFiles(roots).filter((file) => file.endsWith('.sql')).length).toBeGreaterThan(100);
    expect(scan(roots)).toEqual([]);
  });

  it('the scan matches each cursor form and not the word cursor used for pagination', () => {
    for (const source of [
      'const rows = sql`SELECT id FROM devices`.cursor(100);',
      'await tx`SELECT 1`.cursor(async (rows) => {});',
      'DECLARE c CURSOR FOR SELECT 1',
      'declare report_rows no scroll cursor for select 1',
      'DECLARE c BINARY INSENSITIVE SCROLL CURSOR WITH HOLD FOR SELECT 1',
      'DECLARE c NO SCROLL INSENSITIVE CURSOR FOR SELECT 1',
      'DECLARE c SCROLL BINARY CURSOR FOR SELECT 1',
      'DECLARE "c" CURSOR FOR SELECT 1',
      'await tx.unsafe(`DECLARE ${name} CURSOR FOR SELECT id FROM devices`);',
      'await tx.unsafe(`DECLARE ${quote(name)}\n  NO SCROLL CURSOR FOR SELECT 1`);',
      "import Cursor from 'pg-cursor';",
      "const QueryStream = require('pg-query-stream');",
      'const c = client.query(new Cursor(text, values));',
      'const s = client.query(new QueryStream(text));',
      '  pending CURSOR FOR SELECT id FROM public.devices;',
      '  pending CURSOR (p_org uuid) FOR SELECT id FROM public.devices WHERE org_id = p_org;',
      '  pending CURSOR IS\n    SELECT id FROM public.devices;',
      '  pending refcursor;',
      '  OPEN pending FOR SELECT id FROM public.devices;',
      '  OPEN pending SCROLL FOR EXECUTE q;',
      '  OPEN pending NO SCROLL FOR\n    WITH x AS (SELECT 1) SELECT * FROM x;',
      '  n int;\n  c CURSOR FOR (SELECT 1);',
      '  OPEN c FOR (SELECT 1);',
      '  c CURSOR (k varchar(100)) FOR SELECT 1;',
      '  c CURSOR FOR /* x */ SELECT 1;',
    ]) {
      expect(matches('a.ts', source), source).toBe(true);
      expect(matches('a.sql', source), source).toBe(true);
    }
    for (const source of [
      'const cursor = encodeCursor(lastId);',
      'nextCursor: page.cursor,',
      "throw new Error('export cursor is not readable');",
      "const message = 'The partner export cursor is invalid or expired.';",
      'console.error(`Failed to refresh trigger cursor for alert ${alertId}`);',
      "'CDC cursor is older than the lookback floor'",
      "'open checkouts for restricted partner'",
      "'The data is attached as CSV; open Breeze for the report.'",
      '  FOR r IN SELECT id FROM public.devices LOOP',
      'DECLARE v_cursor_pos integer;',
      'WHERE id > $1 -- keyset cursor (last id)',
      '// declare a cursor for each page: no',
      ' * DECLARE c CURSOR FOR SELECT 1 (a comment)',
    ]) {
      expect(matches('a.ts', source), source).toBe(false);
    }
    expect(matches('m.sql', '-- DECLARE c CURSOR FOR SELECT 1')).toBe(false);
    expect(findCursorUses('m.sql', 'SELECT 1;\n-- c CURSOR FOR SELECT 1\nOPEN c FOR SELECT 1;')).toEqual([
      'm.sql:3: OPEN c FOR SELECT',
    ]);
  });
});
