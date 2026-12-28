# Handoff: wave W2, a saved group is never wider than the list

**PR:** #15730 https://github.com/LanternOps/breeze/pull/15730 (branch `feature/15690-device-questions-on-devices-list/wave-15696`, to `main`, ready, not merged)

## The contract

`PageRule` and `DeviceFilterToolbarProps.pageRule` are as the plan writes them. `PageRule` is defined in `DeviceGroupMenu.tsx` and re-exported from `DeviceFilterToolbar.tsx`; import it from the toolbar. `DeviceGroupMenu` also takes `pageRule`.

**For W3:** the test of the page's own filter is `canBeGroupRule` in `list/DeviceListView.tsx`. That is the place to accept a fact with `inRules: true`. The toolbar asks nothing about the catalog itself, so W3 does not need to edit it.

## What the plan asked for

| Item | State |
|---|---|
| The rule is the page's filter and the person's, page first | done |
| The dialog shows both parts | done, tested with the real dialog |
| Off when the page's filter cannot be a rule, and names it | done: OneDrive, a finding's members, a software title, a nested field, a list fixed to a group by scope |
| Off while the address names a group (`group=`) | done; it names the group, or says "Device Group" when the page has not read its name |
| Off while a search is typed, or the class is Network or Manual, naming what to remove | done |
| Class All and Agent do not block | done, also for a page that opens on All and for agent-only pages |
| Sort, columns and page size still listed as not saved | done |
| A list without a page filter behaves as before | done |
| Offered on a page with only its own filter; New group starts empty without a rule | done |
| `listStateNotSaved.ts` loses search and class; the toolbar no longer lists the page filter as not saved | done |
| Three sentences in eight locales | done, plus three more (below) |

## Deviations

1. **Update group** is not offered on a page with its own filter. It wrote only the person's part, so the group could hold more than the list. "Save as new group" stays, with a sentence that says to update the group's rule on the Devices page.
2. **Status and "no critical alert"** mean something else in a group than in the list. The list shows a device with a running maintenance lease as in maintenance, and counts acknowledged critical alerts as open; a group reads the stored status and active alerts only (`deviceListQuery/listFields.ts` says that this is on purpose). So "Status is Online" can give a group with devices that the list left out. The create and update dialogs now name this, only for conditions where it can add devices. It is **not** blocked.
3. Six new sentences, not three, because of 1 and 2. Two unused labels were removed.
4. New test file `listStateNotSaved.test.ts`.
5. `DeviceGroupFormDialog.tsx` needed no change.

## Decisions for the owner

1. Is naming the Status and critical alert difference enough, or should saving be off for those conditions, or should groups read them as the list does? The last one changes the members of existing groups. I chose to name it: blocking would stop "Status is Online", a common rule. **Until this is decided, "the group holds the same devices as the list" is not true for these two fields**, so I left that half sentence of the plan out of the release note.
2. One typed character already blocks saving, although the list searches from two. The plan says "while a search is typed", and it is the safe side.
3. New group in Add filter opens empty while a search or another class is active, as the plan says. A disabled entry with the reason would be the alternative.
4. With one organization in view, Update group on a partner-wide group still changes the rule for every organization. That is how it worked before; the dialog says that the rule applies everywhere the group is used.

One private note for the orchestrator: `apps/api/src/services/deviceListQuery/listFields.ts`, beside `apps/api/src/services/filterEngine.ts`.

## What to look at in a browser

1. Open a site, tab Devices. Groups, Save as group. The dialog's rule holds the site. Save, then compare the group's number with the list's (agents only).
2. On the same tab add a filter (Servers) and save again: the rule holds the site, then the role.
3. Type a search: Save as group is off, and its tooltip says to remove the search text. Remove it: on again.
4. On Devices choose Network, then Manual: off, and the tooltip names the class. All and Agent: on once there is a filter.
5. Open `/onedrive` and a software title's devices: off, and the tooltip names the page's filter.
6. Device groups, a partner-wide group, Show members, Groups: the tooltip names the group. The same on `/devices#group=<id>`.
7. On a site's Devices tab: Groups, the pencil of a group, then add a filter. "Save as new group" is there, "Update group" is not, and the text says where to update it.
8. On Devices filter Status is Online, Save as group: "Not saved with the group" names maintenance.
9. Read the tooltips in German and one other language.

## Review

Review run: in-session reviewer subagent. It found one serious thing, the Status and critical alert difference (deviation 2). Low findings: a fact of the page's data that the page does not offer as a filter passes the web check when a link names it, and the server should refuse the save with an error (left, because W3 owns that part; inferred from the code, not run); one character of search blocks (left); a test that would pass without the page's default class (a Network case was added). The dialog notes were written after that review and had no second one.

## Checks

| Check | Result |
|---|---|
| Web tests: every file that names the device list, its toolbar or its group menu, plus i18n, locales and the `no-` guards | 124 files, 2,827 tests passed |
| `pnpm pre-pr`: ESLint, Node contracts, web typecheck | 60 passed, 0 failed, 0 skipped |
| Merge of `origin/main` before the last push | clean; three release files, none under `apps/web`; the checks were not run again after it |
| CI on the PR | not awaited |

## Seen red

- 34 tests before the main change: no combined rule, saving possible under search, class, `group=`, scope and page-only filters, and the missing sentences.
- 20 tests before the dialog notes. 13 of them failed only because the function did not exist yet; the toolbar and Update group tests failed on the missing note.
- Green from the start, so guards and not proof: a group shown by reference on a page with its own filter; a search of spaces; class All; a page that opens on Network (added after the change).

## Refused calls

None.

## Not verified

- Nothing was seen in a browser.
- The whole API and web unit suites and the integration suites were left to CI. No API file changed, so no contract suite was run beyond those in `pnpm pre-pr`.
- No saved group was compared with the list on a real database.
- Translations were not read by a native speaker.

## Release note

Saving a filter as a device group now includes the page's own filter. While a search or a device class outside agents is active, saving is off and says what to remove.
