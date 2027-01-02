# HANDOFF: keyboard and screen reader in privileged access and DNS security

| Point | State | What |
|---|---|---|
| S1 (`pam/PamRulesTab.tsx`) | **fixed now** | The default verdict is a draft. "Save" and "Discard" stand beside it. Nothing is sent before Save. Leaving the page or switching the organization with a changed choice asks. **Not yet: a switch to another PAM tab**, see "Lines for files of others", 1. |
| S20 (`dnsSecurity/DnsSecurityIntegrationsTab.tsx`) | **fixed now** | The rows stay while they are read again; "Loading" shows only when there are no rows. |
| S23 (`pam/PamRequestsTab.tsx`, `PamOverviewTab.tsx`, DNS integrations) | **fixed now** | "Respond", "Revoke" and "Rule…" name user, program and device. The three DNS buttons name the integration. Also Edit, Delete and Re-approve in Rules, and Edit and Delete in Signer groups. |
| S24 (`pam/PamRulesTab.tsx`, `PamSignerGroupsTab.tsx`) | **fixed now** | After a delete the focus goes to "Edit" of the next row, else to the heading of the empty list (`useListFocus`). |
| S25 (`pam/ui.tsx`) | **fixed now** | "Previous" and "Next" keep the focus at the ends and do nothing there. The page is in a `role="status"`. Also counts for the Audit tab, which uses the same pager. |
| S25 (`shared/list/ListPager.tsx`) | was fixed already | Not mine; seen on the new base. |

Branch `fix/keys-pam-and-dns`, base `origin/fix/shared-parts-joined-38` (fast-forward from `-24`, no merge commit, no force push). No pull request.

## Deviations
1. **Approve and Deny.** The rows of Requests have no such buttons: "Respond" opens the window that has them. The row buttons name the request. `PamRespondModal.tsx` is not in "Yours"; lines below, 2.
2. **The title of an empty PAM list is a heading now** (`EmptyState` in `pam/ui.tsx`: `h2`, and `h3` under a section of the Overview). The focus needs it after the last row is deleted. It applies to Requests, Audit and Overview too.
3. **DNS, beyond the finding:** each row has its own busy state (the end of one sync freed the row of another); an error is kept with its organization; after a row goes the focus moves as in S24. The tooltip of the three buttons has the full name too, so that it is not read twice.
4. **One test outside "Yours":** `src/lib/__tests__/siteLimitPages.test.tsx` looked for the old names of the DNS buttons. Three lines changed.
5. **Save and Discard are always there** for a person who may change the verdict, off until something changed. So the focus stays on them after the press.

## Checks
On the last commit, `07b6c14000`:
- All tests of `components/pam` and `components/dnsSecurity`, with `siteLimitPages.test.tsx`: 38 of 38 files ran, 802 of 802 tests passed.
- Every web test that reads the source from disk: 226 of 226 files ran, 225 passed, 1 failed (5278 tests passed, 1 failed, 1 todo). The failure is `keyUsage.test.ts` and comes from the base, see "Lines for files of others", 4. **CI will be red on it until that line is in.**
- `npx astro check` in `apps/web`: 7173 files, 0 errors, 0 warnings.
- `pnpm pre-pr`: 80 steps passed, 1 failed. The failure was `golangci-lint`, which did not find the system header `pcap.h`. With the library installed, the same lint command ran again on its own: 0 issues. `pnpm pre-pr` as a whole was not repeated. The branch has no Go change.


**Seen red for the right reason:** 15 of the first 18 new tests before the code. They failed on the request sent at once, on names that did not exist and on the missing `role="status"`; the focus tests stopped at the missing names, so their focus part was not seen red on its own. The test for the error of the former organization was red with that fix taken out. `siteLimitPages` was red after the new names and is green with the corrected lines.

**Review:** one reviewer subagent, one round. Put right: the test in `siteLimitPages`, the error of the former organization, two weak tests. Passed on: lines 1 and 3 below.

**Not run:** API tests, contract tests and integration tests, because nothing under `apps/api` changed. Nothing was looked at in a browser.

## To look at in a browser
1. `/pam#rules`, one organization, a person with `pam:manage_policy`: Tab to "Default verdict", press the arrow keys. Nothing is sent. Save and Discard become active. Press Enter on Save: one toast, and the focus stays on Save.
2. The same with a changed choice: press a link in the sidebar, then switch the organization. Each asks once.
3. `/pam#rules` at 375 px width: label, list, Save, Discard and the help text wrap and nothing is cut off. Also in German.
4. `/pam#rules` with two rules: delete the first with the keyboard. The focus ring is on "Edit" of the second. Delete that one: the focus is on "No PAM rules yet".
5. `/pam#signer-groups` with two groups that no rule uses: the same.
6. `/pam#requests` with more than 50 requests and a screen reader: Enter on "Next" to the last page. "Page 2 of 2" is read, the focus stays on "Next", and another Enter does nothing.
7. `/pam#requests` with two pending requests, and `/pam#overview` with two active elevations: each button is read with user, program and device.
8. `/dns-security#integrations` with two integrations: "Sync now" on the second with the keyboard. The list stays, and the next Tab goes on in that row. Delete the first: it says "Deleting…", and when it goes the focus is in the other row.

## Decisions for the owner
1. **Requests and Overview after an answer.** After "Respond" or "Revoke" the row's button goes too and the focus is lost. No finding names it. *Recommendation:* the same `useListFocus` there, as a small follow-up.
2. **Signer group window.** "Remove signer" has the same name in each line, and the fields have no label of their own. *Recommendation:* same follow-up.
3. **Second press.** The on/off switch of a rule and "Re-approve" send again on a quick second press. This was so before. *Recommendation:* same follow-up.
4. **Retry of the default verdict.** After a failed read, its Retry goes away under the focus (no `StateRegion`). This was so before. *Recommendation:* same follow-up.

## Lines for files of others
**1. `pam/PamPage.tsx` (recommended before release).** A switch of the tab inside PAM takes an unsaved verdict away without a question. Before this change the choice was already saved by then, so a person can believe that "Auto-deny" is on when it is not. I tried this patch with `PamPage`: a tab switch asks, keeps the choice until the answer, and goes on after it. That was with a stand-in for the tab strip; Back and Forward were not tried. The patch is not in the branch. With it, the key `pamPamRulesTab.defaultVerdict.unsavedConfirm` can go from the 8 language files.

```diff
diff --git a/apps/web/src/components/pam/PamPage.tsx b/apps/web/src/components/pam/PamPage.tsx
index 573dcfbc67..b9d04b5847 100644
--- a/apps/web/src/components/pam/PamPage.tsx
+++ b/apps/web/src/components/pam/PamPage.tsx
@@ -16,6 +16,7 @@ import PamRulesTab from './PamRulesTab';
 import PamSignerGroupsTab from './PamSignerGroupsTab';
 import PamAuditTab from './PamAuditTab';
 import { pamTabOf, type PamTab } from './pamTabs';
+import { UnsavedFormsContext, useUnsavedForms } from '../settings/unsavedForms';
 import type { ReadOutcome } from './useLiveRead';
 
 const ELEVATION_EVENTS = [
@@ -87,12 +88,15 @@ export default function PamPage() {
     setLiveTick((tick) => tick + 1);
   }, [startWaiting]);
 
-  const switchTab = useCallback((tab: PamTab) => {
+  const { register, leaveView, leaveViewDialog } = useUnsavedForms({ view: activeTab, viewOf: (hash) => pamTabOf(hash) ?? 'overview' });
+  const switchTab = (tab: PamTab) => {
     // The open tab keeps its filters, which follow its name in the address.
     if (tab === activeTab) return;
-    window.location.hash = tab;
-    setActiveTab(tab);
-  }, [activeTab, setActiveTab]);
+    leaveView(() => {
+      window.location.hash = tab;
+      setActiveTab(tab);
+    });
+  };
 
   const { connected, subscribe, unsubscribe } = useEventStream({
     // The stream does not replay events missed while disconnected.
@@ -200,11 +204,16 @@ export default function PamPage() {
         <Fragment key={scope}>
           {activeTab === 'overview' && <PamOverviewTab liveTick={liveTick} onRead={onRead} />}
           {activeTab === 'requests' && <PamRequestsTab liveTick={liveTick} onRead={onRead} />}
-          {activeTab === 'rules' && <PamRulesTab liveTick={liveTick} onRead={onRead} />}
+          {activeTab === 'rules' && (
+            <UnsavedFormsContext.Provider value={register}>
+              <PamRulesTab liveTick={liveTick} onRead={onRead} />
+            </UnsavedFormsContext.Provider>
+          )}
           {activeTab === 'signer-groups' && <PamSignerGroupsTab liveTick={liveTick} onRead={onRead} />}
           {activeTab === 'audit' && <PamAuditTab liveTick={liveTick} onRead={onRead} />}
         </Fragment>
       </div>
+      {leaveViewDialog}
     </div>
   );
 }
diff --git a/apps/web/src/components/pam/PamRulesTab.tsx b/apps/web/src/components/pam/PamRulesTab.tsx
index d09e5e999e..b92bbd4ce0 100644
--- a/apps/web/src/components/pam/PamRulesTab.tsx
+++ b/apps/web/src/components/pam/PamRulesTab.tsx
@@ -12,7 +12,7 @@ import { runAction, ActionError } from '../../lib/runAction';
 import { navigateTo } from '@/lib/navigation';
 import { showToast } from '../shared/Toast';
 import { useListFocus } from '../shared/list/useListFocus';
-import { useUnsavedGuard } from '../settings/partnerSettings/useUnsavedGuard';
+import { useUnsavedForm } from '../settings/unsavedForms';
 import ReadFailed from '../shared/ReadFailed';
 import SiteLimitNotice from '../shared/SiteLimitNotice';
 import { ErrorState, OrgRequiredState, ReadRegion, useRead } from '../shared/states';
@@ -111,7 +111,7 @@ export default function PamRulesTab({ liveTick = 0, onRead }: { liveTick?: numbe
   const mayChangeVerdict = canManage && !siteLimited;
   const chosenVerdict = (mayChangeVerdict && verdictDraft) || defaultVerdict;
   const verdictChanged = chosenVerdict !== defaultVerdict;
-  useUnsavedGuard(verdictChanged, t('pamPamRulesTab.defaultVerdict.unsavedConfirm'));
+  useUnsavedForm(verdictChanged);
 
   const saveDefaultVerdict = async () => {
     if (savingDefault || !verdictChanged || chosenVerdict === null) return;
```

**2. `pam/PamRespondModal.tsx`** (Approve and Deny name the request; not tried):
```tsx
import { DialogHeader, ErrorAlert, btnGhostClass, inputClass, requestName } from './ui';
// on pam-respond-approve-toggle
aria-label={`${t('pamPamRespondModal.decisions.approve')}: ${requestName(request)}`}
// on pam-respond-deny-toggle
aria-label={`${t('pamPamRespondModal.decisions.deny')}: ${requestName(request)}`}
```

**3. `shared/ReadFailed.tsx`.** When Retry fails again, the same alert stays with the same words and a screen reader says nothing. It concerns each place that keeps the notice while it reads, now also the DNS integrations. It needs a message that changes, in the shared part.

**4. `apps/web/src/components/organizations/Pax8OrderBuilder.tsx:314`.** `keyUsage.test.ts` is red on the base: a dynamic translation key needs `/* i18n-dynamic */` before the argument. Not from this branch.

**5. `apps/docs/src/content/docs/features/pam.mdx`**, the paragraph "The Rules tab also carries a **Default verdict** control", after "… to fail unmatched elevations closed instead.":
> Choose a value and press **Save**; until then nothing changes. **Discard** brings the saved value back.

## Release note
Privileged access: the default verdict is now saved with a **Save** button and no longer changes while you look through the choices. Privileged access and DNS security work better with the keyboard and a screen reader: buttons in lists say what they act on, and your place in the list is kept after a change.

## Pull request text
fix(web): keyboard and screen reader in privileged access and DNS security

## Summary

- The default verdict of privileged access is a draft with Save and Discard. An arrow key on the list no longer changes the setting.
- Buttons in the rows of requests, active elevations, rules, signer groups and DNS integrations name what they act on.
- The focus stays in the list after a delete, on the pager at the last page, and in the DNS integrations while they are read again.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the privileged access page and the DNS integrations tab

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests: real key presses, and where the focus is afterwards

Page type: list. Shared parts used: `useListFocus`, `useUnsavedGuard`, `ConfirmDialog`, `ReadRegion`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

The default verdict keeps its one home: Privileged access, Rules, per organization. Places where it is set, before and after: 1.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mku5xjrgSu4gfwWBBv
