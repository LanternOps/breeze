# Handoff: the shared list, second pass

Branch `fix/shared-list-second-pass`, on top of `origin/fix/shared-parts-joined`. No pull request was opened; its text is below. `main` was not merged. Web only: nothing under `apps/api` or `packages/` changed.

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | every shared list | 1, a failed re-read of an empty list says nothing | fixed | The notice with Retry also stands above "nothing here" and "nothing matches". Not with an error, a refusal or loading. |
| 2 | every server list; Sensitive data, Findings | 2, no way back after a page that could not be read | fixed | The pager stays when rows of the same filter were read before. It says "Page 3" and no range. Findings had its own "First page" button for this; it is now drawn only when the first read of a linked page fails. |
| 3 | every server list; Software inventory | 3, a change during a load is lost | fixed | Read once more, quietly, after that load ended well. Software inventory had its own second read for this, which would have made two; it is gone. |
| 4 | every list with a selection, on a phone | 4, a whole page cannot be ticked | fixed | `SelectPageBox` above the cards; 40 by 40 px touch area around each card's box. Time zones of devices had its own box for this; it uses the shared one now. |
| 5 | lists without a sort | 5, the page size does not come back to the address | fixed | The Devices list is one of them: its address names `size` again after a link or a reset. |
| 6 | every question | 6, a question can be closed while its request runs | fixed | Cancel, Escape and a click beside it wait alike. New option `closeWhileLoading`, used by one mount. See "Questions that want to close". |
| 7 | every search box | 7, the box takes a tap only on its text | fixed | A click anywhere in it focuses the field. New form `framed` for a box outside a `FilterBar`, used on 26 pages and parts. |
| 8 | every question, on a phone | 8 (added later), the text is cut off at the right | fixed | The text column is `min-w-0`, and breaks a long word or address. |
| 9 | every server list | 9 (added later), a re-read that is refused | fixed | See "Further round" at the end. |

## What a person should look at in a browser

Checked here in Chromium on the real components with made-up answers, not on a running stack (see "Not verified").

| Page | State and steps | What to see |
|---|---|---|
| `/billing/invoices`, 390 px | tick two drafts, Delete drafts | the whole text and the list stand inside the window, both buttons too |
| `/billing/quotes` and the contracts list, 390 px | the same | the same |
| `/billing/invoices`, 390 px | nothing ticked | "Select all on this page" above the cards, in line with their boxes; a tap just beside a card's box ticks it |
| any server list with three pages | open page 3 with the network off | the error, and below it the pager with "Page 3"; Previous works |
| any list that is empty | make a change that reads it again, with the network off | "This could not be refreshed" with Retry above the empty text |
| `/devices` | follow a link without `size` while on the page | `size` is in the address again |
| execution history of a script; tickets of a device; disaster recovery plans; elevation requests | 390, 1024, 1280 px | the search box has a border, is as high as the controls beside it, and takes a click on its icon |
| any question with a slow request | confirm, then Escape or a click beside it | it stays until the answer is there |
| Devices, Groups menu, Edit rule, Update group, after somebody else changed the group | press Reload on a slow network, then Cancel | it closes, since Reload only reads |

## Questions that want to close

Searched: 282 files with 329 mounts of `ConfirmDialog`; 216 mounts pass `isLoading`.

- **Wants to close, has the option now:** `devices/DeviceGroupMenuConfirm.tsx`. Its `isLoading` is also true while Reload reads the group, when nothing is sent. It passes `closeWhileLoading={!busy}`, so the write still holds it.
- **Left as it is:** questions that stay `isLoading` after their write has succeeded, while the page reads its list again. There Escape used to close the window in that last moment; Cancel never did. Every request of the web app ends after 30 seconds, so none can stay for good. A search by pattern finds 45 places in 26 files (not each was read in full):
  `approvals/ApprovalsInbox`, `billing/InvoiceDetail`, `clientAi/OrgsTab`, `devices/{AssetCircuitCard,DeviceGroupsPage,DeviceLinkedProfilesTab,DevicesPage,PhysicalPlacementCard}`, `devices/deployKeys/DeployKeysPanel`, `integrations/AccountingConnectionPanel`, `psa/PsaConnectionsPage`, `settings/{BusinessHoursApplyDialog,BusinessHoursCard,ContactsCard,CustomFieldsPage,EnrollmentKeyManager,GmailMailboxCard,ImapMailboxCard,M365MailboxCard,UsersPage,WorkTypesCard}`, `settings/portalAccess/{EntraTenantPanel,PortalAccessRequestsList,ScimProvisioningPanel}`, `sites/record/SitePoliciesTab`, `tickets/TicketPartsCard`.

## Deviations

- Point 6: five tests closed a question with Escape while its request ran, and then expected a second one. That cannot happen any more. They now say that the question stays, and that the next one is a question of its own (`toolSources/ToolSourcesPage`, `settings/WispMemoryPage`, `software/titles/policyListActions`, `software/ComplianceDashboard.violations`, `psa/PsaConnectionsPage.dialogs`). `software/SoftwareInventory.ticks` lost an Escape that did nothing any more.
- Point 5: `devices/list/DeviceListView.filterBar.test.tsx` compared the whole address and now allows for the page size.
- Points 2, 3, 7 and 9 have follow-up commits besides their own, for what the tests and the reviewer found.
- Point 8: the column also got `break-words`. With `min-w-0` alone a long mail address still ran past the edge.
- Point 3: between a write and the re-read it is owed, Software inventory can show the former status for one read. It used to wait inside the first load.
- Point 7: the delivery search of the alerts had its frame around box and count; the frame is now around the box alone.

## Release note

Lists say when they could not be refreshed, keep their page buttons after a page that failed to load, and let you tick a whole page on a phone. Questions such as "Delete drafts?" show their whole text on a phone and stay open until the action has finished.

## Decisions for the owner

- Should a question close as soon as its write has succeeded, before the page has read its list again (the 26 files above)? Kept as it is: that is a change in each page. Recommended as a package of its own.
- On a screen of 320 px the table in the question "Turn off password sign-in" is still 27 px too wide. At 390 px it fits. Left.

## Pull request text

fix(web): the shared list, second pass: failed and refused reads, phones, questions and the search box

~~~~markdown
## Summary

Nine faults in the parts that every list and every question of the web app use. Web only.

- **Reads that fail.** An empty list says when it could not be refreshed. After a page that could not be read, the pager stays, without a range for rows that are not there. A change made while a page is read is read once more, quietly. A re-read that the server refuses ends as a first load that is refused: no rows, no ticks, the server's message, no Retry; a later change reads again.
- **Address.** The page size comes back into the address also in lists without a sort.
- **Phone.** A whole page can be ticked above the cards, and a card's box takes a tap of 40 by 40 px. The text of a question is no longer cut off at the right.
- **Questions.** `ConfirmDialog` stays open while `isLoading`, for Cancel, Escape and a click beside it alike. `closeWhileLoading` is for a question that only reads; one mount uses it.
- **Search box.** A click anywhere in it focuses the field. `framed` gives it a border and the height of its neighbours outside a `FilterBar`; 26 files use it in place of a frame of their own or none. Inside a `FilterBar` it looks as before.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way (revert the PR)

**Blast radius:** every shared list and every question of the web app

## Type of Change

- [x] Bug fix
- [ ] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling
- [ ] Other

## Testing

- [x] Existing tests pass (the scope is below)
- [x] Added new tests
- [x] Manual testing (below)

Each point has tests that were seen red before its fix. Requests are counted for the re-read after a change, also in the software inventory.

| Check | Result |
|---|---|
| Web tests, in five parts: 912 files of the 373 files that use the changed parts, the folders changed, `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, and the 202 files that read the source from disk | 1,856 of 3,361 files, all passed; 33,433 tests passed, 1 todo |
| `pnpm pre-pr` | 65 passed, 0 failed, 0 skipped |
| `astro check` | 0 errors, 0 warnings |
| `eslint` on the changed files | no findings |

In Chromium, on the real components with made-up answers: at 390 px the text of 6 of 8 questions ran 110 to 668 px past the window before, and of none after (bulk questions of invoices, quotes and contracts, and ones with a table, a list or a field). The search box was looked at on 8 pages at 390, 1024 and 1280 px; nothing pushes a page sideways. The tap area of a card's box was measured.

**Not verified**

- Nothing was tried against a running API.
- Firefox and Safari. Playwright specs were not run; none uses a control that changed.
- The pages with a framed search box beyond those 8.
- Left to CI: the rest of the web suite, and every suite outside the web app.

**To know when reviewing**

- Questions that stay `isLoading` while their page reads its list again after the write (about 26 files) now stay open for that read too. A request ends after 30 seconds at the latest.
- Five tests that closed a loading question with Escape now say that it stays.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] Touches `*Settings*` or `pages/settings/**`: no setting is added or moved.
- [x] `docs/agents/ui-coherence.md`, section 6: no new page. The shared parts used are `ObjectList`, `ListPager`, `SelectPageBox`, `ConfirmDialog` and `SearchBox`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.
- [x] No table is added.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbutFPwG8ZKkCGx2aSkA
~~~~

## Review

Review run: in-session reviewer subagent. Twice: the whole diff, then the commits after it.

| Finding | Result |
|---|---|
| Five tests expected Escape to close a loading question | fixed |
| Questions stay open during the re-read after their write | left, see "Decisions for the owner" |
| Software inventory would read twice for one change | fixed, with a test that counts |
| Shift-click on the margin around a card's box may do nothing in Firefox (inferred) | left: the box itself works, and a phone has no Shift |
| The test for a linked Findings page also passes on the old code | kept as a guard: the button must not go for that case |
| After a refusal, a total of another organization could be taken when the answer has none | fixed, seen red first |
| The former status can show for one read | left, see "Deviations" |
| Two pages read twice when a re-read is refused | left, see "Further round" |

## Checks

| Check | Result |
|---|---|
| Web tests, in five parts: 912 files of the 373 files that use the changed parts, the folders changed, `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, and the 202 files that read the source from disk | 1,856 of 3,361 files, all passed; 33,433 tests passed, 1 todo |
| `pnpm pre-pr` | 65 passed, 0 failed, 0 skipped |
| `astro check` | 0 errors, 0 warnings |
| `eslint` on the changed files | no findings |

All of it after the last change of the code. After the test run began, one line of `ObjectList.failedReads.test.tsx` changed (a type); `astro check` covers it. Left to CI: the rest of the web suite and all others. Docs: no text names a changed control.

## Seen red before the fix

- Points 1, 2, 3 and 5: 15 of 22 tests of `ObjectList.failedReads.test.tsx`; for a change together with another query, one more.
- Point 4: 4 tests. Point 6: 7 tests of `ConfirmDialog.test.tsx` and 1 of the Groups menu. Point 7: 5 tests of `SearchBox.test.tsx`. Point 8: 1 test, and in the browser: at 390 px the text was 110 to 668 px wider than the window in 6 of 8 questions.
- Software inventory: 4 reads in place of 3.

## Refused calls

None.

## Not verified

- No running stack: nothing was tried with the real API or a signed-in person. The browser check mounted the real components with made-up answers.
- Of the pages with a `framed` box, these were looked at in the browser: execution history, tickets of a device, disaster recovery plans, elevation requests, findings of sensitive data, software of a device, reports, time of the fleet. The others were not.
- Firefox and Safari. Playwright specs: none uses a control that changed, and none was run.
- Not each of the 373 files that use the changed parts was opened in a browser.

## What the next waves must know

- A `SearchBox` outside a `FilterBar` gets `framed`. Width and height go in `className` (`sm:w-96`, `sm:h-9`); do not draw a frame around it.
- Left alone, since they come from another branch: `settings/CatalogItemsTab`, `settings/TdSynnexCatalogPanel`, `settings/TdSynnexSftpPanel`, `settings/WebhookList`, `ai-risk/RejectionDenialLog`, `software/PackageManagerPicker`. They want `framed` too.
- `isLoading` of `ConfirmDialog` now holds the window. Set it only while something is sent, or pass `closeWhileLoading`.
- A source must not read again on its own for a change that came during its load: the list does.
- A test that compares the whole address of a list must expect `size`.

## Further round: a re-read that the server refuses

What changed, in `useListData.ts` and `ObjectList.tsx`: a quiet re-read that is refused ends as a first load that is refused. Rows, total, ticks, bulk bar and pager are gone, the "no access" state shows the server's message without a Retry, and `onForbiddenChange(true)` is called. The next change of `refreshToken` reads once more; when that succeeds the rows are back, with nothing ticked, and `onForbiddenChange(false)` is called. A timeout, a network failure and a 5xx keep the rows under the notice, as before.

One thing beyond the request: a change of `refreshToken` also reads again after a FIRST load that was refused. The two states are the same one, and it has no Retry.

Seen red: 6 tests (4 in the new `useListData.test.tsx`, 2 in `ObjectList.failedReads.test.tsx`). The tests that rows stay after another failure were green before, as they should be. One more, for the total of another organization, was seen red after the review. The test for a refused first load was written after the code and not seen red.

Callers of `refreshToken` on `ObjectList`:

| Caller | After a refused re-read |
|---|---|
| Invoices, quotes, contracts | Header, totals and notes hide through `onForbiddenChange` and come back. An open bulk question stays open with its own records; the server decides. |
| Threats (`security/threats/FindingList`) | The notes above the list hide. An open threat stays open: it belongs to the address, not to the list. |
| Discovered assets, monitored assets (`networkAssets/NetworkAssetListView`) | The number tiles hide. |
| Findings of sensitive data | Replaces the whole tab by its own "no access", as before. |
| Execution history (`scripts/useScriptRuns`), patch history (`patches/PatchInstallHistory`) | Both already dropped their rows by loading the list as another one. That still works and ends after one more refused request. The list does it alone now, so this can go; left, since it costs nothing visible. |
| Software inventory | Draws the list anew after a failed read that follows a change, and then shows "no access". Once, no loop. |
| Tickets of a PSA connection, recovery runs | Their toolbar belongs to the list and goes with it. Recovery runs never refuse: the page reads for them. |

No caller relies on rows that are gone.

Tests for this round: part of the one run above, 1,856 of 3,361 web test files, all passed.
