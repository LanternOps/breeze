/**
 * Contract (#12956 W03a, plan D1; wave map C6, C12): nothing in W03a reads a
 * Wisp promotion to allow an action. A promotion is a record only.
 *
 * Every source file that names `wisp_operation_promotions` (SQL or a string),
 * the Drizzle table `wispOperationPromotions`, or imports the record module
 * `services/wisp/promotions` is listed below with the reason it may. Any other
 * file fails: a new reader of the table is exactly how a promotion could start
 * to arm something, and W03b must add its readers here deliberately.
 *
 *  - What it collects: code lines (not comments) of every non-test file of
 *    apps/api/src matching the table name, the Drizzle symbol, or an import
 *    from `wisp/promotions`.
 *  - When it fails: a file outside the list matches; a listed file (other than
 *    those marked as not yet present) no longer matches (stale); or the scan
 *    read almost nothing.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const ALLOWED_READERS: Readonly<Record<string, string>> = {
  // The record module: derives validity at use, grants, and the operator revoke.
  'services/wisp/promotions.ts': 'the record module (read with validity, grant, operator revoke)',
  // The promotion executor, through promotions.ts: reads the current promotion
  // under the operation lock to recompute eligibility, then grants. It also
  // recomputes the intent's effect pin under that lock (through effectDigest.ts).
  'services/aiAgents/supervisedKeyGrant.ts': 'the promotion executor (eligibility, the pin re-check and the grant)',
  // Pins the promotion history of the Wisp-lane promotion intent (how many
  // promotions of the operation were recorded and how many are revoked), so a
  // promotion granted or revoked between request and release fails the
  // release, and the executor under its lock, with content_changed. Reads
  // counts only, never validity.
  'services/actionIntents/effectDigest.ts': 'the effect pin of the Wisp-lane promotion intent (counts only)',
  // The operator revoke route, through promotions.ts.
  'routes/aiAgents.ts': 'the operator revoke (writes by promotion id)',
  // The merge revokes the survivor's promotions inside the merge transaction.
  'services/orgMergeCustomExecutors.ts': 'the merge executor (survivor revoke)',
  // Registries that name every org table: erasure order, merge policy, export.
  'services/tenantCascade.ts': 'registry: tenant erasure deletes the table by name',
  'services/orgMergeRegistry.ts': 'registry: the merge policy of the table',
  'services/tenantExportPolicyRegistry.ts': 'registry: the export classification of the table',
  // The trust report SHOWS the promotion (through readWispPromotion) and
  // hands the reading to nothing that decides an action.
  'services/wisp/trustReport.ts': 'the trust report (display only, through readWispPromotion)',
  // W03b ("What the canary measures", B30): the canary report SHOWS the
  // promotion evidence and counts late-failure revocations; display only.
  // W03b (plan D11, D12): the after-action report finds a late-failure
  // revocation by its audit action name to tell the person in a follow-up
  // post; it reads no promotion and allows nothing.
  'services/wisp/actionReports.ts': 'the after-action report (late-failure audit action name only)',
  'services/wisp/canaryReport.ts': 'the canary report (display only: promotion evidence, late-failure revocations)',
  // W03b (C10 acting line): the trust report's acting line names the agent a
  // promotion is bound to (the baseline agent kind constant); display only.
  'services/wisp/trustActing.ts': 'the trust report acting line (display only, the baseline agent kind)',
  // W03b (plan D3a, C11): the one eligibility function reads the promotion's
  // validity at use (readWispPromotion), at the decision and the last check.
  // This is the reader that lets a promotion arm unattended work, by design.
  'services/wisp/unattendedEligibility.ts': 'W03b unattended eligibility (promotion valid at use, through readWispPromotion)',
  // W03b (plan D7, B24; C12 "Late failure"): the Wisp lane's earning window
  // starts after the newest late_failure revocation of (org, op). Reads
  // max(revoked_at) only, never validity, and allows nothing.
  'services/wisp/wispCredit.ts': 'the earning cutoff (newest late_failure revocation time) and the "granted before the accepted failure" predicate',
  // W03b (plan D7, B24): the reaper's late-failure pass selects attempts whose
  // org still has an unrevoked promotion and no late_failure revocation since
  // the attempt ended, then revokes through promotions.ts. Existence only.
  'jobs/intentExpiryReaper.ts': 'the late-failure pass (an unrevoked promotion in force when the failure was accepted; revokes through promotions.ts)',
};

/** Allowed, but not required to match yet (added by a later task of this wave). */
const NOT_YET_PRESENT = new Set<string>();

const READ = /\bwisp_operation_promotions\b|\bwispOperationPromotions\b|from\s+['"](?:[^'"]*\/wisp\/promotions|\.\/promotions)['"]/;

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
  // The Drizzle schema defines the table and the barrel re-exports it.
  .filter(({ rel }) => !rel.startsWith('db/schema/'));

/** `from './promotions'` matches only inside services/wisp/; elsewhere the import names `wisp/promotions`. */
function isRead(rel: string, line: string): boolean {
  if (!isCode(line) || !READ.test(line)) return false;
  const bareImport = /from\s+['"]\.\/promotions['"]/.test(line);
  return !bareImport || rel.startsWith('services/wisp/');
}

describe('the readers of a Wisp promotion are listed (#12956 W03a, D1)', () => {
  const readers = new Set(FILES.filter(({ rel, lines }) => lines.some((line) => isRead(rel, line))).map(({ rel }) => rel));

  it('the scan read the source tree', () => {
    expect(FILES.length).toBeGreaterThan(500);
  });

  it('every file that reads the table or the record module is a listed reader', () => {
    expect([...readers].filter((file) => !(file in ALLOWED_READERS)).sort()).toEqual([]);
  });

  it('every listed reader still reads (no stale entry)', () => {
    const stale = Object.keys(ALLOWED_READERS).filter((file) => !NOT_YET_PRESENT.has(file) && !readers.has(file));
    expect(stale).toEqual([]);
  });
});
