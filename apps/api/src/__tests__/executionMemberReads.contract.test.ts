/**
 * Execution paths read group members through one shared reader (#13824,
 * contract C5): `services/executionGroupMembers.ts` judges the groups and
 * reads their members in one call, so a reviewed group runs on its admitted
 * devices and an ordinary group on its stored members, the same way on every
 * path. A file that judges groups as execution targets therefore does not
 * also select `device_group_memberships` itself. The files that do are named
 * below with the reason.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const apiSrc = join(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = join(apiSrc, '..', '..', '..');

function productionFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === '__tests__' || entry.name === 'testUtils' || entry.name === 'node_modules') return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return productionFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

/** Source without comments, so a file that only mentions a name in prose is not counted. */
function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

const code = (path: string) => withoutComments(readFileSync(path, 'utf8'));

// Every API source file and the first-party extensions, as `groupTargetJudging.contract.test.ts` scans.
const files = [...productionFiles(apiSrc), ...productionFiles(join(repoRoot, 'ee'))];
const rel = (path: string) => relative(apiSrc, path);

/** Judges device groups as execution targets: the judge itself, the shared reader that calls it, or a wrapper of either. */
const JUDGES = /\b(resolveExecutionSafeGroupIds|judgeGroupGraph|judgeExecutionTargetGroups|readExecutionGroupMembers|readProtectiveGroupMembers|reviewableGroupIds|groupExecutionKinds|executionGroupsForDevices?|judgePartnerGroupTargets|judgeFleetFilterGroups?|resolveDeploymentTargets(WithWarnings)?)\s*\(/;

/** Selects from `device_group_memberships`: a query builder source or join, a table in an `sql` template, or raw SQL. */
const SELECTS_MEMBERSHIPS = /(\.(from|innerJoin|leftJoin|rightJoin|fullJoin)\(\s*(\w+\.)?deviceGroupMemberships\b|\$\{deviceGroupMemberships\}|\bdevice_group_memberships\b)/;

/** Files that judge groups and still select memberships, each with why. */
const ALLOWED: Record<string, string> = {
  // The judge: its member check (are a group's members the ones its rules explain?) is the judgement itself.
  'services/executionTargetGating.ts': 'the judge reads members to decide the verdict; it runs nothing',
  // The verdict endpoint for target pickers (POST /groups/execution-verdicts): counts stored members for display.
  'routes/groupsExecution.ts': 'counts stored members for a picker; runs nothing',
  // A reviewed group's review list and a person's decisions (C6): which devices the group holds,
  // and whether the device a person admits is a current member.
  'services/groupAdmissions.ts': 'lists and decides admissions of current members; runs nothing',
  // Flows keep the live rule predicate for an ordinary group (C5, spec deviation 6): pins and
  // hand-added static members are part of the compiled definition; a reviewed root reads its
  // admitted devices through the shared reader.
  'services/flows/fleetFilterGroupGate.ts': 'compiles the live rule predicate of an ordinary group (pins and hand-adds included)',
};

/** Callers of the judge that read no members at all: they only word warnings. Named so a later change is seen. */
const WARNINGS_ONLY = [
  'services/automationRuntimeConditionGroups.ts',
  'services/configPolicyGroupGating.ts',
];

describe('execution member reads', () => {
  it('scans the API sources', () => {
    expect(files.map(rel)).toContain('services/executionGroupMembers.ts');
    expect(files.map(rel)).toContain('jobs/automationWorker.ts');
  });

  it('no file that judges groups as execution targets selects device_group_memberships, except those named with a reason', () => {
    const offenders = files
      .filter((path) => {
        const source = code(path);
        return JUDGES.test(source) && SELECTS_MEMBERSHIPS.test(source);
      })
      .map(rel)
      .sort();
    expect(offenders).toEqual(Object.keys(ALLOWED).sort());
  });

  it('the files that judge groups only for warnings read no members', () => {
    for (const path of WARNINGS_ONLY) {
      const source = code(join(apiSrc, path));
      expect(JUDGES.test(source), `${path} judges groups`).toBe(true);
      expect(SELECTS_MEMBERSHIPS.test(source), `${path} selects no members`).toBe(false);
    }
  });

  it('the shared reader reads members only through its row module', () => {
    const reader = code(join(apiSrc, 'services/executionGroupMembers.ts'));
    expect(SELECTS_MEMBERSHIPS.test(reader)).toBe(false);
    expect(SELECTS_MEMBERSHIPS.test(code(join(apiSrc, 'services/executionGroupMemberRows.ts')))).toBe(true);
  });

  it('the judge pattern catches the judge, the reader and their wrappers, not a definition', () => {
    for (const call of [
      'resolveExecutionSafeGroupIds(ids, opts)', 'judgeGroupGraph(ids, reads)', 'readExecutionGroupMembers([id], { scan })',
      'readProtectiveGroupMembers([id], { judge })', 'reviewableGroupIds([id])', 'groupExecutionKinds([id])', 'executionGroupsForDevice(id, o)', 'executionGroupsForDevices(ids, o)',
      'judgePartnerGroupTargets(p, ids)', 'judgeFleetFilterGroups(org, ids, reads)', 'judgeFleetFilterGroup(org, id, reads)',
      'resolveDeploymentTargetsWithWarnings({ orgId })', 'resolveDeploymentTargets({ orgId })',
    ]) expect(JUDGES.test(call), call).toBe(true);
    expect(JUDGES.test('import { resolveExecutionSafeGroupIds } from "./executionTargetGating"')).toBe(false);
  });

  it('the pattern catches each way a file selects memberships', () => {
    expect(SELECTS_MEMBERSHIPS.test('db.select().from(deviceGroupMemberships)')).toBe(true);
    expect(SELECTS_MEMBERSHIPS.test('.innerJoin(deviceGroupMemberships, eq(a, b))')).toBe(true);
    expect(SELECTS_MEMBERSHIPS.test('db.select().from(schema.deviceGroupMemberships)')).toBe(true);
    expect(SELECTS_MEMBERSHIPS.test('sql`EXISTS (SELECT 1 FROM ${deviceGroupMemberships} WHERE x)`')).toBe(true);
    expect(SELECTS_MEMBERSHIPS.test("sql`SELECT device_id FROM device_group_memberships`")).toBe(true);
    expect(SELECTS_MEMBERSHIPS.test('import { deviceGroupMemberships } from "../db/schema"')).toBe(false);
    expect(withoutComments('// reads device_group_memberships\n/* and device_group_memberships */ const a = 1;')).not.toMatch(SELECTS_MEMBERSHIPS);
  });
});
