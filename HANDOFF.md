# Handoff: windows close first everywhere

Branch: `fix/windows-close-first-everywhere`, from `origin/fix/shared-parts-joined-38`. No pull request is open.

| Point | State | What changed |
|---|---|---|
| 1. Window with typed text (`WebhooksPage`) | fixed now | Create and edit: the window closes with the answer, then the message, then the list is read. Two presses in a row send once (the form checks its fields first, so the second press came before the page was busy). A list read that began before a status was switched no longer turns it back. |
| 2. Questions (`RolesPage`, `WebhooksPage`) | fixed now | The question and its row go with the answer, then the message, then the read. Also for a webhook that somebody else had deleted already (404). Focus after a webhook deletion needs one line in `WebhookList.tsx`, see "Lines for files of others". |
| 3. Page busy until the read ends | fixed now, except `ResidencySwitch` (left, see the next row) | `RolesPage`, `ScimProvisioningPanel`, `McpProposalCeilingCard`, `ScriptAuthoringPage`, `ApproverDevicesSection`, `PartnerSendingDomainTab`, `ModelsCard`. |
| 3. `ResidencySwitch` | left: it is a switch | Its question closes with the answer already. The switch shows its new position and is free when the read has ended, which the brief allows. Only a test was added. |
| 4. Load errors kept as finished text | fixed now | The five pages keep the error and call `friendlyFetchError` when they draw. The function knows an `HttpError` by its status, and a status line such as "503 Service Unavailable" at any length. No new texts. |
| 5. Retry, then Edit | fixed now for models; **for connections it needs the lines below** | Retry goes through `savedThenRead`. `ConnectionsCard.tsx` is not in "Yours", so a saved *connection* still opens with its old values until those lines are in. |

## Deviations

- **Switches that stay busy until the read has ended:** the one of the saved model in `ModelsCard` (it still shows the old position) and `ResidencySwitch`. Every other model, and a question about it, is free.
- **`PartnerSendingDomainTab`** closed its question about a removal *before* the answer, so a refused removal lost it. It now stays until the answer.
- **`PartnerSendingDomainTab`** puts each answer into the list at once (new domain, check, removal, sender).
- **A sent test message** is only queued by the server, and nothing is stored before its result. The tab shows it as pending, reads for the result, and frees the button when a newer result is there, or after 2 minutes. Before, the button was free after the first read and the result could stay unseen.
- **`McpProposalCeilingCard`**: `onSaved` now gets the saved value, so that Save is off at once.
- **`PartnerAiModelsTab`**: the read after a saved feature default goes through `savedThenRead` too.
- **`ScimProvisioningPanel`**: after the token form goes, the focus is on "Create token" again. It was lost before.
- **`friendlyFetchError`**: a sentence that only begins with a 5 ("50 jobs are locked") is no longer taken for a server error.
- **Commits:** one for each point, plus one small correction of a test and one after the review.

## Checks

| Check | Result |
|---|---|
| All tests of `settings`, `webhooks`, `security`, `configurationPolicies`, `onedrive` and `lib` | 881 of 882 files passed; 15,696 tests passed, 1 failed (below), 1 todo |
| Every other web test that reads the source from disk | 128 of 128 files, 3,008 tests passed |
| `npx astro check` | 0 errors, 0 warnings in 7,174 files, on the last commit |
| `pnpm pre-pr` | 80 of 81 passed, the type checks of all packages among them. `golangci-lint` stopped at a missing C header (`pcap.h`). No Go file is changed. |
| On the last commit: all 226 files that read the source, and the tests of `webhooks`, `RolesPage`, `portalAccess` | 260 of 261 files passed; 5,663 tests passed, 1 failed (below), 1 todo |
| On the last commit: `PartnerSendingDomainTab`, `ScimProvisioningPanel`, `PartnerAiModelsTab*` | 49 of 49 tests passed |
| API, contract and integration tests | not run: no file outside `apps/web` changed |

- **The one failure is not from this branch:** `src/lib/i18n/keyUsage.test.ts` names `src/components/organizations/Pax8OrderBuilder.tsx:314` (a dynamic key without its `i18n-dynamic` mark). This branch does not change that file.
- The wide run came before the last commit, which changes only `PartnerSendingDomainTab`, `ScimProvisioningPanel`, their tests and one test fixture.
- One reviewer read the finished difference, one round. Its findings: the test message (fixed), the webhook focus (lines below), the focus after the token form (fixed).

## Seen red

On the old code, each for the right reason:

- Webhooks: create, edit, delete, delete after 404, and the switch during a read: the window was still open while the read ran.
- Roles: delete (question still open) and a second save during the read.
- Token form, both script cards, the MCP ceiling, approver devices (revoke, register): still busy while the read ran.
- Sending domains: 7 tests for removal, refused removal, add, save sender, clear sender, test message, check; and later the pending result of a test message and the focus after the token form.
- Models: the next question could not be confirmed while the first read ran.
- Load errors: 7 tests in which the language changes after the error, and 5 sentences of `friendlyFetchError`.
- Retry: a saved model opened with its old name; also a second Retry after a failed one.

Green from the start, so they only record what is there: refused changes of webhooks, roles and models, `ResidencySwitch`, "another model opens at once while Retry reads", and "a test message without any result is not waited for without an end".

## To look at in a browser

Slow down the network for all of them.

1. Integrations, Webhooks (two webhooks): edit one and save. The window goes, the message comes, the list follows. Follow a link at once: nothing is asked.
2. The same page, with the keyboard: delete the first webhook. Where is the focus? (Next row once the line below is in.)
3. Settings, Roles (two custom roles): delete one, then open the other at once and save it.
4. Settings, Script authoring (partner administrator): save the partner card, type on while it reads. What was typed stays.
5. Profile, approver devices (two devices): revoke the first with the keyboard. The focus is in the row of the second.
6. Partner settings, sending domains (two verified domains): remove one; send a test from the other and wait for its result.
7. Partner settings, AI models (two enabled models that are defaults): turn one off, and then the other while the list still reads.
8. The same tab: save a model while `/ai/models` fails, press Retry and then Details at once. It opens with the new name.
9. Security, Detection rules, in German, with the server answering 503: the sentence is German from the start.
10. An organization with portal SCIM: create a token with the keyboard; the focus is on "Create token", and the secret is above it. Is that noticed with a screen reader?

## Decisions for the owner

1. **Edit after a failed read, without Retry,** still opens the old values (models and connections); the page says above the list that the read failed. Recommendation: let a saved row wait until a read has worked, as a change of its own in `useOpenAfterRead.ts`.
2. **The server could store "pending"** when it queues a test message. Recommendation: yes, later; the wait in the tab could then go.

## Lines for files of others

**`apps/web/src/components/settings/aiModels/ConnectionsCard.tsx`, `PartnerAiModelsTab.tsx` and the test, together** (point 5 for connections). Applied here for a trial: the added test failed without them and passed with them, as did the tests of the card.

```diff
diff --git a/apps/web/src/components/settings/aiModels/ConnectionsCard.tsx b/apps/web/src/components/settings/aiModels/ConnectionsCard.tsx
index 6d638a9684..476c6a9cee 100644
--- a/apps/web/src/components/settings/aiModels/ConnectionsCard.tsx
+++ b/apps/web/src/components/settings/aiModels/ConnectionsCard.tsx
@@ -73,18 +73,22 @@ export default function ConnectionsCard({
   snapshot,
   onChanged,
   onPoll,
+  opening,
 }: {
   snapshot: AiModelsSnapshotDto;
   /** Reads the snapshot again. `false`: it failed, which the page says. */
   onChanged: () => void | Promise<void | boolean>;
   /** Quiet re-read used while a queued job is pending (never replaces the tab with an error). Defaults to onChanged. */
   onPoll?: () => void | Promise<void>;
+  /** What the tab's Retry goes through as well, so that a saved row waits for it. Its own without one. */
+  opening?: ReturnType<typeof useOpenAfterRead>;
 }) {
   const { t } = useTranslation('settings');
   const readAgain = async () => { await onChanged(); };
   const pollForJob = useJobPoll(jobFingerprint(snapshot), onPoll ?? readAgain);
   const [drawer, setDrawer] = useState<DrawerState>({ mode: 'closed' });
-  const { savedThenRead, openAfterRead } = useOpenAfterRead();
+  const own = useOpenAfterRead();
+  const { savedThenRead, openAfterRead } = opening ?? own;
   const [chooserOpen, setChooserOpen] = useState(false);
   const modelCount = (id: string | null) => snapshot.offerings.filter((o) => o.connectionId === id).length;
   const editing = drawer.mode === 'edit' ? snapshot.connections.find((c) => c.id === drawer.id) ?? null : null;
diff --git a/apps/web/src/components/settings/aiModels/PartnerAiModelsTab.retry.test.tsx b/apps/web/src/components/settings/aiModels/PartnerAiModelsTab.retry.test.tsx
index 2439c874f6..82708a6b1e 100644
--- a/apps/web/src/components/settings/aiModels/PartnerAiModelsTab.retry.test.tsx
+++ b/apps/web/src/components/settings/aiModels/PartnerAiModelsTab.retry.test.tsx
@@ -77,4 +77,13 @@ describe('Retry after the read that follows a save failed', () => {
     await reads[3]!(jsonRes(snapshot('New name', '2026-10-02T00:00:00.000Z')));
     expect(screen.getByTestId('ai-offering-display-name')).toHaveValue('New name');
   });
+  it('a saved connection opens once Retry has read it, with what was saved', async () => {
+    await renamed(`ai-connection-edit-${GW}`, 'ai-connection-openai-name', 'ai-connection-save');
+    fireEvent.click(screen.getByTestId('ai-models-retry'));
+    fireEvent.click(screen.getByTestId(`ai-connection-edit-${GW}`));
+    await act(async () => {});
+    expect(screen.queryByTestId('ai-connection-drawer')).toBeNull();
+    await reads[2]!(jsonRes(snapshot('New name', '2026-10-02T00:00:00.000Z')));
+    expect(screen.getByTestId('ai-connection-openai-name')).toHaveValue('New name');
+  });
 });
diff --git a/apps/web/src/components/settings/aiModels/PartnerAiModelsTab.tsx b/apps/web/src/components/settings/aiModels/PartnerAiModelsTab.tsx
index 824199c81b..7dc19f8a51 100644
--- a/apps/web/src/components/settings/aiModels/PartnerAiModelsTab.tsx
+++ b/apps/web/src/components/settings/aiModels/PartnerAiModelsTab.tsx
@@ -88,7 +88,7 @@ export default function PartnerAiModelsTab() {
       {/* The last good list stays, with a window that was opened meanwhile and its text. */}
       {error && loadError}
       <p className="max-w-prose text-sm text-muted-foreground">{t('aiModels.subtitle')}</p>
-      <ConnectionsCard snapshot={snapshot} onChanged={reload} onPoll={poll} />
+      <ConnectionsCard snapshot={snapshot} onChanged={reload} onPoll={poll} opening={opening} />
       <ModelsCard snapshot={snapshot} onChanged={reload} onPoll={poll} opening={opening} />
       {/* The tab's form card: the partner settings header Save sends its draft. */}
       <FormCard className=""><FeatureDefaultsCard snapshot={snapshot} onSaved={() => opening.savedThenRead(null, reload())} /></FormCard>
```

**`apps/web/src/components/webhooks/WebhookList.tsx`** (focus goes to the next row after a deletion):

```diff
                     key={webhook.id}
+                    data-focus-row={webhook.id}
                     onClick={() => onSelect?.(webhook)}
```

With it, this line in `WebhooksPage.closeFirst.test.tsx` can take the place of the one that only says that the focus is not lost. Tried here: it failed without the attribute and passed with it.

```diff
-    await waitFor(() => expect(document.body).not.toHaveFocus());
+    await waitFor(() => expect(document.activeElement!.closest('tr')).toHaveTextContent('Other relay'));
```

**`apps/web/src/components/organizations/Pax8OrderBuilder.tsx:314`** (the failing test above):

```diff
-message: t(stillOpen ? 'pax8.errors.orderChanged' : 'pax8.errors.submitNotKnown')
+message: t(/* i18n-dynamic */ stillOpen ? 'pax8.errors.orderChanged' : 'pax8.errors.submitNotKnown')
```

Documentation: nothing to change.

## Release note

Windows and questions in Webhooks, Roles, Script authoring, approver devices, sending domains, AI models and portal SCIM now finish as soon as a change is saved, without waiting for the list to load again. Load errors on the security pages and on Breeze defaults appear in your language. After a failed refresh in AI models, Retry no longer lets a model that was just saved open with its old values.

## Pull request text

**Title:** fix(web): windows close when the change is saved, and load errors follow the page's language

**Body:**

Refs #14905

When the server has answered, the window closes, then the message appears, then the list is read.

- **Webhooks and roles:** windows and questions no longer wait for the list. A second press sends nothing twice.
- **Settings:** the token form, script authoring, the MCP ceiling, approver devices, sending domains and AI models are free with the answer. A switch that still shows its old position stays busy until the read has ended.
- **Sending domains:** a refused removal keeps its question. A sent test message stays pending until its result is there.
- **Load errors:** five pages keep the error and word it when they draw. `friendlyFetchError` knows an `HttpError` by its status and server status lines at any length.
- **AI models:** Retry counts as the read that a saved model waits for.

Settings rule 9: no setting is added or moved.

Tests: each window and question has a test in which the read is held open.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mj2zQW1Nrg1gFeQ8nk
