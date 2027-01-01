# Keyboard and screen reader: the loose ends

Branch `fix/keys-loose-ends`, from `fix/shared-parts-joined-30`, with `fix/shared-parts-joined-31` merged in once (merge commit, before points 13 to 16). No pull request is open.

| # | Point | Result |
|---|---|---|
| 1 | Pax8 companies: a choice is a draft until Save | fixed now |
| 2 | The sign-in field of an approval keeps the focus | fixed now |
| 3 | Approve and Deny of a script request name the request | fixed now |
| 4 | Sites: focus, errors, form | fixed now |
| 5 | Sending domains: a failed read | fixed now |
| 6 | A preview feature that is no longer offered is switched off | fixed now |
| 7 | Lists in a backup profile and a backup policy | fixed now |
| 8 | Alerts without devices, for a person who may not add one | fixed now |
| 9 | An open question to deny outlives its list | fixed now; cannot be seen in the app today (see Deviations) |
| 10 | Words that are no longer true, and wrong ones | fixed now, 8 languages |
| 11 | Documentation, four pages | fixed now |
| 12 | The menu in a device cell | fixed now; no list hands actions to this cell today (see Deviations) |
| 13 | Tags of a device | fixed now |
| 14 | Linking a manual asset | fixed now |
| 15 | Reply to a ticket in the dock | **left**: the wrapper alone makes it worse. It needs one line in `layout/DockShell.tsx`, which is not in my files. Tested lines are below |
| 16 | Documentation, three pages | fixed now |

## Deviations

- Two files stand elsewhere than the brief says: `settings/portalAccess/PortalAccessRequestsList.tsx` and `shared/list/DeviceCell.tsx`. I changed them there.
- Point 3: the request follows the visible word as hidden text (", <request>"). `approvals:denyNamed` was not used, because Spanish and Portuguese write the two buttons with other words, and a name has to contain the visible word.
- Point 7: "Remove: <entry>" is put together from `common:actions.remove`, as `ReportBuilder.tsx` does it, because no key was to be added. After an entry is removed the focus still falls to the page body; that was not part of the point (Decisions, 1).
- Point 8: until the permissions are known, the page shows neither the button nor "ask an administrator".
- Point 9: the only page that shows this list mounts it anew for each organization, so the fault could not be reached there. The change protects the list itself.
- Point 10: no other key was touched. `tr-TR/integrations.json` has more texts with "harita" in the sense of a geographic map (for example `companyMapped`, `siteMapped`).
- Point 11: the ticket table already had the arrow keys in the row of `j` / `k`; I added only Home / End. The SentinelOne and Huntress texts say "set the list back to **Select organization**", which is what stands on the page, in place of "clear the selection".
- Point 12: `DeviceCell` is used in many lists, but none passes `rowActions`. A row that opens on a click and passes them must leave out `[data-row-menu], [role="menu"]`, as `remote/SessionHistory.tsx` does. The component says so.
- Point 13: besides the brief, nothing in the editor changes while it saves, and Add gives the focus back to the field. Both came from the review.
- Point 4, also from the review: Cancel in the site form waits while it saves, and a wrong field is tied to its error text.
- The test of point 13 in `DeviceInfoTab.editRecord.test.tsx` was adapted in a commit of its own after the change. Commit `0d2a5c9cb1` alone has one failing test.

## Checks

| Check | Result |
|---|---|
| Web tests: the folders `integrations`, `approvals`, `ai`, `settings`, `admin`, `configurationPolicies`, `backup`, `alerts`, `devices`, `shared`, `lib/i18n`, `locales`, and all 218 test files that read the source from disk | 1533 of 1533 files, 28381 tests passed |
| After the fixes from the review: `organizations`, `settings/Site*`, `DeviceTagsCard`, `TicketReply*`, `KeyboardShortcuts*`, `lib/keyboard` | 61 of 62 files, 1181 of 1182 tests passed |
| `npx astro check` in `apps/web` | 0 errors, 0 warnings |
| `pnpm pre-pr` | 72 passed, 0 failed, 0 skipped |
| API tests that read the docs index | 3 of 4 files, 64 of 65 tests passed |

Both failures come from the joined branch, not from this work:

- `lib/keyboard/characterKeyShortcuts.test.tsx`: the exact lines are below.
- `apps/api/src/services/mcpGuidancePromptTools.test.ts`, "publishes every domain and the full per-feature settings reference": `features/ai-tools.mdx` and `services/aiToolsConfigPolicy.ts` differ in the settings of the sensitive data feature. This branch changes neither file.

No route or service was changed, so no contract or integration suite was run. The whole web suite was not run (1533 of about 3570 test files, and the second row). One reviewer read the finished difference once; what was right is fixed or stands below.

## Seen red first

- 1: 27 of 222 tests. 2 and 3: 5 tests in 3 files. 4: 5 of 27. 5: 3 of 20.
- 6: 2 of 18 (the focus was on the body).
- 7, 8 and 9: 8 of 162 (7: no name for the field or the bins; 8: the button was there; 9: the question was still open).
- 10: 2 of 6 (the English texts). The other languages and the three corrected buttons have no test of their own.
- 12: 1 of 18 (the click did not reach the document).
- 13 and 14: all 8. One of the two of point 14 failed through a fault in the test, not through the page; the other for the right reason.
- From the review: 4 new tests, for Add, the editor during a save, Cancel, and the field errors.
- 15: see below. 11 and 16 are text.

## To look at in a browser

Nothing here was opened in a browser. jsdom does not take the focus from a button that becomes `disabled`, and it knows no widths.

1. Pax8 connected, at least two companies, one of them mapped. In the company's organization list press the arrow key down twice: nothing is sent, the row says "Not saved". Save on the mapped one asks; the focus is then in the row.
2. An approval that asks for a password or a code. Send a wrong one by Enter: the focus stays in the field.
3. Two pending script requests in the approvals. A screen reader says "Approve, <request>" and "Deny, <request>".
4. Sites with two sites: delete one by keyboard, the focus goes to the row that took its place. Add one with a throttled network: the button keeps the focus, Cancel looks off.
5. Sending domains with one domain: block the request and wait for the next reading. The domain stays, with a warning and Retry.
6. A partner with a preview feature switched on that can no longer be previewed: switch it off. The focus is on the page title.
7. A backup profile with files, SQL and Hyper-V on, and a backup policy: a screen reader names each field by its list and each bin by its entry.
8. Alerts in an organization without devices, once with and once without the permission to change organizations.
9. A device with three tags, by keyboard: remove the middle one, add one with Add, Escape, Save. On a phone width the buttons stay in one line.
10. A manual asset without a link: choose a device and press the link button with a throttled network. The focus stays on it.
11. The quarantine question in Spanish and Turkish with a device's name in it.

## Decisions for the owner

1. **After an entry is removed from a backup list, where does the focus go?** Recommendation: as for the tags of a device, to the next "Remove", otherwise to the field. Small change in `PathList`.
2. **Sending domains stops its own reading after one that failed, until Retry.** It was so before, and the page now says that the list may be out of date. Recommendation: let it go on by itself, with a longer pause after each failure.
3. **Other controls of sending domains are `disabled` while a request runs** and can lose the focus (lines below). Recommendation: a small package of its own.

## Lines for files of others

**Point 15.** In the reply box the first `input` is the hidden one for files. `DockShell` takes the first field inside `data-dock-field`, so with the wrapper alone the focus goes to an element that cannot take it, and no longer to the dock. With both lines the test below passes, together with the tests of `DockShell` and `TicketReplyTool` (65 tests, 6 files).

`layout/DockShell.tsx`:
```ts
const FIELD = ['textarea', 'input:not([type="file"])'].map((tag) => `[data-dock-field] ${tag}:not(:disabled)`).join(',');
```
`tickets/TicketReplyTool.tsx`, around `<TicketComposer … />`:
```tsx
<div data-dock-field className="contents">
  <TicketComposer … />
</div>
```
New test `tickets/TicketReplyTool.dock.test.tsx`:
```tsx
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({ can: () => true }),
}));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));

import { releaseDock, claimDock, useDockStore } from '@/stores/dockStore';
import { resetTicketSessionStoreForTests, useTicketSessionStore } from '@/stores/ticketSessionStore';
import DockShell from '../layout/DockShell';

const ticket = { id: 't1', description: 'Opening message', submitterName: 'Alex', submitterEmail: 'alex@example.com', createdAt: '2026-12-13T12:00:00Z', comments: [] };

function Toggle() {
  const open = useDockStore((s) => s.active === 'ticketReply');
  return <header><button type="button" aria-pressed={open} onClick={() => (open ? releaseDock('ticketReply') : claimDock('ticketReply'))}>Reply</button></header>;
}

afterEach(() => {
  cleanup();
  resetTicketSessionStoreForTests();
  useDockStore.setState(useDockStore.getInitialState());
});

it('opened from the header with the ticket loaded, the cursor is in the reply', async () => {
  fetchWithAuth.mockImplementation(async () => new Response(JSON.stringify({ data: ticket }), { status: 200 }));
  useTicketSessionStore.getState().carry({ ticketId: 't1', orgId: 'o1', number: '123', subject: 'Printer' } as never);
  await useTicketSessionStore.getState().refresh();
  render(<Toggle />);
  render(<DockShell />);
  const toggle = screen.getByRole('button', { name: 'Reply' });
  if (toggle.getAttribute('aria-pressed') === 'true') await userEvent.click(toggle);
  await userEvent.click(toggle);
  await waitFor(() => expect(screen.getByTestId('ticket-composer-input')).toHaveFocus());
});
```

**`lib/keyboard/characterKeyShortcuts.test.tsx`, "off: queue single keys do nothing but Escape still works".** It fails on both joined branches, without my changes to it or to what it tests: since the ticket keys were changed on purpose, the arrows and Enter work with the setting off. In place of the loop and the first expectation:
```ts
for (const k of ['a', 'j', 'k', 'r', 'n', 'e', 'o']) press(k);
expect(h.onMove).not.toHaveBeenCalled();
```
and at the end:
```ts
press('ArrowDown');
expect(h.onMove).toHaveBeenCalledWith(1);
press('Enter');
expect(h.onOpen).toHaveBeenCalledTimes(1);
```

These lines were run in place and passed (6 tests), then taken out again.

**`apps/docs/src/content/docs/features/ai-tools.mdx`**, the line of the sensitive data feature: copy the present text from `POLICY_FEATURE_INLINE_SETTINGS_REFERENCE` in `apps/api/src/services/aiToolsConfigPolicy.ts`, then build the docs index again.

**`apps/docs/src/content/docs/features/distributor-integrations.mdx`** (Pax8 now has Save, point 1):
- In "Companies", after "Map each Pax8 company to a Breeze organization (or leave it unmapped).": `Click **Save** beside the organization. Until then the row reads **Not saved**, and **Discard** puts the old choice back.`
- In the paragraph "To connect again", in place of "Set its organization to **Unmapped** in the **Company mapping** table,": `Set its organization to **Unmapped** in the **Company mapping** table and click **Save**,`

**`locales/*/integrations.json`, `pax8Integration.mapCompany`**: nothing uses it any more; it can go in all 8 languages.

**`settings/sendingDomains/`**: `disabled` while a request runs, in `AddDomainForm.tsx` (lines 50 and 59), `DomainStatusPanel.tsx` (145, 156, 167), `TestSendControl.tsx` (32) and the fields of `SenderIdentitiesForm.tsx` (180, 194, 213, 230). `aria-disabled` and a guard instead, as the Save of `SenderIdentitiesForm.tsx` has it.

**`organizations/…/useSiteCrud`**: an organization changed while a save runs lets the older call read the old organization's sites last. Read in the code, not reproduced; the open window covers the switcher.

One private note for the orchestrator: `PortalAccessRequestsList.tsx`.

## Release note

Keyboard and screen reader: the focus stays where you work when you save tags, sites, mappings and approvals. An organization chosen for a Pax8 company is saved only when you click **Save**. Fields and buttons in backup lists, tags and script approvals say what they belong to. The sending domains page keeps its list when it cannot be read again, and says so. Without devices, the Alerts page offers Add Device only to people who may add one.

## Pull request text

**fix(web): keyboard and screen reader, the loose ends**

Refs #14905

Small faults that the finished keyboard packages left, one commit for each.

- **Pax8 companies:** choosing an organization is a draft until Save, as for Huntress and SentinelOne. Before, each arrow key sent a mapping or opened a question.
- **Focus stays in place** in the sign-in field of an approval, on Sites, after a preview feature is switched off, in a device's tags and on the link button of a manual asset.
- **Names:** Approve and Deny of a script request, the lists of a backup profile and a backup policy, Save and Cancel of the tags.
- **Errors:** sending domains keeps its list when a later read fails; a wrong field in the site form is tied to its message.
- **Permissions:** the Alerts page without devices offers Add Device only with `organizations:write`.
- **Device cell:** a click in its menu reaches the page's router.
- **Words:** which keys work without the character-key shortcuts (8 languages), the quarantine question in Spanish and Turkish, "Unmap" in Turkish.
- **Documentation:** seven pages, and the docs index built again.

No migration, no API change except the built docs index. No new setting.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
