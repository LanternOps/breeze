# Handoff: buttons that save or check keep the focus

Branch `fix/keys-saving-buttons`, from `origin/fix/shared-parts-joined-30` (`8c4aafd201`). No pull request is open. Nothing under `apps/api` was changed.

| Point | Part | Result |
|---|---|---|
| 1 | VM restore wizard: Start | fixed now |
| 1 | Backup profile: Save | fixed now while it works and after a refusal. After a successful save the editor closes, and the page around it does not place the focus: lines below (`BackupProfilesTab.tsx`) |
| 1 | Cloud backup wizard: Save, Back, Grant Access | fixed now |
| 1 | Stripe: Save key, Refresh, Disconnect | fixed now; after connect and disconnect the focus is on the heading of the card |
| 1 | Snapshots: hold, immutability, Refresh | fixed now; when the pressed button is off afterwards (a hold that is set), the focus goes to the Reason field |
| 1 | Hyper-V and SQL Server: Run discovery / Discover | fixed now; when the first result replaces the empty page, or the device went offline, the focus goes to the heading |
| 1 | Hyper-V: "Ask the host again" | fixed now; when the answer takes the notice away, the focus goes to the heading |
| 1 | SentinelOne, Huntress: Save, Sync; Pax8: Save, Test, Sync | fixed now, also for the first connection, where the emptied credentials switched Save off for a moment. SentinelOne and Huntress have no Test button |
| 1 | AI models: Refresh | fixed now |
| 2 | Folder name in Snapshots | fixed now: the focus goes to the path above the table, which is a heading now |
| 3 | Check now, Run verification, Activate, List, Delist, Edit | fixed now |
| 4 | Connections: a result that nobody hears | fixed now: the cards stay while the page reads again. A result that came while "problems only" hid the card is put into the region a moment after the card is there |
| 5 | Name of the list of Hyper-V hosts | fixed now in all 8 languages |

## Deviations

- **VM restore, lost answer.** While a start has no answer, Start used to be `disabled`. It is `aria-disabled` with the same guard now, or the focus would go at the moment the answer is lost. Three older expectations in `VMRestoreWizard.test.tsx` now ask for that state and that a press sends nothing. What is restored, the questions and the requests are the same.
- **Older tests that asked for `disabled` in the waiting state** ask for `aria-disabled` now: two tests in `SecurityIntegration.test.tsx`, two in `C2CConnectionWizard.test.tsx`.
- **English text of point 5.** "Discover Hyper-V host" is worded as an instruction too, so it is "Hyper-V host to discover" now, like "Device to discover" for SQL Server.
- **No new key for point 3.** The names use the text that is there: `settings:orgRecordControls.named` ("{{action}}: {{name}}", with the French space). So no count in `translationCoverage.test.ts` changed.
- **Activate and Run verification** add the number of the revision, "(Revision 2)", when two revisions of a provider have the same address or model. Otherwise two buttons would still have one name.
- **SentinelOne and Huntress: Save waits until the connection was read again**, as Pax8 did already. Before, it could be pressed between the answer and that read.
- **Connections: a second read that fails** keeps the cards and says the error above them. Before, the cards went. A 403 still takes everything away. Refresh sends nothing while a read runs.
- **Snapshots: Refresh with an empty list** keeps the page. Before, the page gave way to the loading sign, and the button with it.
- **New small parts:** `backup/useKeptFocus.ts` (for a button that is off or gone after its work) and `backup/useDiscoveryFocus.ts` (the two discovery pages). The shared `useListFocus` and `useFocusAfterAction` need the button to leave the page; here it can stay and be off. `useListFocus` around a page that holds an `ObjectList` was tried and taken out again: it overrode the list's own rule. `testUtils/waitingButton.ts` holds what the tests ask of a waiting button.

## Left

- **First SentinelOne or Huntress connection, saved, and the read after it fails:** the form gives way to the error page and the focus falls to the page. Rare, and it was so before. The error page belongs to the whole panel, not to the connection card.
- **Connections: a Refresh that is answered with 403** replaces the whole tab; the focus falls to the page, as before.
- **List and Activate of the AI provider catalog** are still `disabled` while their request runs. The brief names this file for point 3 only. See decision 1.

## Checks

All on the last commit of the branch, `5bc1848210`:

- **Web tests:** 397 of 397 files, 9517 tests passed, 1 todo. That is every test file of the folders `backup`, `c2c`, `integrations` and `admin` (176), every web test that reads the source from disk (217, some in both), and `src/lib/i18n`. The rest of the web tests was not run apart from what `pnpm pre-pr` picks.
- **`npx astro check`** in `apps/web`: 0 errors in 7043 files.
- **`pnpm pre-pr`:** 71 passed, 0 failed, 0 skipped.
- Node was 22.24.0; the repository asks for 22.23.4.

API tests, contract tests and integration tests: none apply, no route or service was changed.

## Seen red

- **Before any change, green:** "two presses in one moment send one request" for Start in the VM wizard, for the four hold and immutability buttons, and for Stripe's Disconnect. Green after the change too.
- **Red first, because the button was `disabled`:** the focus tests of every button in point 1. jsdom keeps the focus on a disabled button and a browser does not, so the tests ask that the button is not `disabled`, that it has `aria-disabled`, and that it has the focus.
- **Red first, no such element:** the path above the table (point 2).
- **Red first, wrong name:** "Check now", "Edit" and the catalog buttons (point 3).
- **Red first, card gone or region already filled:** the Connections tests (point 4).
- **Red first:** the name of the host list in 8 languages (9 tests, point 5).
- **From the review, red first:** after "Clear filters" in the Hyper-V list the focus went to the heading of the page and not to the search; a failed Refresh of an empty Snapshots list; a press on an empty place while a hold is set. The test for the vanishing "Ask the host again" was green already before that round.

## Review

One reviewer read the finished difference, one round. It found no second request, no button stuck in the waiting state and no changed request or question. Fixed: the two nested focus rules on the Hyper-V and SQL Server pages, the path that had become bold, the failed Refresh of an empty Snapshots list, and the focus taken from a person who had pressed on an empty place. The rest is under "Left" or "Lines for files of others".

## To look at in a browser

Nothing was looked at in a browser. Use the keyboard only, and a slowed network so that the waiting state can be seen.

1. **VM restore wizard** (Backup, Restore; a VM backup and an online host): press Start. The focus ring stays on Start, the button is pale, a second Enter does nothing.
2. **Snapshots** (one snapshot without a hold): give a reason, press "Apply legal hold". The ring stays, then goes to Reason. Repeat with Release, Apply immutability and Release app immutability, each with its question.
3. **Snapshots, a folder in a folder:** press the folder name in the table. The path has the focus ring; the next Tab goes to the restore link and then into the folder. The path looks as before (not bold). At 390 px the path wraps.
4. **Snapshots, no snapshot at all:** Refresh keeps the page. With the network off: "Try again" has the focus.
5. **Hyper-V and SQL Server** (one online device with a policy and no machine or instance yet, one with some): Run discovery on the empty page; after the first result the heading has the focus. Stop the agent and discover again: the button stays or, if it is off, the heading has the focus.
6. **Hyper-V, an action without an answer** (stop the agent while a VM starts): "Ask the host again" on the page and in the opened machine.
7. **Backup profile:** Save with a name that is taken.
8. **Cloud backup wizard** (preview feature `c2c_backup`): Save with wrong credentials; Back while it saves; Grant Access with Microsoft.
9. **Stripe** (Integrations; a test key): Save key, Refresh, Disconnect.
10. **SentinelOne, Huntress, Pax8** (a partner without the connection, then with it): the first Save, Update, Sync; Test for Pax8.
11. **Admin, AI models:** Refresh. With a screen reader, the Edit buttons name their model.
12. **Admin, AI provider catalog** (one provider with two revisions): the names of List, Delist, Activate and Run verification.
13. **Admin, System, Connections, with a screen reader** (the two Microsoft 365 connections): Check now, then Refresh at once: the result is read. Check now, then tick and untick "Show problems only": the result is read once the cards are back.

## Decisions for the owner

1. **List and Activate in the AI provider catalog lose the focus while they work**, like the buttons of point 1. Recommendation: change them the same way in the next round; it is a small change.
2. **The green and red results of Snapshots, Hyper-V, Huntress and the Save of SentinelOne have no `role="status"`**, so a screen reader does not read them. Recommendation: yes, in one round for all four.
3. **A Refresh of Snapshots that fails while snapshots are shown says nothing.** It was so before. Recommendation: the shared `ReadFailed` above the list.

## Lines for files of others

**`apps/web/src/components/backup/BackupProfilesTab.tsx`**: after a save or Cancel the editor goes and the focus falls to the page. Rename the component to `ProfilesPage`, without `export default`, and put around it:

```tsx
import { useListFocus } from "../shared/list/useListFocus";

/** Around the list, the templates and the editor: the focus finds a place in the one that is shown. */
export default function BackupProfilesTab() {
  const { t } = useTranslation("backup");
  const root = useRef<HTMLDivElement>(null);
  useListFocus(root, t("profiles.title"));
  return <div ref={root}><ProfilesPage /></div>;
}
```

Not tried. Check the focus after "Clear filters" in the list. On the Hyper-V page this same wrapper overrode the list's own rule. If it does here too, use `backup/useKeptFocus.ts` with `hold` in `onSaved` and `land` on the heading.

**`apps/web/src/components/backup/useUnansweredRestore.tsx`**: after the confirmed "allow another start" the notice goes with its button, and the focus falls to the page. The useful place is Start. Give the notice an `onAllowed?: () => void` and call it:

```tsx
onConfirm={() => { endRestoreStart(start.at); onAllowed?.(); }}
```

`VMRestoreWizard.tsx` and the wizard for files then put the focus on Start when the dialog has closed.

**Documentation:** no page of `apps/docs` names the texts that changed. No lines needed.

## Release note

Buttons that save, check or start something keep the keyboard focus while they work and afterwards. This holds for VM restore, holds and immutability, backup profiles, Hyper-V and SQL Server discovery, cloud backup connections, Stripe, SentinelOne, Huntress, Pax8 and the AI models page. Opening a folder in Snapshots puts the focus on its path. Buttons that looked alike to a screen reader now name what they are about.

## Pull request text

**fix(web): buttons that save or check keep the keyboard focus**

## Summary

- Buttons that save, check or start something stay in the page while they work (`aria-disabled` with a guard, not `disabled`), so the keyboard focus stays on them. A second press still sends nothing. When the button is gone or off afterwards, the focus goes to the next useful place.
- A folder opened in Snapshots puts the focus on the path above the table.
- "Check now", "Run verification", "Activate", "List", "Delist" and "Edit" name their object.
- The Connections page keeps its cards while it is read again, so the result of a check is read out.
- The list of Hyper-V hosts has a name instead of an instruction, in all 8 languages.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the buttons of the backup, integrations and admin pages

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass
- [x] Added new tests
- [ ] Manual testing

Each focus test was seen red first. For restores, holds, immutability and the Stripe disconnect, a test that two presses send one request was green before and after the change.

397 web test files, `astro check` and `pnpm pre-pr` pass. Not looked at in a browser yet.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] `docs/agents/ui-coherence.md`, section 6: no new page, table, overlay, tab strip, search box or formatter. Shared parts used: `useListFocus`, `StateRegion`, `ConfirmDialog`.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MkzqFDZxpRxqYVj7No
