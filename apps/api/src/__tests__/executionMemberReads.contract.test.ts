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
 * Every other file that selects `device_group_memberships`, with what it does
 * with the rows (#13824 A3a, completed in A3c #13950). The rule: a path that
 * selects devices to ACT on through a group (run, install, remove, change,
 * send to the device, suppress) reads the group's execution members through
 * the shared reader: admitted devices for a reviewed group, nobody for a
 * refused group, stored members for an ordinary group. A path that only shows,
 * counts, authorizes, maintains the rows themselves, or applies a restrict-only
 * or protective feature (CONFIG_POLICY_FEATURE_TRUST_TIER `protective`) may keep
 * the stored members, and is named here with why. None of them judges groups:
 * a file that judges reads through the shared reader. A new reader fails the
 * test until it moves to the reader or is named here.
 */
type StoredUse = 'shows' | 'protects' | 'maintains' | 'authorizes' | 'rules' | 'schema';
const STORED_MEMBER_READERS: Record<string, { use: StoredUse; why: string }> = {
  // The table itself, and the registries that name it.
  'db/schema/devices.ts': { use: 'schema', why: 'defines the table' },
  'services/deviceCascadeTables.ts': { use: 'schema', why: 'names the table in the device cascade list' },
  'services/orgMergeRegistry.ts': { use: 'schema', why: 'names the table in the org merge registry' },
  'services/tenantExportPolicyRegistry.ts': { use: 'schema', why: 'names the table in the tenant export policy' },
  'services/deviceInstallBoundary/classification.ts': { use: 'schema', why: 'names the table in the install-boundary classification' },
  'services/deviceInstallBoundary/orgMoveParity.ts': { use: 'schema', why: 'names the table in the org move parity list' },
  // Writing and evaluating the rows.
  'services/groupMembership.ts': { use: 'maintains', why: 'evaluates group rules and writes, pins and removes membership rows' },
  'services/deviceMembershipDiff.ts': { use: 'maintains', why: 'computes and applies a device\'s membership diff' },
  'services/partnerGroupEvaluation.ts': { use: 'maintains', why: 'reconciles a partner group\'s rows with its rule' },
  'jobs/decommissionedGroupMembershipReconcile.ts': { use: 'maintains', why: 'queues re-evaluation of groups holding decommissioned devices' },
  'services/deviceGroupDelete.ts': { use: 'maintains', why: 'deletes a group\'s rows and re-evaluates the devices it held' },
  'services/deviceGroupSave.ts': { use: 'maintains', why: 'counts and rewrites a group\'s rows on save' },
  'services/deviceOrgMove/moveDeviceOrgInTransaction.ts': { use: 'maintains', why: 'removes a moving device\'s rows' },
  'services/tenantCascade.ts': { use: 'maintains', why: 'deletes rows with their tenant' },
  'services/filterEngine.ts': { use: 'rules', why: 'compiles a rule\'s group condition; an execution path that takes a filter naming a group has it judged first (`deploymentTargetResolver.ts`)' },
  'routes/groups.ts': { use: 'shows', why: 'lists and counts a group\'s members for the group views, and checks a row before a pin or removal' },
  'services/fleetDesign/apply.ts': { use: 'maintains', why: 'sets the members of the static group a fleet design owns' },
  'services/fleetDesign/rollback.ts': { use: 'maintains', why: 'restores the members of the static group a fleet design owns' },
  'services/fleetDesign/preview.ts': { use: 'shows', why: 'shows how a fleet design apply changes the members of its own static group' },
  'services/fleetDesign/applyTargets.ts': { use: 'shows', why: 'fingerprints the members a fleet design apply was previewed with, to refuse a stale apply' },
  'services/fleetDesign/drift.ts': { use: 'shows', why: 'counts assigned devices for a drift report; runs nothing' },
  'services/monitors/monitorCoverage.ts': { use: 'shows', why: 'looks for a device that a monitor or an alert rule could reach, to say on the Alerts page whether an organization is watched; runs nothing' },
  // Leaving devices out.
  'services/patchRunPolicy.ts': { use: 'protects', why: 'leaves out of a made-up patch run the devices that joined a group since the missed time; it only removes devices the scheduler already resolved' },
  // Showing and counting.
  'routes/devices/core.ts': { use: 'shows', why: 'filters the device list by group and lists a device\'s groups' },
  'services/deviceListQuery/groups.ts': { use: 'shows', why: 'filters device list queries by group' },
  'services/deviceListQuery/projections/admission.ts': { use: 'shows', why: 'shows each listed device\'s state in a reviewed group\'s review list; the decisions go through services/groupAdmissions.ts' },
  'services/siteAppliedPolicies.ts': { use: 'shows', why: 'counts a site\'s devices in each group that carries a configuration policy, for the site record\'s Policies tab' },
  'routes/partnerApi/devices.ts': { use: 'shows', why: 'lists each device\'s groups in the partner API device list' },
  'routes/analytics.ts': { use: 'shows', why: 'measures an SLA definition over a group\'s devices for a report' },
  'routes/monitorDefinitions.ts': { use: 'shows', why: 'lists the devices a monitor\'s policies are assigned to, for the monitor view' },
  'services/maintenanceWindowProjection.ts': { use: 'shows', why: 'projects the next maintenance window for display' },
  'services/aiToolsFleet.ts': { use: 'shows', why: 'manage_groups shows a group with its stored members (its execution summary labels a reviewed group\'s count), and checks the caller may change each member it adds or removes' },
  'services/aiAgents/designEvidence.ts': { use: 'shows', why: 'gathers group names as evidence for a design write-up' },
  'services/contacts/responsibilities.ts': { use: 'shows', why: 'finds the contacts responsible for a device through its groups' },
  'services/monitors/conversion/convert.ts': { use: 'shows', why: 'previews what converting legacy alert rules to monitors changes per device' },
  'services/monitors/conversion/legacyBaseline.ts': { use: 'shows', why: 'reads the legacy alerting baseline a conversion is compared against' },
  'services/contractEstimateSql.ts': { use: 'shows', why: 'counts a group\'s billable devices for the contract estimates the contract list sorts by and adds up; runs nothing' },
  // Authorizing.
  'services/configPolicyCodeAuthoring.ts': { use: 'authorizes', why: 'checks which assignments a policy being authored could take over' },
  // Protective features and detection.
  'services/deviceHierarchy.ts': { use: 'protects', why: 'loads the stored groups the protective heartbeat resolvers match on; the execution-gated ones judge them (`executionGatedAssignments.ts`)' },
  'jobs/peripheralJobs.ts': { use: 'protects', why: 'which devices to re-push peripheral policy to: every stored member, since a group\'s rule can still make the rule of a member that does not run in the group stricter; each push resolves the device\'s own policy (peripheralEffectivePolicy.ts)' },
  'services/oemUpdates/resolver.ts': { use: 'protects', why: 'oem_updates is protective; its maintenance gate reads the execution-gated maintenance answer' },
  'services/oemUpdates/policySideStore.ts': { use: 'protects', why: 'oem_updates is protective: the per-device policy side row from its stored groups' },
  'services/timeSync/settings.ts': { use: 'protects', why: 'time_sync is protective' },
  'services/workloads/settings.ts': { use: 'protects', why: 'workload_inventory is protective (read-only enumeration)' },
  'services/warrantyPolicyResolution.ts': { use: 'protects', why: 'warranty is protective (informational alerts)' },
  'services/alertService.ts': { use: 'protects', why: 'chooses which alert rules evaluate a device: detection; a monitor that acts is resolved through monitorResolver.ts, and an automation the alert starts acts only on the rule group\'s execution members (alertRuleGroupReach.ts)' },
  'jobs/backupSlaWorker.ts': { use: 'protects', why: 'measures backup SLA compliance over a group\'s devices: detection' },
  'services/backupHealthReadModel.ts': { use: 'protects', why: 'finds the backup SLA configs that target a seeding device, to grade its seed as overdue: detection, the same targeting as backupSlaWorker.ts' },
};

/**
 * Readers that act on a group's devices and read through the shared reader
 * since #13950, each with the call it reads through. None of them selects
 * memberships itself.
 */
const ACTING_READERS: Record<string, RegExp> = {
  'routes/endpointMessages/resolveTargets.ts': /\breadExecutionGroupMembers\s*\(/,
  'services/monitors/monitorResolver.ts': /\bkeepExecutionGroupAssignments\s*\(/,
  'services/helperSettings.ts': /\bexecutionCandidatesWithLink\s*\(/,
  'routes/agents/helpers.ts': /\bexecutionCandidatesWithLink\s*\(/,
  'services/aiAgents/runResourceScope.ts': /\bexecutionGroupsAmong\s*\(/,
  'services/aiAgents/runService.ts': /\bexecutionGroupsAmong\s*\(/,
  'services/aiAgents/ticketWorkAdmission.ts': /\bexecutionGroupsAmong\s*\(/,
  'services/executionGatedAssignments.ts': /\bexecutionGroupsForDevice\s*\(/,
  'services/softwarePolicyRemediationPreview.ts': /\bresolveSoftwarePolicyCoverage\s*\(/,
  'services/alertRuleGroupReach.ts': /\bexecutionGroupsForDevice\s*\(/,
};

/**
 * Readers that apply a group's rule in full where the device executes in the
 * group and only as a restriction where it does not (#14050): they read the
 * device's stored groups through the shared reader and judge the ones that
 * carry a rule. None of them selects memberships itself.
 */
const MIXED_READERS: Record<string, { stored: RegExp; judged: RegExp; why: string }> = {
  'services/peripheralEffectivePolicy.ts': {
    stored: /\bstoredGroupIdsForDevice\s*\(/,
    judged: /\bexecutionGroupsForDevice\s*\(/,
    why: 'a group\'s peripheral rule applies in full where the device runs in the group, and otherwise only per device class where it is at least as strict as the rule without the group (peripheralStrictness.ts)',
  },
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

  it('every file that selects device_group_memberships is the shared reader, a named judge, or a classified stored reader', () => {
    const readers = files.filter((path) => SELECTS_MEMBERSHIPS.test(code(path))).map(rel).sort();
    const named = ['services/executionGroupMemberRows.ts', ...Object.keys(ALLOWED), ...Object.keys(STORED_MEMBER_READERS)].sort();
    expect(readers, 'an unclassified reader: read through the shared reader if it acts, or name it with why').toEqual(named);
  });

  it('the readers that act read through the shared reader and select no memberships themselves', () => {
    for (const [path, call] of Object.entries(ACTING_READERS)) {
      const source = code(join(apiSrc, path));
      expect(call.test(source), `${path} reads through the shared reader`).toBe(true);
      expect(SELECTS_MEMBERSHIPS.test(source), `${path} selects no memberships`).toBe(false);
    }
  });

  it('the mixed readers read stored groups and judge them through the shared reader, selecting no memberships themselves', () => {
    for (const [path, { stored, judged }] of Object.entries(MIXED_READERS)) {
      const source = code(join(apiSrc, path));
      expect(stored.test(source), `${path} reads the device's stored groups through the shared reader`).toBe(true);
      expect(judged.test(source), `${path} judges them through the shared reader`).toBe(true);
      expect(SELECTS_MEMBERSHIPS.test(source), `${path} selects no memberships`).toBe(false);
      expect(path in STORED_MEMBER_READERS, `${path} is not also a stored-member reader`).toBe(false);
    }
  });

  it('the classified stored-member readers still select memberships and judge nothing', () => {
    for (const path of Object.keys(STORED_MEMBER_READERS)) {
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
    // The batch delegates to the chunk resolver, which must keep asking for the execution-safe groups.
    const batch = functionBody(resolver, 'resolveSoftwarePolicyWinnersForDevices');
    expect(countCalls(batch, 'resolveFeatureLinkWinnerChunk')).toBe(1);
    expect(batch).toContain("{ groups: 'executionSafe', scan }");
    expect(countCalls(functionBody(resolver, 'resolveFeatureLinkWinnerChunk'), 'executionGroupsForDevices')).toBe(1);
    expect(countCalls(functionBody(resolver, 'resolveAutomationsForDevicesWithPolicy'), 'resolveAutomationWinnerChunk')).toBe(1);
    expect(countCalls(functionBody(resolver, 'resolveAutomationWinnerChunk'), 'executionGroupsForDevices')).toBe(1);
  });
});
