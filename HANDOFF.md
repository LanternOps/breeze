| Point | Result |
|---|---|
| 1. The window stays until the list was read again | **fixed now** in `ConnectionDrawer`, `ManualModelForm`, `OfferingDrawer`, `RuleEditorDialog` / `RuleSetEditor.submitRule`, and the form of a rule set's name in `RuleSetEditor`. One part needs a file of others: apply the patch for `PartnerAiModelsTab.tsx` below together with this branch. |
| 2. Rule 14 of `ui-coherence.md` | **fixed now** |

Branch: `fix/windows-close-before-they-read`, from `origin/fix/shared-parts-joined-35`. No pull request is open.

**Apply with this branch:** `PartnerAiModelsTab.tsx` reads the AI list for both cards. It is not in "Yours", so it is unchanged. Without the patch, two things decided in the brief do not hold on the AI tab:
- An older answer can replace a newer one, because the tab does not number its reads.
- A failed read replaces the whole tab with the error. A window that was opened meanwhile goes with it, and its typed text is lost. Before this branch the first window was still in the way at that moment, so this is easier to reach now.

## What changed

- The order is now: the server has answered, the window closes, the message, the read.
- Remove and Disconnect in the AI drawers have the same order, and so do the two refusals that close the offering drawer (changed by someone else, removed by someone else) and a gateway connection of which only the address or key was saved.
- New hook `W/settings/useOpenAfterRead.ts`. After an early close the list shows the old row for a moment. A window opened on that row would show the old text, and saving it would undo the first change. So the row that was saved opens when the read is done. Every other row, and "Add", opens at once. The last click counts. After a failed read the waiting click is dropped.
- No new text, so no language file changed. No API file changed.

## Deviations

- **Five commits, not two.** The review changed both points after the branch was pushed, and the type check found one more correction. I added follow-up commits (two for point 1, one for point 2) instead of rewriting a pushed branch.
- **`ConnectionDrawer`, key or endpoint saved but name or region refused:** the drawer stays open, as before, because the refused text is still unsaved. It stays busy until the read ends.
- **The switches of a rule set** ("Enabled", "Auto-quarantine") stay busy until the read ends, so that they never show the old position as free to click. They are not windows.
- **The questions "delete rule" and "disable model"** already closed first; they stay busy until the read ends. Unchanged.
- **A refusal is said before the window closes** in the two "by someone else" cases: `runAction` shows it.
- **While a row waits, its button shows nothing.** See the decision below.

## Checks

- Web tests: **598 of 598 files passed**, 12,260 tests passed, 1 marked todo. That is every test in `components/settings` and `components/security` (the folders I changed) and all 217 web test files that read the source from disk. It ran on the final code.
- `npx astro check` in `apps/web`: 0 errors in 7,100 files, on the final code. An earlier run found 3 type errors in my changes to the two cards; they are fixed.
- `pnpm pre-pr`: 73 passed, 0 failed, 0 skipped (lint, the Node contracts and the type checks of six packages, API included).
- API tests, contract tests and integration tests: not run, because no route, service, schema or migration changed.
- One reviewer read the difference and found nothing high. Fixed: a window that waited opened with old text after a failed read; it could open over a sweep or a question; the name form kept the switches busy; Retry was not counted as the awaited read; two inexact lines in rule 14; one weak test. Not done: a visible sign on the row that waits (decision 1), and the rare case that a connection drawer that waits opens over a model drawer, since the two cards do not know of each other.

## Seen red

- Before the change, 19 new tests failed, among them: the order list was `['success', 'read']` instead of `['closed', 'success', 'read']`; the drawer or the rule window was still on screen while the read was held.
- One of the 19 (gateway, only the address saved) first failed because the test did not type the API key that a new address needs. I corrected the test together with the change, so its red run was not for the right reason.
- One of my checks (is the window gone at the very moment of the message, in `RuleSetEditor`) could not work under the test library's batching. I removed it. The order close, then message is asserted for the three AI drawers; for the rule window only that it is gone while the read is held.
- After the review, 3 tests failed against the first version: a window that waited opened with old text after a failed read; it opened over a sweep that was started meanwhile; the switches stayed busy after the name was saved.
- "A change that the server refuses keeps the window and its text" passed before too. It guards against a regression.

## To look at in a browser

Nothing was looked at in a browser. Slow the network down in the developer tools for each step.

1. Settings, AI models, with one own Anthropic connection: change its name and save. The drawer closes at once, then the message, then the new name in the list. Click a link before the list is new: no question.
2. The same connection: save a new name, and click Edit on it at once. The drawer opens when the list is new, and shows the new name.
3. A gateway connection (OpenAI-compatible, for example `https://llm.example.com/v1`): "Add model", type an id, save. Then add a second one at once: the form is empty.
4. A hand-added model: Details, change the name, save. Then Details, Remove. The drawer closes before the list changes.
5. Security, Detection rules, a custom rule set with two rules: edit a rule's source and save. The window closes, then the message. Block the request for the set and save again: the page says that it may be out of date, and no window opens.
6. The same set: change its name with the pencil and save. The form closes at once, and the old name shows until the read is done.
7. Steps 1 and 5 with the keyboard alone: after the save, where the focus is. At 375 px width: the message does not cover the button that was used.

## Decisions for the owner

1. **Should a row that waits for the read show it?** With a slow network, Edit or Details on the row that was just saved does nothing visible until the list is new. Recommendation: leave it for now; it is one row, for one read. If wanted, `useOpenAfterRead` can give the waiting id for `aria-busy` and a spinner; for rules that also needs `RuleSetRules.tsx`.
2. **Should the windows below get the same order?** Recommendation: yes, those with typed text first.

## Lines for files of others

### `apps/web/src/components/settings/aiModels/PartnerAiModelsTab.tsx`

Tried in this branch and taken out again. With it a temporary test passed (a failed read keeps the list and a window with typed text; Retry twice, answered in the wrong order, keeps the newer answer), and the existing tests of the tab and of `useJobPoll` passed. Without it that test failed. It uses only texts that exist.

```diff
diff --git a/apps/web/src/components/settings/aiModels/PartnerAiModelsTab.tsx b/apps/web/src/components/settings/aiModels/PartnerAiModelsTab.tsx
index 3c5097e0c6..50b95278c0 100644
--- a/apps/web/src/components/settings/aiModels/PartnerAiModelsTab.tsx
+++ b/apps/web/src/components/settings/aiModels/PartnerAiModelsTab.tsx
@@ -1,5 +1,5 @@
 import '@/lib/i18n';
-import { useCallback, useEffect, useState } from 'react';
+import { useCallback, useEffect, useRef, useState } from 'react';
 import { useTranslation } from 'react-i18next';
 import { Loader2 } from 'lucide-react';
 import type { AiModelsSnapshotDto } from '@breeze/shared';
@@ -17,24 +17,36 @@ export function useAiModelsSnapshot() {
   const [error, setError] = useState<'forbidden' | 'failed' | null>(null);
 
   /** `quiet` (background polling, #12456): a failed read keeps the last good snapshot instead of replacing the tab with the error screen. */
-  const load = useCallback(async (quiet: boolean) => {
+  const seq = useRef(0);
+  const newest = useRef<Promise<boolean>>(Promise.resolve(true));
+  /** False when it failed. An older read ends as the newest one does. */
+  const load = useCallback(async (quiet: boolean): Promise<boolean> => {
+    // A background poll does not take the place of the read after a save, whose failure is said.
+    const mine = quiet ? seq.current : ++seq.current;
     try {
       const res = await fetchWithAuth('/ai/models');
-      if (res.status === 401) { void navigateTo('/login', { replace: true }); return; }
-      if (quiet && !res.ok) return;
-      if (res.status === 403) { setError('forbidden'); return; }
-      if (!res.ok) { setError('failed'); return; }
-      setSnapshot((await res.json()) as AiModelsSnapshotDto);
+      // An older answer never replaces a newer one.
+      if (mine !== seq.current) return await newest.current;
+      if (res.status === 401) { void navigateTo('/login', { replace: true }); return false; }
+      if (quiet && !res.ok) return false;
+      if (res.status === 403) { setError('forbidden'); return false; }
+      if (!res.ok) { setError('failed'); return false; }
+      const read = (await res.json()) as AiModelsSnapshotDto;
+      if (mine !== seq.current) return await newest.current;
+      setSnapshot(read);
       setError(null);
+      return true;
     } catch (err) {
+      if (mine !== seq.current) return await newest.current;
       console.error('[PartnerAiModelsTab] failed to load /ai/models', err);
       if (!quiet) setError('failed');
+      return false;
     } finally {
-      setLoading(false);
+      if (mine === seq.current) setLoading(false);
     }
   }, []);
-  const reload = useCallback(() => load(false), [load]);
-  const poll = useCallback(() => load(true), [load]);
+  const reload = useCallback(() => (newest.current = load(false)), [load]);
+  const poll = useCallback(async () => { await load(true); }, [load]);
 
   useEffect(() => { void reload(); }, [reload]);
   return { snapshot, loading, error, reload, poll };
@@ -54,9 +66,8 @@ export default function PartnerAiModelsTab() {
   if (error === 'forbidden') {
     return <p data-testid="ai-models-forbidden" className="text-sm text-muted-foreground">{t('aiModels.forbidden')}</p>;
   }
-  if (error || !snapshot) {
-    return (
-      <div data-testid="ai-models-load-error" className="space-y-3">
+  const loadError = (
+      <div data-testid="ai-models-load-error" role="alert" className="space-y-3">
         <p className="text-sm text-destructive">{t('aiModels.loadFailed')}</p>
         <button
           type="button"
@@ -67,15 +78,17 @@ export default function PartnerAiModelsTab() {
           {t('common:actions.retry')}
         </button>
       </div>
-    );
-  }
+  );
+  if (!snapshot) return loadError;
   return (
     <div data-testid="ai-models-tab" className="space-y-6">
+      {/* The last good list stays, with a window that was opened meanwhile and its text. */}
+      {error && loadError}
       <p className="max-w-prose text-sm text-muted-foreground">{t('aiModels.subtitle')}</p>
       <ConnectionsCard snapshot={snapshot} onChanged={reload} onPoll={poll} />
       <ModelsCard snapshot={snapshot} onChanged={reload} onPoll={poll} />
       {/* The tab's form card: the partner settings header Save sends its draft. */}
-      <FormCard className=""><FeatureDefaultsCard snapshot={snapshot} onSaved={reload} /></FormCard>
+      <FormCard className=""><FeatureDefaultsCard snapshot={snapshot} onSaved={async () => { await reload(); }} /></FormCard>
       <p className="text-xs text-muted-foreground">{t('aiModels.workspaceNote')}</p>
     </div>
   );
```

### More windows with the same order (not changed)

Paths under `apps/web/src/components/`, lines as in the base. Found by a search through the five folders; I read 12 of these places again myself. None found in `security`, `aiOperator` or `toolSources` apart from the ones fixed here.

The window closes only after the read, and can hold typed text or choices:
- `settings/useSiteCrud.ts:309`: add or edit a site
- `settings/CustomFieldsPage.tsx:436`: create or edit a field (`release()` is called before the read, so a link does not ask)
- `settings/SsoProvidersPage.tsx:605`: add or edit a provider (`release()` likewise)
- `settings/UsersPage.tsx:371`: edit a user (`release()` likewise)
- `settings/AccessReviewPage.tsx:681`: complete a review
- `settings/GmailMailboxCard.tsx:416`: label and archive form
- `settings/OrgRemoteAccessSettings.tsx:186`: edit an allowlist rule
- `webhooks/WebhooksPage.tsx:405`: create or edit a webhook

The window closes only after the read, and is only a question:
- `settings/useSiteCrud.ts:337`, `settings/RolesPage.tsx:469`, `settings/SsoProvidersPage.tsx:654`, `webhooks/WebhooksPage.tsx:436` and `:445`

The window closes first, but the page stays busy until the read ends:
- `settings/RolesPage.tsx:321`, `:349`, `:441`
- `settings/TenantVariablesPage.tsx:344`, `:382`
- `settings/PartnerServicePrincipalsPage.tsx:275`, `:332`, `:353`
- `settings/ImapMailboxCard.tsx:107`
- `settings/portalAccess/ScimProvisioningPanel.tsx:156`
- `settings/McpProposalCeilingCard.tsx:88`
- `settings/ScriptAuthoringPage.tsx:523`, `:527`, `:604`
- `settings/KnownGuestsSettings.tsx:153`
- `settings/ConnectedAppsList.tsx:182`
- `settings/ApproverDevicesSection.tsx:298`
- `settings/OrgPortalUsersEditor.tsx:262`
- `settings/SsoProvidersPage.tsx:415`
- `settings/PartnerSendingDomainTab.tsx:134`
- `settings/aiModels/ModelsCard.tsx:126`, `settings/aiModels/ResidencySwitch.tsx:50`

### Documentation

`useDiscardGuard.tsx`, comment above the function: "a link, Back, a switch of the organization and a reload ask the same question". A reload brings the browser's own question. Suggested: "a link, Back and a switch of the organization ask the same question, a reload the browser's own". Nothing in `D/` needs a change.

## Release note

The windows for AI connections, AI models and detection rules close as soon as your change is saved, without waiting for the list behind them. Following a link right after saving no longer warns about unsaved changes.

## Pull request text

fix(web): AI model and detection rule windows close as soon as the change is saved

After a saved change these windows stayed open until the list behind them was read again. A link followed in that moment asked about text that was already saved, and with a slow or failed read the window stayed on screen with its old text.

Now the window closes when the server has answered, then the message appears, then the list is read.

- `ConnectionDrawer`, `ManualModelForm`, `OfferingDrawer`, `RuleEditorDialog` and the name form of a rule set use this order, also for Remove and Disconnect.
- A row that was just saved opens again only after the list was read (`useOpenAfterRead`). Opened earlier, it would show the old values, and saving them would undo the change. If that read fails, the window stays closed and the page says so.
- Rule 14 of `docs/agents/ui-coherence.md` describes how `useDiscardGuard` holds the page, when to call `release()`, and when to pass `holdsPage: false`.

No migration, no API change, no new text.

Refs #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXFTPikJ1agT5mkqNKG
