# Handoff: record pages cleanup

PR: #15094, https://github.com/LanternOps/breeze/pull/15094 (branch `fix/record-pages-cleanup`, base `main`, `Refs #14884`). Open, not merged.

Premise check: passed. All four pages use the shared record layout, and `RecordAction` has `hint` and `describedByScopeLine`.

## The 12 points

1. **Organization, workarounds: partly.** `OrgMoreMenuKeys` is removed.
   - `body` stays: the report history of an archived organization stands above the tab strip, and the layout has no place there in `tabs` mode. So `testIdPrefix=""` and the page's own hash hooks stay too.
   - The scope line stays the page's own. With `scope.line` it moves above the status pills, moves what follows, and changes the reading order. I tried it, measured it at 375 and 1280 px, and took it back.
2. **Flow: done.** Banners one by one, `testIds.breadcrumbLink: 'flow-back'`, `tabStripTestId="flow-tabs"`.
3. **Policy: done.** Restore has its line as `hint`; `restoreHint` is back in 8 locales.
4. **Device: nothing left over** except 8 unused locale keys, which are removed.
5. **Locale keys: done.** Removed in 8 locales: 27 `orgRecord.*` keys, 8 device keys, 1 policy key, 1 flow key, and 6 baseline entries. Keys built at run time were checked.
6. **Focus: done.** After an archive, focus is on the result's Close button, then on the page heading. After a restore it is on the heading. An action that fails leaves it on its button.
7. **One first-level heading: done** in every state of the organization page. Loading, refused, failed and not-found states have one for screen readers only ("Organization").
8. **Reports check: done.** Only a 403 means "nothing to say". An ended session draws nothing. Any other failure shows the shared error with Retry.
9. **Tests: done.** Seen red by changing the code for a moment, 5 changes: target of Send message, Send message on an archived organization, Merge offered in system scope, the organization that Merge takes, the organizations it offers.
10. **Retry on a 403: done** for organization, flow, policy, device and site. One case is kept without Retry on purpose: `components/shared/AccessDenied.tsx` itself, whose comment says that a 403 does not pass. Lists and panels use it through `LoadErrorState` and `ReadRegion`, and are unchanged.
11. **Version conflict on Delete: done**, `flows:detail.deleteVersionConflict` in 8 locales.
12. **`reload()` in the features store: done.** It joins a read in flight, so there is one request and no older answer. A new `reloading` flag lets the flow page show that Retry runs.

## What a person sees differently

- Policy: a line under Restore in the menu.
- Organization: focus after archive and restore; an error with Retry when the reports check fails; headings for screen readers.
- Any record page: Retry beside the way to the list when the record is refused.
- Flow: other words when Delete meets a changed flow.
- Organizations board: focus stays inside the archive dialog, which it shares.

## Release note

- Organization page: after you archive or restore an organization, keyboard focus stays on the page.
- Organization page: when it cannot be checked whether an inactive organization's reports can be read, the page says so and offers Retry.
- Organization page: every state now has one main heading for screen readers.
- Record pages (organization, site, device, flow, configuration policy): when access is refused, you can try again without reloading the page.
- Flows: if someone changed a draft before you deleted it, the message now says that it was not deleted and what to do.

## Checks

| Check | Result |
|---|---|
| Baseline before any edit, suites of the four pages and shared parts | 100 files, 1525 passed |
| `organizations`, `flows`, `sites`, `components/shared` (before the merge of `main` and the review fixes) | 176 files, 2364 passed |
| Policy page, device page, `stores`, archive dialog (same state) | 132 files, 1709 passed |
| Touched pages, `shared/record`, `shared/states`, features store, archive dialog (final state) | 116 files, 1379 passed |
| `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `ActionMenu` (final state) | 102 files, 1838 passed, 1 todo |
| API contract tests (`vitest run contract`, after the merge) | 284 files, 9467 passed, 3 skipped |
| `eslint src` in `apps/web` (final state) | clean |
| `pnpm pre-pr` (final state) | 57 passed, 0 failed, web typecheck included |
| Chromium, part A before and after, 6 pages, 375 and 1280 px | same place, size, color, font size and accessibility tree |
| Chromium, list, record, tab, other record, Back, Back, Forward, 4 pages, 375 and 1280 px | right record and tab at each step |
| Chromium, keyboard focus after archive, Close, restore, failed restore; Retry on a 403 on 4 pages | as described above |

The API typecheck did not run: no API file changed, so `pre-pr` did not select it.

Seen red first: Restore's hint; focus after archive and restore; the headings; the reports check; Retry on a 403; the Delete words; `reload()`; both review findings. `RecordPage`, `DeviceDetailPage.states` and `flows/api` tests had assertions changed because the brief changes that behavior (a 403 without Retry, the shared conflict words). `ConfigPolicyDetailPage`, `FlowDetailPage.record`, `OrganizationRecordPage.layout` and `SiteRecordPage` tests were renamed or extended. The `OrgRecordHeader` test helper no longer uses the removed component.

## Review

In-session reviewer subagent, on the commits before the merge of `main`: 3 important findings and 1 nit. Two important ones and the nit are fixed in `f060c074f0`, which the reviewer did not see. The third is the first decision below. The strix review was requested by comment; I did not read any answer.

## Refused calls

None.

## Not verified

- A real API, a real screen reader, browsers other than Chromium.
- The translations by native speakers.
- The whole API and web unit suites, integration, RLS and E2E suites: left to CI. CI results were not looked at.
- In the browser walk the record was often opened by a link that the script added, because the mocked lists drew no visible link. The Details tab of the device was not walked: the mock had no billing data for it. Another tab was used.

## Decisions for the owner

1. Organizations board: after Close of the archive result, the row and its menu button are gone and focus is lost. This was so before the PR. The same `useFocusAfterAction` would fix it. Do you want that as a follow-up?
2. Organization scope line: may it stand above the status pills? Then the page can use the layout's own `scope.line`.
3. Only the organization page has a first-level heading in its loading and failed states. Should the shared layout do this for every record page?
4. The fixes from the review are a commit of their own, because the branch was already pushed and is never force-pushed.
