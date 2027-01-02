## State

Finished

# Handoff: the pages of a device group say the same thing about scripts and policies

Branch `fix/groups-say-what-runs`, from `origin/fix/shared-parts-joined-40`. Six commits, one per point. No migration. No pull request opened.

| Point | State | In short |
|---|---|---|
| #2 | fixed now | Assigning a policy to a reviewed group no longer warns that features will not apply. Any other refusal keeps its warning. |
| #6 | fixed now | The policy dialog offers only policies that fit every chosen group, shows each owner, and says which priority the policy gets. |
| #8 | fixed now, **visible only with the lines in "Lines for files of others", A** | The API counts what running features reach. The feature tabs show the notice and take the number for Save as soon as the page hands it to them. |
| #9 | fixed now | The Review link also shows for groups of all organizations, except to a person of one organization. |
| #11 | fixed now in the script picker; the deployment wizard needs the lines in B | One line under the list. |
| #25 | fixed now | The group form names the fields that make a group need a review. The web field list matched the API rule already. |

Nothing was found fixed already, and nothing was left out.

## Deviations

- **#8 needs two files that are not mine.** `parseReach` drops fields it does not know, and only the policy page knows which features are on. Without the lines in A the tabs read as they do today.
- **#8, which features count as running.** Remote access, containment and the Assist permission level are execution-gated, but they also make a group's other members stricter. So:
  - with one of them on the policy, Save keeps today's number;
  - in their own tabs a reviewed group gets no notice, because "Runs on N admitted devices" would be untrue there;
  - a refused group is worded with the existing sentence "can only make a device stricter".
- **#8, when the new number is absent.** `execution` comes only for a request about one policy, only when the count is exact and only when the statement budget has room. If its read fails, the reach answers as before without it. Save then shows today's number.
- **#8, groups a person may not read** are not named and not counted apart. A person of one organization on a policy with a group of all organizations therefore sees today's number.
- **#8, Remove and Reset to parent** keep today's number: every member loses those settings.
- **#6, a group whose owner the page does not know** filters nothing out. The server still decides.
- **One test file outside the list:** `apps/api/src/__tests__/groupTargetJudging.contract.test.ts`. It lists every caller that judges groups: one line went (the policy warning now uses the shared reader), one came (the policy reach).

## Checks

| Check | Result |
|---|---|
| Web: every test in `components/{devices,filters,scripts,configurationPolicies}`, `lib/i18n`, and every web test that reads source from disk | 893 of 894 files, 16,792 of 16,793 tests (1 more is a todo). The one failure, `AddDeviceModal.firstDevice.test.tsx`, was a 5-second timeout in a file this branch does not touch; run alone it passed, 23 of 23. |
| API: policy, group and assistant policy services, `routes/configurationPolicies`, `routes/groups*`, all contract tests in `src/__tests__` | 142 of 142 files, 3,266 tests (1 more is a todo) |
| API integration: suites that use the policy reach, the assignment warnings, the policy routes or the group member reader | 49 of 49 files, 840 tests |
| `npx astro check` in `apps/web` | First run: 2 errors, both from the review fix. Corrected; the web type check in the `pnpm pre-pr` run after it passed. |
| `pnpm pre-pr` | 77 passed, 1 failed: the Go linter, for want of the `pcap.h` system header. With the header installed the same lint command had 0 issues. This branch changes no Go file. |

After the type correction only the four files of the feature tab shell and the policy dialog ran again (4 of 4, 69 tests). The rest of the web run is from just before it; the correction changed types only.

### Seen red first

- #2: 3 of 30 tests failed, the warning was there.
- #9: 7 of 162 failed, the link was missing for a partner.
- #6: 7 of 11 failed: every policy offered, no owner, no priority text.
- #11: 2 tests failed, the line was missing.
- #25: 3 tests failed, the hint was missing.
- #8 API: 6 of 53 failed, no `execution`. After the review 1 of 54 failed, a failed read failed the whole answer.
- #8 web: 5 of 19 failed, today's number and no notice. After the review 5 of 24 failed, the features that also restrict.
- The contract test on who judges groups failed after #2 and #8 until the callers used the shared reader and were listed.

### Review

One reviewer read the finished diff. Five findings:

- Fixed: Save and the notice for features that also restrict.
- Fixed: a failed optional read no longer fails the reach.
- Fixed: the French name of the review list.
- Fixed: a comment that was too broad.
- Not my file: the sentence about the link in `device-groups.mdx`, see C.

It found nothing that tells a person about groups, members or policies they may not read.

## To look at in a browser

Nothing was looked at in a browser. Data for all steps: a partner with organizations Alpha and Beta. Alpha has a dynamic group "Kiosks" (rule: Hostname contains "kiosk") with 3 devices, 1 of them admitted, and an ordinary group "Windows" (rule: OS is Windows). There is a group of all organizations "All kiosks" (same hostname rule, nobody admitted). Active policies: one of Alpha, one of Beta, one for all organizations.

1. As a partner with access to all organizations and "All organizations" in the header, open Device Groups, tick "Kiosks", choose Apply configuration policy. The list has Alpha's policy and the one for all organizations, each with its owner. The priority line stands under the list.
2. Tick "Kiosks" and "All kiosks" together. Only the policy for all organizations is offered. Repeat with that policy inactive: the sentence says that none fits.
3. In the same dialog choose a policy with an automation. The notice for "All kiosks" has a Review link and it opens the review list.
4. Assign that policy to "Kiosks" on the policy's Applies to panel. No warning says that features will not apply. Assign it to a group whose rule references a deleted group: the warning is still there.
5. Run a script, Run on: Device groups, with Alpha in the header. The line under the list says where groups of all organizations are. Switch to All organizations and open the dialog again: the line is gone and "All kiosks" is listed.
6. As a person of Alpha only, repeat 5. There is no line, and no Review link on a group of all organizations anywhere.
7. Create a dynamic group. The default hostname condition is empty: no hint. Type a value: the hint names Hostname. Change the field to OS Type and choose Windows: the hint goes.
8. With the lines of A applied: open a policy that has only Automations, assigned to "Kiosks". Save says "reaches 1 device", and the notice above it names Kiosks. Switch Patches on: Save says "reaches 3 devices", and the notice stays.
9. Steps 1, 5, 7 and 8 at 375 px wide and with the keyboard only. With a screen reader, the policy list and the Save button read their explanation.

## Decisions for the owner

1. **Apply the lines in A with this branch?** I recommend yes. Without them #8 shows nothing. They were applied here for a test and taken out again.
2. **Assistant and API callers after #2.** When a policy is assigned to a reviewed group with nobody admitted, they now get no note at all. The pages say it. I recommend a later informational note that is worded as information, not as a warning.
3. **After a rule change, the form offers to review devices proposed for removal only for an organization's group** (`DeviceGroupFormDialog.tsx`, the comment "a partner-wide group is not reviewed from the web yet"). Such groups are reviewed on the web now. I left it, because it is no point of this brief. I recommend offering it there too.

## Lines for files of others

### A. Needed for #8: `appliesTo/appliesToApi.ts`, `ConfigPolicyDetailPage.tsx` and a new test

Applied here, the policy page, Applies to and deployment wizard tests passed (32 of 32 files, 492 tests, the new test and the lines of B included). `npx astro check` had 0 errors with the lines of A before the review fixes, which left the types they use as they were. Then they were taken out. `git apply` takes the block as it is.

```diff
diff --git a/apps/web/src/components/configurationPolicies/ConfigPolicyDetailPage.execution.test.tsx b/apps/web/src/components/configurationPolicies/ConfigPolicyDetailPage.execution.test.tsx
new file mode 100644
index 0000000000..d7e892506c
--- /dev/null
+++ b/apps/web/src/components/configurationPolicies/ConfigPolicyDetailPage.execution.test.tsx
@@ -0,0 +1,55 @@
+import '@/lib/i18n';
+import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
+import { beforeEach, expect, it, vi } from 'vitest';
+
+vi.mock('../../stores/auth', async (importOriginal) => ({
+  ...await importOriginal<typeof import('../../stores/auth')>(),
+  fetchWithAuth: vi.fn(),
+}));
+vi.mock('./featureTabs/AutomationTab', async () => {
+  const { default: FeatureTabShell } = await import('./featureTabs/FeatureTabShell');
+  return {
+    default: () => (
+      <div data-testid="automation-editor">
+        <FeatureTabShell title="Automations" description="d" icon={<span />} isConfigured saving={false} onSave={vi.fn()}><input /></FeatureTabShell>
+      </div>
+    ),
+  };
+});
+
+import ConfigPolicyDetailPage from './ConfigPolicyDetailPage';
+import { fetchWithAuth, useAuthStore } from '../../stores/auth';
+
+const GROUP = '11111111-1111-4111-8111-111111111111';
+const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
+let types: string[];
+
+beforeEach(() => {
+  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'write' }] } as never });
+  vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
+    const featureLinks = types.map((featureType) => ({ id: featureType, featureType, featurePolicyId: null, inlineSettings: {} }));
+    if (url === '/configuration-policies/pol-1') {
+      return json({ id: 'pol-1', name: 'Kiosk policy', status: 'active', orgId: 'org-1', partnerId: null, featureLinks, parentPolicyId: null, parentPolicy: null, childPolicies: [] });
+    }
+    if (url === '/configuration-policies/pol-1/features') return json({ data: featureLinks });
+    if (url === '/configuration-policies/pol-1/reach') {
+      return json({ direct: 9, throughChildren: 0, organizations: 1, execution: { direct: 4, throughChildren: 0, groups: [{ id: GROUP, name: 'Kiosks' }] } });
+    }
+    if (url === '/groups/execution-verdicts') {
+      return json({ data: [{ groupId: GROUP, execution: { source: 'admissions', memberCount: 9, admitted: 4, proposed: 5, removalProposed: 0 } }] });
+    }
+    return json({ error: 'not found' }, 404);
+  });
+});
+
+it.each([
+  [['automation'], 'Save · reaches 4 devices'],
+  [['automation', 'patch'], 'Save · reaches 9 devices'],
+])('with %j on, the automation tab says "%s" and words the reviewed group', async (on, save) => {
+  types = on;
+  render(<ConfigPolicyDetailPage policyId="pol-1" />);
+  fireEvent.click(await screen.findByTestId('config-policy-rail-tab-automation'));
+  const editor = await screen.findByTestId('automation-editor');
+  await waitFor(() => expect(within(editor).getByRole('button', { name: /^save/i })).toHaveTextContent(save));
+  expect(await screen.findByTestId(`group-execution-notice-${GROUP}`)).toHaveTextContent('Kiosks: Runs on 4 admitted devices.');
+});
diff --git a/apps/web/src/components/configurationPolicies/ConfigPolicyDetailPage.tsx b/apps/web/src/components/configurationPolicies/ConfigPolicyDetailPage.tsx
index 7cfcf97ab4..d349101834 100644
--- a/apps/web/src/components/configurationPolicies/ConfigPolicyDetailPage.tsx
+++ b/apps/web/src/components/configurationPolicies/ConfigPolicyDetailPage.tsx
@@ -44,6 +44,7 @@ import PolicyDetailsForm, { type PolicyDetails } from './page/PolicyDetailsForm'
 import { usePolicyStateActions } from './page/PolicyStateActions';
 import type { PolicyStatus } from './page/PolicyHeader';
 import { FeaturePolicyContext, type FeaturePolicyInfo } from './featureTabs/featurePolicyContext';
+import { FeatureExecutionContext } from './featureTabs/FeatureTabShell';
 import { resolveViewerAccess } from './page/viewerAccess';
 import { configFeatureLabel } from './configPolicyLabels';
 import UnavailableFeaturePanel from './page/UnavailableFeaturePanel';
@@ -909,6 +910,13 @@ export default function ConfigPolicyDetailPage({
                   )}
                   precedence={precedence}
                 />
+                <FeatureExecutionContext.Provider
+                  value={{
+                    featureType: shownFeature,
+                    featureTypesOn: [...featureLinks, ...parentFeatureLinks].map((link) => link.featureType),
+                    execution: reach?.execution,
+                  }}
+                >
                 <PolicyFeatureEditor
                   featureType={shownFeature}
                   policyId={id ?? ""}
@@ -919,6 +927,7 @@ export default function ConfigPolicyDetailPage({
                   partnerId={current.partnerId}
                   onLinkChanged={handleLinkChanged}
                 />
+                </FeatureExecutionContext.Provider>
                 </>
               ))}
           </FeaturePolicyContext.Provider>
diff --git a/apps/web/src/components/configurationPolicies/appliesTo/appliesToApi.ts b/apps/web/src/components/configurationPolicies/appliesTo/appliesToApi.ts
index 4910a4cdc3..7b00e169f0 100644
--- a/apps/web/src/components/configurationPolicies/appliesTo/appliesToApi.ts
+++ b/apps/web/src/components/configurationPolicies/appliesTo/appliesToApi.ts
@@ -27,6 +27,8 @@ export interface ConfigPolicyReach {
    * tech may see `direct: 0` on a policy that applies elsewhere.
    */
   partial?: true;
+  /** What the features that run something reach, when a device group is reviewed or refused. */
+  execution?: { direct: number; throughChildren: number; groups: Array<{ id: string; name: string }> };
 }
 
 /** The dry run's device delta (`200 { dryRun: true, delta }`). */
@@ -84,7 +86,19 @@ export function parseReach(raw: unknown): ConfigPolicyReach | null {
   if (!isRecord(raw)) return null;
   const { direct, throughChildren, organizations } = raw;
   if (!isCount(direct) || !isCount(throughChildren) || !isCount(organizations)) return null;
-  return { direct, throughChildren, organizations, ...(raw.partial === true ? { partial: true as const } : {}) };
+  const execution = parseExecutionReach(raw.execution);
+  return {
+    direct, throughChildren, organizations,
+    ...(raw.partial === true ? { partial: true as const } : {}),
+    ...(execution ? { execution } : {}),
+  };
+}
+
+function parseExecutionReach(raw: unknown): ConfigPolicyReach['execution'] {
+  if (!isRecord(raw) || !isCount(raw.direct) || !isCount(raw.throughChildren) || !Array.isArray(raw.groups)) return undefined;
+  const groups = raw.groups.flatMap((group: unknown) =>
+    isRecord(group) && typeof group.id === 'string' && typeof group.name === 'string' ? [{ id: group.id, name: group.name }] : []);
+  return { direct: raw.direct, throughChildren: raw.throughChildren, groups };
 }
 
 /** The dry run's `delta`, or null when the body is not a dry-run answer. */
```

With it, in `apps/docs/src/content/docs/features/configuration-policies.mdx`, after "for example **Save · reaches 212 devices**.":

> When a device group of the policy is a [reviewed group](/features/device-groups/#reviewed-groups) or is skipped as an execution target, a feature that runs something names that group above **Save** and says on how many devices it runs. If all of the policy's features only run something, **Save** counts those devices; with any other feature on, it counts every device the policy reaches.

### B. For #11: `apps/web/src/components/software/DeploymentWizard.tsx`

It reuses the text of the script picker, so no new key is needed. The wizard's tests passed with it; it was not type-checked.

```diff
diff --git a/apps/web/src/components/software/DeploymentWizard.tsx b/apps/web/src/components/software/DeploymentWizard.tsx
index 25b8328b13..16f06d84b8 100644
--- a/apps/web/src/components/software/DeploymentWizard.tsx
+++ b/apps/web/src/components/software/DeploymentWizard.tsx
@@ -351,6 +351,7 @@ function DeploymentWizardSteps({
   // injects ?orgId= and the API stamps the deployment's org from it), so state
   // that context explicitly instead of leaving the user to infer it.
   const orgScope = useOrgScope();
+  const { eligible: mayDeployToAll } = useFleetDeploymentMode();
   const [fleetGroupIds, setFleetGroupIds] = useState<string[]>([]);
   const [fleetPreview, setFleetPreview] = useState<FleetPreviewState>({ status: "loading" });
   const [fleetPreviewAttempt, setFleetPreviewAttempt] = useState(0);
@@ -1803,6 +1804,11 @@ function DeploymentWizardSteps({
               orgId={orgScope.scope === "org" ? orgScope.orgId : undefined}
               onCanSubmitChange={setAdvancedTargetsReady}
             />
+            {targetConfig.type === "groups" && orgScope.scope === "org" && mayDeployToAll && !initialDeviceIds?.length && (
+              <p className="mt-2 text-xs text-muted-foreground">
+                {i18n.t("scripts:scriptExecutionModal.groups.allOrganizationsHint")}
+              </p>
+            )}
             {targetFilterMessage && (
               <div
                 role="alert"
```

### C. Documentation: `apps/docs/src/content/docs/features/device-groups.mdx`

- "Running a script on groups", first bullet. Replace "and, for an organization's group, links to them." with "and links to them. A person of one organization sees no link for a partner-wide group."
- "Dynamic groups as execution targets", the paragraph that starts "Each skip, and each remote-access". After "The assignment is still made." add: "A [reviewed group](#reviewed-groups) gets no such warning, because those features run on its admitted devices."
- "Creating a group", at the end of step 3 (filter conditions): "When the rule uses a field the device reports about itself, the form names the field and says that each device must be admitted in the group's review list before scripts, automations and software deployments run on it."

## Release note

Device group pages now agree on what runs where. The policy dialog offers only policies that fit the selected groups and shows who owns each one. The group form says when a rule needs a review. Assigning a policy to a reviewed group no longer warns that its features will not apply. Reviewed groups of all organizations link to their review list. The script dialog says where to find groups of all organizations.

With the lines in A, add: "A policy's Save button and a notice above it say on how many devices its running features run."

## Pull request text

**Title:** fix: the pages of a device group say the same thing about scripts and policies

## Summary

- Assigning a configuration policy to a reviewed device group no longer warns that features will not apply; every other refusal keeps its warning.
- The group policy dialog offers only the policies that fit the chosen groups, with their owner, and says which priority the policy gets.
- The reach of a policy also counts what its running features reach, and the feature tabs can word it.
- The Review link shows on reviewed groups of all organizations, except to a person of one organization.
- The script group picker says where groups of all organizations are, and the group form says when a rule needs a review.

What a script, an automation or a policy reaches does not change.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way. Revert the PR; there is no migration. The reach answer gains one optional field.

**Blast radius:** the texts of the device group dialogs and the policy feature tabs.

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass: the folders, contract suites and integration suites of the changed files
- [x] Added new tests
- [ ] Manual testing: not done; the steps are in the handoff

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] UI: dialogs and a policy detail page. Shared parts used: `Dialog`, `StateRegion`, `GroupExecutionNotice`, `useGroupExecutionVerdicts`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

## Round 2

Four commits on top of the six, same branch. The branch still merges into `origin/fix/shared-parts-joined-48` without a conflict.

| Point | State | What was done |
|---|---|---|
| 1 | done | The groups are judged first. Admitted devices are read only for the reviewed ones; the members of ordinary groups are not read again. |
| 2 | done | A group refused for its fields counts 0. A group refused as unavailable, cycle, limit, unexplained members or unreadable rules counts all its members and is still named in the notice. The same holds for a reviewed group whose rule changes while it is read. |
| 3 | done as asked, **see "One sentence to decide"** | On a policy, the notice of a reviewed group adds `restrictOnly` and `helperCeiling`. "Scripts and automations from this policy run on ..." shows only when a feature runs something. |
| 4 | done, **visible only with the lines below** | The number is left out of the notice when an assignment of that group has an operating system or role filter: "Runs on the admitted devices that match the assignment's filters." The reach answer marks such a group with `filtered: true`. |
| 5 | done | The form already has each group's state from the list it loads, so there is no new request. The hint names the reviewed groups the rule refers to. If the rule also uses a field the device reports, the hint names the fields, as before. |
| 6 | done | All five comments. The condition on the removal offer is unchanged. |

Two new texts in all 8 languages: `common:filters.groupExecution.admissions.runsOnFiltered` and `devices:deviceGroupForm.reviewHintReferenced`. The reach row in `configuration-policies.mdx` says what points 2 and 4 changed.

### One sentence to decide (point 3)

`restrictOnly` says "Through this group, Remote Access can only make a device stricter", and `helperCeiling` is worded the same way. That is true of the members that are not admitted. An admitted device gets the feature in full, also where it is less strict. So on a reviewed group with admitted devices the sentence says too little. I used the existing sentences, as asked. I recommend one new sentence for reviewed groups later, built like the one for Peripheral Control: "{{features}} from this policy applies in full once a device is admitted. Until then it applies only where it is stricter."

### Lines for the joined state (point 4)

The parser in `appliesToApi.ts` keeps only `id` and `name` of a group, so `filtered` does not reach the tab yet. My branch does not have that parser. The block applies to `origin/fix/shared-parts-joined-48`, also after this branch is merged into it.

```diff
diff --git a/apps/web/src/components/configurationPolicies/ConfigPolicyDetailPage.execution.test.tsx b/apps/web/src/components/configurationPolicies/ConfigPolicyDetailPage.execution.test.tsx
index d7e892506c..952dac6a83 100644
--- a/apps/web/src/components/configurationPolicies/ConfigPolicyDetailPage.execution.test.tsx
+++ b/apps/web/src/components/configurationPolicies/ConfigPolicyDetailPage.execution.test.tsx
@@ -23,8 +23,10 @@ import { fetchWithAuth, useAuthStore } from '../../stores/auth';
 const GROUP = '11111111-1111-4111-8111-111111111111';
 const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
 let types: string[];
+let filtered: boolean;
 
 beforeEach(() => {
+  filtered = false;
   useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'write' }] } as never });
   vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
     const featureLinks = types.map((featureType) => ({ id: featureType, featureType, featurePolicyId: null, inlineSettings: {} }));
@@ -33,7 +35,7 @@ beforeEach(() => {
     }
     if (url === '/configuration-policies/pol-1/features') return json({ data: featureLinks });
     if (url === '/configuration-policies/pol-1/reach') {
-      return json({ direct: 9, throughChildren: 0, organizations: 1, execution: { direct: 4, throughChildren: 0, groups: [{ id: GROUP, name: 'Kiosks' }] } });
+      return json({ direct: 9, throughChildren: 0, organizations: 1, execution: { direct: 4, throughChildren: 0, groups: [{ id: GROUP, name: 'Kiosks', ...(filtered ? { filtered } : {}) }] } });
     }
     if (url === '/groups/execution-verdicts') {
       return json({ data: [{ groupId: GROUP, execution: { source: 'admissions', memberCount: 9, admitted: 4, proposed: 5, removalProposed: 0 } }] });
@@ -53,3 +55,12 @@ it.each([
   await waitFor(() => expect(within(editor).getByRole('button', { name: /^save/i })).toHaveTextContent(save));
   expect(await screen.findByTestId(`group-execution-notice-${GROUP}`)).toHaveTextContent('Kiosks: Runs on 4 admitted devices.');
 });
+
+it('names no number for a group that the assignment narrows by a filter', async () => {
+  types = ['automation'];
+  filtered = true;
+  render(<ConfigPolicyDetailPage policyId="pol-1" />);
+  fireEvent.click(await screen.findByTestId('config-policy-rail-tab-automation'));
+  expect(await screen.findByTestId(`group-execution-notice-${GROUP}`))
+    .toHaveTextContent("Kiosks: Runs on the admitted devices that match the assignment's filters.");
+});
diff --git a/apps/web/src/components/configurationPolicies/appliesTo/appliesToApi.ts b/apps/web/src/components/configurationPolicies/appliesTo/appliesToApi.ts
index 7b00e169f0..0f113d38d3 100644
--- a/apps/web/src/components/configurationPolicies/appliesTo/appliesToApi.ts
+++ b/apps/web/src/components/configurationPolicies/appliesTo/appliesToApi.ts
@@ -28,7 +28,7 @@ export interface ConfigPolicyReach {
    */
   partial?: true;
   /** What the features that run something reach, when a device group is reviewed or refused. */
-  execution?: { direct: number; throughChildren: number; groups: Array<{ id: string; name: string }> };
+  execution?: { direct: number; throughChildren: number; groups: Array<{ id: string; name: string; filtered?: true }> };
 }
 
 /** The dry run's device delta (`200 { dryRun: true, delta }`). */
@@ -97,7 +97,9 @@ export function parseReach(raw: unknown): ConfigPolicyReach | null {
 function parseExecutionReach(raw: unknown): ConfigPolicyReach['execution'] {
   if (!isRecord(raw) || !isCount(raw.direct) || !isCount(raw.throughChildren) || !Array.isArray(raw.groups)) return undefined;
   const groups = raw.groups.flatMap((group: unknown) =>
-    isRecord(group) && typeof group.id === 'string' && typeof group.name === 'string' ? [{ id: group.id, name: group.name }] : []);
+    isRecord(group) && typeof group.id === 'string' && typeof group.name === 'string'
+      ? [{ id: group.id, name: group.name, ...(group.filtered === true ? { filtered: true as const } : {}) }]
+      : []);
   return { direct: raw.direct, throughChildren: raw.throughChildren, groups };
 }
```

In `configuration-policies.mdx`, after "names that group above **Save** and says on how many devices it runs", add: "(without a number when the assignment also has a role or operating system filter)".

### Seen red first

- Points 1, 2 and the API part of 4: 10 of 64 tests failed. One for each of the five other reasons, one for a rule that changes during the read, one for the second read of ordinary members, three for the filter mark. The refusal for fields was right already and its test stayed green.
- Points 3, 4 and 5 on the web: 7 of 106 tests failed. Four for the sentences, two for the number behind a filter, one for the hint.
- Point 6 is comments only.

### Checks

| Check | Result |
|---|---|
| Web: `components/{devices,filters,configurationPolicies}`, `lib/i18n` and every web test that reads source from disk | 827 of 828 files, 15,452 of 15,453 tests (1 more is a todo). The one failure, `DeviceIpHistoryTab.test.tsx`, selects an option before its list has loaded. This branch does not touch it; alone it passed three times of three. |
| API: every test directly in `services` (not its subfolders, where nothing changed), `routes/configurationPolicies`, and all contract tests in `src/__tests__` | 2,457 of 2,462 files, 54,925 tests. 1 file is skipped, 4 files (7 tests) fail. The same 7 fail in this container on the branch as it was before this round: `ipAllowlistMode.config`, `logForwarding.socket`, `mcpGuidancePromptTools`, `quotePdf.classicRegression`. |
| Contract test on who judges groups | passed, unchanged this round |
| API integration: policy reach, policy assignment, group judging | 3 of 3 files, 47 tests. The other integration suites were not run again. |
| Type check API, `npx astro check` in `apps/web` | 0 errors both |
| ESLint on the changed files, web and API | 0 findings |
| The lines for the joined state, on a local merge with `origin/fix/shared-parts-joined-48` (not pushed) | 54 of 54 files, 1,642 tests: policy page, Applies to, tab shell, group form, notice, i18n. Not type-checked there. |

Nothing was looked at in a browser. No second review was done.

### Corrected text

These replace "Release note" and "Pull request text" above.

**Release note**

Device group pages now agree on what runs where. The policy dialog offers only policies that fit the selected groups and shows who owns each one. The group form says when a rule needs a review. Assigning a policy to a reviewed group no longer warns that its features will not apply. Reviewed groups of all organizations link to their review list. The script dialog says where to find groups of all organizations. A policy's Save button and a notice above it say on how many devices its running features run.

**Pull request text**

**Title:** fix: the pages of a device group say the same thing about scripts and policies

#### Summary

- Assigning a configuration policy to a reviewed device group no longer warns that features will not apply; every other refusal keeps its warning.
- The group policy dialog offers only the policies that fit the chosen groups, with their owner, and says which priority the policy gets.
- The reach of a policy also counts what its running features reach, and the feature tabs show it on Save and in a notice.
- The Review link shows on reviewed groups of all organizations, except to a person of one organization.
- The script group picker says where groups of all organizations are, and the group form says when a rule needs a review.

What a script, an automation or a policy reaches does not change.

#### Linked Issues

Refs #14905

#### Merge Danger

**Door:** two-way. Revert the PR; there is no migration. The reach answer gains one optional field.

**Blast radius:** the texts of the device group dialogs, the policy feature tabs and the deployment wizard; the warnings that API callers and the assistant get when a policy is assigned to a device group; the answer of the policy reach endpoints.

#### Type of Change

- [x] Bug fix

#### Testing

- [x] Existing tests pass: the folders, contract suites and integration suites of the changed files
- [x] Added new tests

#### Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] UI: dialogs and a policy detail page. Shared parts used: `Dialog`, `StateRegion`, `GroupExecutionNotice`, `useGroupExecutionVerdicts`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.
