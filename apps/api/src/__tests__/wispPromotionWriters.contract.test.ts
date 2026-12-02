/**
 * Contract (#12956 W03a, A14; plan D2; wave map C12): `wisp_operation_promotions`
 * has exactly three writers, in two files.
 *
 *  - `services/wisp/promotions.ts`: `grantWispPromotion` (the promotion
 *    intent's executor, system scope, under the operation and graduation
 *    locks) and `revokeWispPromotionByOperator` (a signed-in person, by
 *    promotion id);
 *  - `services/orgMergeCustomExecutors.ts`: the merge's resolve-phase revoke
 *    of the survivor's promotions.
 * Tenant erasure deletes the table generically by name (its cascade order in
 * `tenantCascade.ts`), so it writes no SQL naming the table and is not a site.
 *
 * The guard trigger (`wisp_operation_promotions_guard`) already refuses a
 * grant outside system scope and any change but a one-time revoke; it cannot
 * tell whether a system-scope insert came from the executor that recomputed
 * eligibility under the locks. This scan keeps a second grant path from
 * appearing beside it, and keeps the grant and the operator revoke reachable
 * from their one caller each.
 *
 *  - What it collects, in every non-test file of apps/api/src except the
 *    Drizzle schema: raw `INSERT INTO` / `UPDATE` / `DELETE FROM`
 *    `wisp_operation_promotions`, and Drizzle `.insert(` / `.update(` /
 *    `.delete(wispOperationPromotions)`; and every call of the grant and the
 *    operator revoke.
 *  - When it fails: a write site sits in another file; an allowed writer has
 *    no site left (stale); the grant is called from anywhere but the promotion
 *    executor, or the operator revoke from anywhere but the revoke route; or
 *    the scan read almost nothing.
 *
 * Known residual: a write through a table reference built elsewhere (an alias
 * or a dynamic table name) is not seen.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const ALLOWED_WRITERS: Readonly<Record<string, string>> = {
  'services/wisp/promotions.ts': 'the grant (executor only) and the operator revoke by promotion id',
  'services/orgMergeCustomExecutors.ts': 'the merge revokes the survivor\'s promotions in Phase B',
};

/** Who may call each writer function, besides its own module. */
const CALLERS: Readonly<Record<string, readonly string[]>> = {
  grantWispPromotion: ['services/aiAgents/supervisedKeyGrant.ts'],
  revokeWispPromotionByOperator: ['routes/aiAgents.ts'],
};

const RAW_WRITE = /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+wisp_operation_promotions\b/i;
const DRIZZLE_WRITE = /\.(insert|update|delete)\(\s*wispOperationPromotions\b/;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === 'node_modules' || name === '__tests__') continue;
      out.push(...sourceFiles(path));
    } else if (name.endsWith('.ts') && !name.endsWith('.d.ts') && !/\.(test|spec)\.ts$/.test(name)) {
      out.push(path);
    }
  }
  return out;
}

function isCode(line: string): boolean {
  return !/^\s*(\*|\/\/|\/\*)/.test(line);
}

const FILES = sourceFiles(SRC_ROOT)
  .map((file) => ({ rel: relative(SRC_ROOT, file).split(sep).join('/'), lines: readFileSync(file, 'utf8').split('\n') }))
  .filter(({ rel }) => !rel.startsWith('db/schema/'));

function sitesOf(pattern: RegExp): Map<string, number> {
  const sites = new Map<string, number>();
  for (const { rel, lines } of FILES) {
    const count = lines.filter((line) => isCode(line) && pattern.test(line)).length;
    if (count > 0) sites.set(rel, count);
  }
  return sites;
}

describe('wisp_operation_promotions has three writers in two files (#12956 W03a, A14)', () => {
  const writes = sitesOf(new RegExp(`${RAW_WRITE.source}|${DRIZZLE_WRITE.source}`, 'i'));

  it('the scan read the source tree', () => {
    expect(FILES.length).toBeGreaterThan(500);
  });

  it('every write site is an allowed writer', () => {
    expect([...writes.keys()].filter((file) => !(file in ALLOWED_WRITERS)).sort()).toEqual([]);
  });

  it('every allowed writer still writes (no stale entry)', () => {
    for (const file of Object.keys(ALLOWED_WRITERS)) {
      expect(writes.get(file) ?? 0, file).toBeGreaterThan(0);
    }
    // promotions.ts: the grant INSERT and the operator UPDATE.
    expect(writes.get('services/wisp/promotions.ts')).toBe(2);
  });

  it.each(Object.entries(CALLERS))('%s is called only by its one caller', (fn, callers) => {
    const call = new RegExp(`\\b${fn}\\(`);
    const definition = new RegExp(`\\bfunction\\s+${fn}\\(`);
    const sites = new Map<string, number>();
    for (const { rel, lines } of FILES) {
      const count = lines.filter((line) => isCode(line) && call.test(line) && !definition.test(line)).length;
      if (count > 0) sites.set(rel, count);
    }
    expect([...sites.keys()].sort()).toEqual([...callers].sort());
  });
});
