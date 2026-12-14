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
const JUDGES = /\b(resolveExecutionSafeGroupIds|judgeGroupGraph|judgeExecutionTargetGroups|readExecutionGroupMembers|readProtectiveGroupMembers|reviewableGroupIds|groupExecutionKinds|judgeGroupExecution|executionGroupsForDevices?|judgePartnerGroupTargets|judgeFleetFilterGroups?|resolveDeploymentTargets(WithWarnings)?)\s*\(/;

/** Selects from `device_group_memberships`: a query builder source or join, a table in an `sql` template, or raw SQL. */
const SELECTS_MEMBERSHIPS = /(\.(from|innerJoin|leftJoin|rightJoin|fullJoin)\(\s*(\w+\.)?deviceGroupMemberships\b|\$\{deviceGroupMemberships\}|\bdevice_group_memberships\b)/;

/** Files that judge groups and still select memberships, each with why. */
const ALLOWED: Record<string, string> = {
  // The judge: its member check (are a group's members the ones its rules explain?) is the judgement itself.
  'services/executionTargetGating.ts': 'the judge reads members to decide the verdict; it runs nothing',
  // What a feature does with a group, for a picker, the group list and the assistant (C1): counts for display.
  'services/groupExecutionSummary.ts': 'counts stored members and admissions for display; runs nothing',
  // A reviewed group's review list and a person's decisions (C6): which devices the group holds,
  // and whether the device a person admits is a current member.
  'services/groupAdmissions.ts': 'lists and decides admissions of current members; runs nothing',
  // Flows keep the live rule predicate for an ordinary group (C5, spec deviation 6): pins and
  // hand-added static members are part of the compiled definition; a reviewed root reads its
  // admitted devices through the shared reader.
  'services/flows/fleetFilterGroupGate.ts': 'compiles the live rule predicate of an ordinary group (pins and hand-adds included)',
};

/**
 * Files that select stored members and judge nothing, classified when reviewed
 * groups started running (#13824 A3a): none of them runs anything on a group's
 * devices, so they keep reading stored members. Named so a later change is seen.
 * (`services/securityScanSweepTargets.ts`, which queues scans on a group's
 * devices, reads them through the shared reader's protective form instead.)
 */
const CLASSIFIED_STORED_READERS: Record<string, string> = {
  // manage_groups: shows a group with its stored members (its execution summary labels a
  // reviewed group's count), and checks the caller may change each member it adds or removes.
  'services/aiToolsFleet.ts': 'displays stored members and checks membership writes; runs nothing',
  // A fleet design's drift report counts the devices its assignments reach.
  'services/fleetDesign/drift.ts': 'counts assigned devices for a drift report; runs nothing',
};

/** Callers of the judge that read no members at all: they only word warnings. Named so a later change is seen. */
const WARNINGS_ONLY = [
  'services/automationRuntimeConditionGroups.ts',
  'services/configPolicyGroupGating.ts',
];

/**
 * The two ways a config-policy assignment row expands to devices
 * (`featureConfigResolver.ts`, #13824 A3a). A feature that installs, removes,
 * runs or changes something on the device expands through the capability
 * variant (the shared reader: a reviewed group's admitted devices); a feature
 * that only restricts, scans or shows keeps every stored member through the
 * protective variant. Each call site is named here with why, per file, so a
 * new caller has to choose and say so.
 */
const PROTECTIVE_EXPANSION_CALLS: Record<string, { calls: number; why: string }> = {
  'services/featureConfigResolver.ts': { calls: 1, why: 'security-scan scheduling (resolveAllSecurityScanScheduledDevices): scans only detect' },
  'services/peripheralLinkReconcileTrigger.ts': { calls: 2, why: 'which devices to re-push peripheral policy to: peripheral control restricts only, and the push resolves each device\'s policy itself' },
  'services/wakeStatusPanel.ts': { calls: 1, why: 'the wake status panel lists candidates for display; wake_on_lan is protective' },
};
const CAPABILITY_EXPANSION_CALLS: Record<string, { calls: number; why: string }> = {
  'services/featureConfigResolver.ts': { calls: 2, why: 'software policy device sets (resolveSoftwarePolicyCoverage) and the software policies generated from a security_agents link (resolveCandidateDeviceIdsForConfigPolicies): both install and remove software' },
};
/** Execution-gated winners in the resolver: each ranks candidates over the device's execution groups. */
const EXECUTION_GATED_WINNERS = ['resolveSoftwarePolicyWinnerForDevice', 'resolveMaintenanceConfigForDevice'];

/** The source of one top-level function of `source`, up to the next top-level declaration. */
function functionBody(source: string, name: string): string {
  const start = source.indexOf(`export async function ${name}(`) >= 0
    ? source.indexOf(`export async function ${name}(`)
    : source.indexOf(`async function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  const rest = source.slice(start + 1);
  const next = rest.search(/\n(export |async function |function |const |type |interface )/);
  return next < 0 ? rest : rest.slice(0, next);
}

const countCalls = (source: string, fn: string) => (source.match(new RegExp(`\\b${fn}\\s*\\(`, 'g')) ?? []).length;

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

  it('the classified stored-member readers still select memberships and judge nothing', () => {
    for (const path of Object.keys(CLASSIFIED_STORED_READERS)) {
      const source = code(join(apiSrc, path));
      expect(SELECTS_MEMBERSHIPS.test(source), `${path} selects memberships`).toBe(true);
      expect(JUDGES.test(source), `${path} judges no groups (a judging file reads through the shared reader)`).toBe(false);
    }
    const sweep = code(join(apiSrc, 'services/securityScanSweepTargets.ts'));
    expect(sweep).toMatch(/\breadProtectiveGroupMembers\s*\(/);
    expect(SELECTS_MEMBERSHIPS.test(sweep)).toBe(false);
  });

  it('the shared reader reads members only through its row module', () => {
    const reader = code(join(apiSrc, 'services/executionGroupMembers.ts'));
    expect(SELECTS_MEMBERSHIPS.test(reader)).toBe(false);
    expect(SELECTS_MEMBERSHIPS.test(code(join(apiSrc, 'services/executionGroupMemberRows.ts')))).toBe(true);
  });

  it('the judge pattern catches the judge, the reader and their wrappers, not a definition', () => {
    for (const call of [
      'resolveExecutionSafeGroupIds(ids, opts)', 'judgeGroupGraph(ids, reads)', 'readExecutionGroupMembers([id], { scan })',
      'readProtectiveGroupMembers([id], { judge })', 'reviewableGroupIds([id])', 'groupExecutionKinds([id])', 'judgeGroupExecution(ids)', 'executionGroupsForDevice(id, o)', 'executionGroupsForDevices(ids, o)',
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
  it('every config-policy assignment expansion names its variant, and the old undivided name is gone', () => {
    const tally = (fn: string) => Object.fromEntries(files
      .map((path) => [rel(path), countCalls(code(path), fn)] as const)
      .filter(([, n]) => n > 0)
      .map(([path, n]) => [path, n]));
    const definitions = { 'services/featureConfigResolver.ts': 1 };
    const minusDefinition = (counts: Record<string, number>) => Object.fromEntries(Object.entries(counts)
      .map(([path, n]) => [path, n - ((definitions as Record<string, number>)[path] ?? 0)] as const)
      .filter(([, n]) => n > 0));
    expect(minusDefinition(tally('resolveAssignmentDeviceIdsForProtection')))
      .toEqual(Object.fromEntries(Object.entries(PROTECTIVE_EXPANSION_CALLS).map(([path, { calls }]) => [path, calls])));
    expect(minusDefinition(tally('resolveAssignmentDeviceIdsForCapability')))
      .toEqual(Object.fromEntries(Object.entries(CAPABILITY_EXPANSION_CALLS).map(([path, { calls }]) => [path, calls])));
    expect(tally('resolveAssignmentDeviceIds')).toEqual({});
  });

  it('the software policy device sets expand through the capability variant, and the execution-gated winners read execution groups', () => {
    const resolver = code(join(apiSrc, 'services/featureConfigResolver.ts'));
    for (const name of ['resolveSoftwarePolicyCoverage', 'resolveCandidateDeviceIdsForConfigPolicies']) {
      const body = functionBody(resolver, name);
      expect(countCalls(body, 'resolveAssignmentDeviceIdsForCapability'), `${name} expands for capability`).toBeGreaterThan(0);
      expect(countCalls(body, 'resolveAssignmentDeviceIdsForProtection'), `${name} does not expand stored members`).toBe(0);
    }
    expect(countCalls(functionBody(resolver, 'resolveAllSecurityScanScheduledDevices'), 'resolveAssignmentDeviceIdsForProtection')).toBe(1);
    for (const name of EXECUTION_GATED_WINNERS) {
      const body = functionBody(resolver, name);
      expect(countCalls(body, 'executionGatedHierarchy'), `${name} reads the execution-gated hierarchy`).toBe(1);
      expect(countCalls(body, 'keepExecutionGroupRows'), `${name} keeps only execution-group rows`).toBe(1);
    }
    expect(countCalls(functionBody(resolver, 'resolveSoftwarePolicyWinnersForDevices'), 'executionGroupsForDevices')).toBe(1);
  });
});
