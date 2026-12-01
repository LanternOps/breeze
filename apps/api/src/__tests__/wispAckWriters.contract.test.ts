/**
 * Contract (#12956 W02, R9; plan D8): the only writer of a Wisp
 * acknowledgement (`action_intents.wisp_ack_at`, `wisp_ack_by_user_id`,
 * `wisp_ack_reason`) is `services/wisp/operationSuspension.ts`.
 *
 * Acknowledging an adverse attempt lifts the suspension of an operation for
 * the whole org, so it must happen only where the attempts the person was
 * shown are re-checked under the per-operation lock: `acknowledgeWispAttempts`.
 * The lifecycle trigger already refuses a write by anyone but the session's
 * user, outside system scope, on an adverse row; it cannot tell whether the
 * person was shown the attempt. This scan keeps a second writer from
 * appearing that skips that check.
 *
 *  - What it collects: object keys naming an acknowledgement column
 *    (`wispAckAt: …`, `wispAckByUserId: …`, `wispAckReason: …`) whose value is
 *    not a column reference (`actionIntents.…`, a select list), and raw SQL
 *    that sets one (`SET … wisp_ack_… =`), in every non-test file of
 *    apps/api/src except the Drizzle schema.
 *  - When it fails: such a site sits in another file; the writer has no site
 *    left (stale); the writer does not take the per-operation advisory lock
 *    before its write; or the writer escalates to system scope (the trigger
 *    refuses an acknowledgement from system scope, and the request scope is
 *    what names the person).
 *
 * Known residual: a write through a spread object built elsewhere is not seen.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const WRITER = 'services/wisp/operationSuspension.ts';

const KEY_WRITE = /\bwispAck(At|ByUserId|Reason)\s*:(?!\s*actionIntents\.)/;
const RAW_WRITE = /\bSET\b[^;]*\bwisp_ack_(at|by_user_id|reason)\s*=/i;
/** The raw SET may sit on the line before its first column. */
const RAW_COLUMN_WRITE = /^\s*,?\s*wisp_ack_(at|by_user_id|reason)\s*=/i;
const OPERATION_LOCK = /pg_advisory_xact_lock\(hashtextextended\(\$\{wispOperationLockKey\(/;
const SYSTEM_SCOPE = /\bwithSystemDbAccessContext\b|\bSYSTEM_DB_ACCESS_CONTEXT\b|\bsystemDbAccessContext\(|breeze\.scope/;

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

function isWriteLine(line: string): boolean {
  return isCode(line) && (KEY_WRITE.test(line) || RAW_WRITE.test(line) || RAW_COLUMN_WRITE.test(line));
}

function writeSites(): Map<string, number> {
  const sites = new Map<string, number>();
  for (const file of sourceFiles(SRC_ROOT)) {
    const rel = relative(SRC_ROOT, file).split(sep).join('/');
    if (rel.startsWith('db/schema/')) continue;
    const count = readFileSync(file, 'utf8').split('\n').filter(isWriteLine).length;
    if (count > 0) sites.set(rel, count);
  }
  return sites;
}

describe('the Wisp acknowledgement has one writer (#12956 W02, R9)', () => {
  const sites = writeSites();
  const writerLines = readFileSync(resolve(SRC_ROOT, WRITER), 'utf8').split('\n');

  it('every acknowledgement write site is in services/wisp/operationSuspension.ts', () => {
    expect([...sites.keys()].filter((file) => file !== WRITER).sort()).toEqual([]);
  });

  it('the writer still writes (no stale entry)', () => {
    expect(sites.get(WRITER) ?? 0).toBeGreaterThan(0);
  });

  it('the writer takes the per-operation lock before its first write', () => {
    const write = writerLines.findIndex(isWriteLine);
    const lock = writerLines.findIndex((line) => isCode(line) && OPERATION_LOCK.test(line));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(lock).toBeLessThan(write);
  });

  it('the writer never escalates to system scope', () => {
    expect(writerLines.filter((line) => isCode(line) && SYSTEM_SCOPE.test(line))).toEqual([]);
  });
});
