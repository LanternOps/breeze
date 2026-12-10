/**
 * #13430 item 5 — every `devices.status` writer must request group re-evaluation.
 *
 * Dynamic group membership filters on status, so a write that changes it and
 * never asks for re-evaluation leaves groups stale until the next full sweep.
 * Writers call `requestStatusTransitionReevaluation` (status transitions) or
 * `requestDeviceGroupReevaluation*` (lifecycle moves) from
 * `jobs/deviceGroupJobs.ts`. A file that writes `devices` with a `status` key,
 * or with an opaque set object, must reference one of them or be listed below
 * with the reason it does not.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = join(dirname(fileURLToPath(import.meta.url)), '..');

function productionFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === '__tests__' || entry.name === 'testUtils') return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return productionFiles(path);
    return entry.name.endsWith('.ts') && !/\.(test|spec)\.ts$/.test(entry.name) ? [path] : [];
  });
}

/** Writers that do not request re-evaluation, and why. The answer for a new writer is a call, not an entry. */
const EXEMPT_WRITERS: Record<string, string> = {
  'services/agentOwnDeviceRow.ts': 'generic own-row update helper; each caller requests re-evaluation for its own status change',
  'services/quickSupportEnd.ts': 'known gap (#13430): support-session end decommissions without re-evaluation',
  'routes/agents/enrollmentDeployKey.ts': 'known gap (#13430): deploy-key re-enroll of a parked row sets status without re-evaluation',
};

const REEVALUATION = /\brequest(?:StatusTransitionReevaluation|DeviceGroupReevaluation\w*)\b/;

/** Line comments and block comments, so a comment that mentions a write does not count. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

/** The argument of every `.update(devices).set(…)`, with nested parentheses balanced. */
function deviceSetArgs(source: string): string[] {
  const args: string[] = [];
  for (const match of source.matchAll(/\.update\s*\(\s*(?:\w+\.)?devices\s*\)\s*\.set\s*\(/g)) {
    let depth = 1;
    let end = match.index! + match[0].length;
    while (depth && end < source.length) depth += ({ '(': 1, ')': -1 } as Record<string, number>)[source[end++]!] ?? 0;
    args.push(source.slice(match.index! + match[0].length, end - 1).trim());
  }
  return args;
}

/** A literal set object with a `status` key, or an opaque one (a variable or call) that may carry it. */
function writesDeviceStatus(source: string): boolean {
  return deviceSetArgs(stripComments(source)).some((arg) => !arg.startsWith('{') || /(^|[{,\s])status\s*:/.test(arg));
}

const statusWriters = () => productionFiles(src)
  .filter((path) => writesDeviceStatus(readFileSync(path, 'utf8')))
  .map((path) => relative(src, path).split('\\').join('/'))
  .sort();

describe('devices.status writer contract', () => {
  it('every devices.status writer requests group re-evaluation or is listed with a reason', () => {
    const unexpected = statusWriters().filter((path) => {
      if (path in EXEMPT_WRITERS) return false;
      return !REEVALUATION.test(stripComments(readFileSync(join(src, path), 'utf8')));
    });
    expect(
      unexpected,
      'These files write devices.status without requesting re-evaluation, so dynamic groups go stale. '
        + 'Call requestStatusTransitionReevaluation (jobs/deviceGroupJobs.ts) after the write commits.',
    ).toEqual([]);
  });

  it('has no stale exemptions (a listed file that no longer writes status must be removed)', () => {
    const writers = new Set(statusWriters());
    expect(Object.keys(EXEMPT_WRITERS).filter((path) => !writers.has(path))).toEqual([]);
  });

  it('detects status writes and ignores other device updates', () => {
    expect(writesDeviceStatus("await db.update(devices).set({ status: 'offline' }).where(x);")).toBe(true);
    expect(writesDeviceStatus("await tx.update(schema.devices).set({\n  updatedAt: now(),\n  status: 'online',\n});")).toBe(true);
    expect(writesDeviceStatus('await tx.update(devices).set(updates).where(x);')).toBe(true);
    expect(writesDeviceStatus('await tx.update(devices).set(buildSet({ a: 1 })).where(x);')).toBe(true);
    expect(writesDeviceStatus('await db.update(devices).set({ lastSeenAt: now(), statusReason: null });')).toBe(false);
    expect(writesDeviceStatus("await db.update(alerts).set({ status: 'resolved' });")).toBe(false);
    expect(writesDeviceStatus("// db.update(devices).set({ status: 'offline' })\nconst x = 1;")).toBe(false);
  });
});
