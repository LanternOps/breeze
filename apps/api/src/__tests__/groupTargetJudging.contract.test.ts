/**
 * Device group targets are judged in one place: `services/deviceGroupTargetJudge.ts`,
 * which reads a group's current rules and follows the groups they reference.
 * A group's stored field list alone does not decide whether it may select
 * execution targets, so no production file may classify groups from that
 * list on its own.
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

const files = [...productionFiles(apiSrc), ...productionFiles(join(repoRoot, 'ee'))];
const rel = (path: string) => relative(repoRoot, path);
const filesMatching = (pattern: RegExp) => files.filter((path) => pattern.test(readFileSync(path, 'utf8'))).map(rel).sort();

/**
 * The member scope named in each call's arguments, in source order: calls of
 * the judge, and of the shared member reader (`executionGroupMembers.ts`),
 * which judges before it reads. `readExecutionGroupMembers` and
 * `readProtectiveGroupMembers` always judge whole groups.
 */
function judgeCallScopes(source: string): string[] {
  const scopes: string[] = [];
  const call = /(?<!function )\b(resolveExecutionSafeGroupIds|executionGroupsForDevices?|readExecutionGroupMembers|readProtectiveGroupMembers)\s*\(/g;
  for (let match = call.exec(source); match; match = call.exec(source)) {
    let depth = 1;
    let end = call.lastIndex;
    while (depth > 0 && end < source.length) {
      const ch = source[end++];
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
    }
    const args = source.slice(call.lastIndex, end);
    const scope = /scope:\s*'(device|group)'/.exec(args)?.[1] ?? (match[1] === 'readExecutionGroupMembers' || match[1] === 'readProtectiveGroupMembers' ? 'group' : 'unstated');
    scopes.push(scope !== 'unstated' && /\bscan\b/.test(args) ? `${scope}+scan` : scope);
  }
  return scopes;
}

describe('device group target judging', () => {
  it('each caller states the member scope it judges with: one device, a whole group, or either with a scan', () => {
    const byFile = Object.fromEntries(files
      // The reader itself: its single-device form passes its caller's options on.
      .filter((path) => rel(path) !== 'apps/api/src/services/executionGroupMembers.ts')
      .map((path) => [rel(path), judgeCallScopes(readFileSync(path, 'utf8'))] as const)
      .filter(([, scopes]) => scopes.length > 0));
    expect(byFile).toEqual({
      // One device: only that device's membership rows are read (through the shared member reader).
      'apps/api/src/services/helperPermissions.ts': ['device'],
      // One device, with the whole-group reads behind an exclusion kept for a caller's scan.
      'apps/api/src/services/maintenanceService.ts': ['device+scan'],
      'apps/api/src/services/configurationPolicy.ts': ['device'],
      // featureConfigResolver, in file order: the automation winner, per device and in
      // bulk (group+scan, group+scan); an execution-gated
      // winner's candidate groups, per device for a maintenance window (device) and whole for a
      // software policy (group); the capability expansion of a group assignment (group+scan);
      // security agents per device (device); the chunk resolver that the software-policy and
      // security-agent batches share (group+scan); containment permits (device).
      'apps/api/src/services/featureConfigResolver.ts': ['group+scan', 'group+scan', 'device', 'group', 'group+scan', 'device', 'group+scan', 'device'],
      // Whole groups, read once per scan of many devices or assignments.
      'apps/api/src/jobs/automationWorker.ts': ['group+scan'],
      'apps/api/src/services/policyEvaluationService.ts': ['group', 'group', 'group+scan'],
      // The device record's groups (#14588): one device, judged as a job aimed at each group is.
      'apps/api/src/services/deviceGroupStanding.ts': ['group'],
      // Capability ('exclude') and protective ('resolve') expansion of one assignment.
      'apps/api/src/services/configPolicyAssignmentDevices.ts': ['group+scan', 'group+scan'],
      // Whole groups, for an action on all their members; then (#14069) the reached devices'
      // standing in the groups a peripheral_control row comes through, judged whole, one scan.
      'apps/api/src/services/configPolicyPrecedence.ts': ['group', 'group+scan'],
      'apps/api/src/services/configPolicyGroupGating.ts': ['group'],
      // The groups an inline filter names; then a groups target, with the scan of a caller that
      // also words the verdicts (a script run's preview).
      'apps/api/src/services/deploymentTargetResolver.ts': ['group', 'group+scan'],
      // The save-time rule for a standalone automation's or a deployment's groups target.
      'apps/api/src/services/groupTargetSaveRule.ts': ['group'],
      // A standalone automation's run without a device: whether reviewed groups are the reason.
      'apps/api/src/services/automationRuntime.ts': ['group'],
      // The groups an automation's or a flow step's condition array names.
      'apps/api/src/services/automationRuntimeConditionGroups.ts': ['group'],
      // A partner's own groups as an execution target (a partner-wide automation's
      // groups target, a partner user's script run): one scan per resolution, every owner org.
      'apps/api/src/services/partnerGroupTargets.ts': ['group+scan'],
      // A security-scan sweep's groups scope: protective (every stored member and a reviewed group's admitted devices).
      'apps/api/src/services/securityScanSweepTargets.ts': ['group'],
      // The devices that a software policy on a group can decide, for the answer of an inventory
      // Approve: judged as the software-policy winner judges them, with the same scan.
      'apps/api/src/services/softwareApproveFacts.ts': ['group+scan'],
      // The devices that a default software list would take over: as above, one scan with the winners it asks for.
      'apps/api/src/services/softwareListTakeover.ts': ['group+scan'],
      // The number of the target picker: a filter's groups, judged as its run does, one scan for all organizations.
      'apps/api/src/services/targetCount.ts': ['group+scan'],
      // A message sent to groups: each group's execution members (#13950).
      'apps/api/src/routes/endpointMessages/resolveTargets.ts': ['group'],
      // The heartbeat's execution-gated features and acting monitors: one device's own rows (#13950).
      // Then (#14841) the maintenance windows of many devices: each judged on its own rows, read together.
      'apps/api/src/services/executionGatedAssignments.ts': ['device', 'device'],
      // One device's own rows (#14050): the groups that carry a peripheral rule for it, and the
      // group an alert's rule reached it through.
      'apps/api/src/services/peripheralEffectivePolicy.ts': ['device'],
      'apps/api/src/services/alertRuleGroupReach.ts': ['device'],
    });
  });


  it('only the shared member reader judges through judgeExecutionTargetGroups and reads its member rows', () => {
    expect(filesMatching(/\bjudgeExecutionTargetGroups\s*\(/)).toEqual([
      'apps/api/src/services/executionGroupMembers.ts',
      'apps/api/src/services/executionTargetGating.ts',
    ]);
    expect(filesMatching(/from '\.\/executionGroupMemberRows'/)).toEqual(['apps/api/src/services/executionGroupMembers.ts']);
  });

  it('scans the API sources', () => {
    expect(files.map(rel)).toContain('apps/api/src/services/deviceGroupTargetJudge.ts');
  });

  it('no production file imports or calls the stored-field-list partition', () => {
    expect(filesMatching(/\bpartitionGroupsByExecutionFieldProvenance\b/)).toEqual([]);
  });

  it('only the judge and the inline-filter check classify fields as execution-refused', () => {
    expect(filesMatching(/\bgetExecutionRefusedFieldsUsed\s*\(/)).toEqual([
      'apps/api/src/services/deviceGroupTargetJudge.ts',
      'apps/api/src/services/executionTargetGating.ts',
      'apps/api/src/services/filterEngine.ts',
    ]);
  });
});
