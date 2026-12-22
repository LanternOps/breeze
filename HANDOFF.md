# Handoff: the shared record layout's gaps (Refs #14884)

Pull request: #15061, branch `feature/14884-shared-ui-parts/record-layout-gaps`, base `main`. This branch holds only this file on top of it.

## Verdict per point

| # | Point | Verdict |
|---|---|---|
| 1 | Banner spacing | Done, for every page. Each banner has a box; 12 px between them; an empty one and an empty block draw nothing. |
| 2 | Tab id prefix, test ids | Done: `tabIdPrefix` (`''` gives `tab-<id>`), `tabStripTestId`, `testIds.breadcrumbLink`. The link's id is set on the last breadcrumb link from the header, because `Breadcrumbs` takes no test id and is outside this task. |
| 3 | Scope line describes the primary action | Done, on request: `describedByScopeLine` on the action. Scope line first, then the blocked reason. The id is on the sentence, so its button is not read with it. |
| 4 | Scope line without names | Done, for every page. No line until each name in it is known. |
| 5 | `ActionMenu` keys | Done. Enter worked before. ArrowDown on the closed trigger opens the menu and focuses the first item; Escape on the trigger closes it. |
| 6 | Hint on an action that can run | Done: `hint` on `RecordAction`, `recordAction` overrides and `ActionMenuItem`. A blocked action shows its reason in its place. The button in front does not draw it. |
| 7 | Focus after an action | Done, for every page, for actions that the header runs. |
| 8 | Long title | Done, on request: `heading.clamp`. Two lines below `md`, one from `md`, as the device page has it. |
| 9 | "=" in a selection | Done, for every page. |
| 10 | Click on the open tab | Done, on request: `clearSelectionOnReselect`, and `openTab(id, ownKeys, { clearSelection: true })` for a page that keeps the tab itself. |
| 11 | Back and Forward | Done, for every page that uses `RecordHeader` or `useRecordHash`. |
| 11, addition | Entries without router state | Done. Seeded when the page mounts, after each `hashchange`, and before the router leaves. The writers are untouched. |

## Workarounds that can go now

**Organization (#15044)**
- `OrgMoreMenuKeys`: gone, the menu has the keys.
- `RecordTabs testIdPrefix=""` with the page's own `useRecordHash` / `useActiveRecordTab`: `tabIdPrefix: ''` replaces it. Check first: the page also draws the report history above the strip when archived and remounts `RecordTabs` with a `key`; that part may still need `body`.
- Its own scope line and its tie to "Work in this org": `scope.line` with `describedByScopeLine`. The wording and test id have to be passed; its test compares `aria-describedby` with the chip's own id and has to follow.
- Stays: its own status pill (hidden "Status:" text), Settings and Send message in view.

**Flow (#15042)**
- The one-node banner wrapper with `space-y-3` in `flowRecordHeader.tsx`: pass the banners one by one.
- The lost test ids: `testIds.breadcrumbLink: 'flow-back'`, `tabStripTestId: 'flow-tabs'`.

**Policy (#15043)**
- Restore can have its line again: `hint` with `restoreHint`.
- It uses `RecordHeader` without `RecordPage`; points 1, 4, 7 and 11 reach it all the same.
- Its raw `location.hash` write can stay.

**Device (#15046)**
- `useDeviceTitleFit`: `heading: { clamp: true }`.
- Its own `claimSamePageHistory` effect **can go, and should**: it does not decline while the router is on its way to another page, so it defeats the layout's check. Tried locally: without it, all the history steps below pass.
- `seedRouterHistoryState()` after its hash write can go; the layout does it.
- The `hashTab` override for `#scripts/view=all` can go (tried locally: same tab, same panel).
- `switchTab`: `place.openTab(tab, ownKeys, { clearSelection: true })`.
- Stays: the status in `heading.edit`, the location as a fact.

## Checks

- Web, on this branch: shared parts, sites, workspace, remote, site list, ticket header, guards, locales, i18n: 253 files, 3,643 passed.
- Web, on local merges with the page branches: organization 105 files / 1,572 passed, flow 98 / 1,542, policy 168 / 2,515, device 438 / 6,664.
- The page-branch suites ran before the review fixes; the branch's own suites and the browser runs ran after them.
- API contract suite: 284 files, 9,464 passed, 3 skipped.
- `pnpm pre-pr`: 57 passed. `astro check`: 0 errors. ESLint on the record folder: clean.
- Not run here, left to CI: the whole web and API unit suites, the API typecheck, the integration suites.

Chromium, router of the app, stubbed API:

- History script (a page before the record, A, a tab, Back, Forward, raw hash write, B, Back, Forward, back out) on site, organization, flow, device and policy: passes on all five. On the organization and policy branches without this change it fails at Back and Forward between tabs, at the state after a raw write, and at "Back shows A".
- Each page branch merged locally, compared element by element at 375 and 1280 px with the same branch before the merge: nothing moved. The banner wrapper of the flow page has a box now; its content is where it was. Screenshots looked at. The merges were not pushed.
- A temporary probe page, deleted: banner gap, empty banners, clamped title, hint as description, ArrowDown, Enter, Escape, heading focused after the last action.

Seen red first: each point has tests that failed on the unchanged source for the reason meant. Enter in point 5 was green from the start. The review fixes were seen red too.

Review run: in-session reviewer subagent, one round. One medium and five low findings, all fixed.

## Not verified

- Firefox, Safari, a real screen reader, touch.
- A live API: every answer in the browser was a stub.
- The whole web and API unit suites, the API typecheck and the integration suites: left to CI.
- The review's timing cases (a render or a mounting header during a slow navigation) are covered by unit tests with a stand-in for the router, not in Chromium.
- The element comparison ran before the three review fixes, which do not touch layout. The history script ran again after them.

## Limits

- Point 7 covers actions of the shared header. A button that a page draws in a banner is not one. When the whole record is replaced by a state (not found), the header is gone and there is no heading to go to.
- Point 1: a banner that draws an empty element of its own, such as an empty live region, still counts as a banner.
- Point 8 clamps to one line from `md`, as the device page does, not two.

## Decisions for the owner

- **ArrowDown on a menu trigger.** In list rows it still moves between rows. Everywhere else it now opens the menu, also in the ticket header, where the key used to move the ticket queue while the trigger had focus.
- **A `testId` on `BreadcrumbItem`** would be cleaner than setting it from the header.

## Refused calls

None in this task.
