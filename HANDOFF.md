# Handoff: CIS fixes, sensitive files and fleet findings

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | /sensitive-data, Findings tab | Y3, a requested or failed removal leaves no trace | fixed | The status column says what was asked for, its state, since when, and why it failed. `sensitiveData/findingColumns.tsx` (`RemovalLine`), `removalState.ts` |
| 2 | /sensitive-data, the removal dialog | Y3, the same action is offered again while one waits | fixed | Waiting findings are left out and counted; after a failure the action is offered again. `RemediationModal.tsx` |
| 3 | /sensitive-data, Scans tab, the scan's drawer | Y3, the same | left | `ScanDrawer.tsx:216` shows only the status. Not one of this package's files; the line to add is below |
| 4 | /sensitive-data | Y3, error text of the device, second request refused by the server, requests that end without an answer | needs the API | See "What needs the API" |
| 5 | /cis-hardening, Compliance tab | Y5, rows do not name the customer | fixed | Customer under the device, baseline is a link, a real button opens the row. `CisComplianceRow.tsx` |
| 6 | /cis-hardening, Remediations tab | Y5, the same | was fixed already | `CisRemediationsTab.tsx:285-296`: `DeviceCell` with the customer, `CisBaselineLink` |
| 7 | /cis-hardening, Baselines tab | Y5, the same | was fixed already | `CisBaselinesTab.tsx:256-258`: link to the customer when all organizations are in view |
| 8 | /pam, Requests tab | Y5, the same | was fixed already | `PamRequestsTab.tsx:292` |
| 9 | /pam, Overview tab | Y5, the same | left | `PamOverviewTab.tsx:380` (`showOrg={false}`) and `:453` (device link only). Outside this package by decision |
| 10 | /pam, Audit tab | Y5, the same | left | `PamAuditTab.tsx:364` (`showOrg={false}`). Outside this package by decision |
| 11 | /pam, Rules tab | Y5, the same | left | `PamRulesTab.tsx:438` says "Org-wide" without the customer. Outside this package by decision |
| 12 | /pam, Signer groups tab | Y5, the same | left | `PamSignerGroupsTab.tsx:142` shows the group's name only. Outside this package by decision |
| 13 | /security/admin-audit, accounts drawer | Y5, the same | left | `AdminAccountsDrawer.tsx:29` shows the device only. Outside this package by decision |
| 14 | /cis-hardening, Remediations tab | Y14, requests are approved one by one | fixed | Tick several, one question, one result for each |
| 15 | /cis-hardening, Remediations tab | Y14, the requester is not named | needs the API | The answer has only `requestedBy`, an id |
| 16 | /fleet, findings | Y20, many dismissed without a reason | fixed | Same field, same words, required. `DismissFindingsDialog.tsx` |
| 17 | /fleet, drawer of one finding | Y20, the same | was fixed already | The reason was required there; those are the words now used for many |

**State of each point**

- Y3: **open**. The scan's drawer does not show the removal, and the API has to supply the device's error text and close requests that end without an answer.
- Y5: **open**. The PAM Overview, Audit, Rules and Signer groups tabs and the administrator accounts drawer do not name the customer.
- Y14: **open**. The name of the requester needs the API.
- Y20: **closed**.

## What was asked for and where it stands

- Y3, web part: done on the Findings tab and in the removal dialog.
- Y5, the CIS row: done.
- Y14, approve or reject several: done. The requester's name is not.
- Y20: done.
- No pull request was opened, as the brief says. Branch: `fix/cis-sensitive-and-findings`, on top of `fix/shared-parts-joined-16`.

## What needs the API

- **Y14, the requester's name.** `GET /cis/remediations` in `apps/api/src/routes/cisHardening.ts` (about line 1435) reads names for `approvedBy` only. Add the `requestedBy` ids to the same lookup and answer `requesterName: names.get(row.action.requestedBy) ?? null`.
- **Y3, requests that could not be queued.** `POST /sensitive-data/remediate` marks every chosen finding as queued, also one whose command was not queued. Mark only the queued ids. Until then the person who asked sees "not queued" with the reason in that browser tab; everybody else sees "waiting for the device".
- **Y3, requests that end without an answer.** When a removal command expires or is cancelled, nothing is written on the finding. The page says "no answer from the device" after 7 days and 2 hours, and then offers the action again.
- **Y3, the reason of a failure.** Only the command's status is stored on the finding. The page can say "The device reported an error" or "The device did not finish in time", not the error itself.
- **Y3, a second request.** The page no longer offers it. Refusing it on the server is an API change.

## Lines for files that were not in this package

- `sensitiveData/ScanDrawer.tsx`, after line 216: `<RemovalLine finding={row} />`, imported from `./findingColumns`. The row's type must carry `remediationAction` and `remediationMetadata`.
- `pam/PamOverviewTab.tsx:380` and `pam/PamAuditTab.tsx:364`: give `DeviceCell` `orgId`, `orgName` and `showOrg={severalOrgs}`, as `PamRequestsTab.tsx:292` does. `PamOverviewTab.tsx:453`, `PamRulesTab.tsx:438` and `PamSignerGroupsTab.tsx:142`: `{showOrg && <RowOrganization orgId={row.orgId} />}` with `useShowRowOrganization()`.
- `security/AdminAccountsDrawer.tsx:29`: the customer from `useDeviceOrganizations`, as in `SecurityDashboard.tsx`. I did not check whether each of these rows carries an `orgId`.
- `fleet/FindingsFeed.tsx:145`: the question closes, and the typed reason is lost, when a finding it was asked for changes on a new read. Keep the question open for the findings that are left.
- `fleet/FindingsFeed.tsx:358`: `canNote` now only chooses the hint; `oneOrganization` would be a better name.

## Deviations

- Three new source files and tests in the folders of this package: `sensitiveData/removalState.ts`, `cisHardening/cisRemediation.ts`, `cisHardening/CisRemediationDecision.tsx`, so that the tab files stay readable.
- Three docs pages changed, because their text was no longer right: `fleet-hygiene.mdx`, `cis-hardening.mdx`, `sensitive-data.mdx`.
- The customer stands under the device in the CIS row, not in a column of its own; the column heads are in `CisComplianceTab.tsx`, which is not in this package.
- The selection covers the page in view (at most 200 rows), so it stays below the 500 that the route takes.
- When the server refuses a whole list because of some rows, the page sends the others again without them and shows the reason on the refused ones.
- A refused request stays ticked. If the new read shows that it is already decided, the tick goes and the reason stays; if it left the list, the reason stands above the table.
- A rollback can be rejected but not approved, because the route refuses its approval. The button says so.
- `RemediationModal` keeps its own request and shows the result in the dialog, as before, in place of `runAction`.

## What to look at in a browser

Look at each at 390, 1024 and 1280 px; nothing was looked at in a browser here.

1. /sensitive-data, Findings. Data: an open finding on an online device. Ask for encryption. The row says "Encryption: requested ..., waiting for the device".
2. The same, two findings, one of them waiting. Select both and open the removal dialog. It says that one is left out. With only the waiting one selected, the action cannot be chosen.
3. The same, a finding whose removal failed on the device. The row says "failed" with a reason, and the action is offered again.
4. /cis-hardening, Compliance, all organizations in view. Data: results of two customers. The customer stands under the device, the baseline opens its page, and the row opens with Tab and Enter.
5. /cis-hardening, Remediations. Data: three requests that wait, on two devices and for two checks. Tick them and choose Approve. The question names two devices and the checks. Confirm; a message gives the number.
6. The same, but another person decides one of them while the question is open. The others go through; that one shows its reason.
7. The same with a rollback request. It can be rejected, not approved.
8. Tick requests, then switch the organization. The ticks and the question are gone.
9. /fleet, findings. Select several of one customer and choose Dismiss. Confirm stays disabled until a reason is typed. Repeat with findings of two customers: the hint asks not to name a customer.

## What the next waves must know

- `removalStateOf` in `sensitiveData/removalState.ts` is the one place that reads a removal's state. Use it for any other list of findings.
- `cisRemediation.ts` holds what can be decided and approved, and the limit of 500.
- `fleetFindingFilters.dismiss.note`, `noteOnEach` and `noteOneOrganization` are gone; the dialog uses the words of the finding's drawer.

## Checks

All after the last code change:

| check | result |
|---|---|
| `pnpm pre-pr` (contracts, ESLint, typecheck of API, web, docs and shared, with `astro check`) | 68 passed, 0 failed, 0 skipped |
| `vitest run src/components/cisHardening src/components/fleet` | 44 of 44 files, 613 tests passed |
| `vitest run src/components/sensitiveData src/lib/i18n` | 44 of 44 files, 562 tests passed |
| `vitest run src/components/shared` | 125 of 125 files, 1927 tests passed |
| `vitest run src/lib/__tests__ src/locales src/lib/i18n` | 118 of 118 files, 2229 tests passed, 1 todo |
| the other web tests that read the source from disk | 119 of 119 files, 2728 tests passed |

API tests were not run: nothing under `apps/api` changed.

**Seen red first:** 22 of 26 new tests failed before the change. Six more, and the one about switching the organization, failed before the fixes that followed the review. `keyUsage.test.ts` was red once because of how a plural was called in this change; fixed.

## Review summary

Review run: in-session reviewer subagent. It found seven points, all fixed with tests: removals asked for by Wisp were not recognised as waiting; "not queued" was lost on a change of tab; a message pointed to rows that had left the list; an old reason stayed after a new attempt; a single refused request had no reason on its row; the question came back after switching the organization and returning; an answer that got lost did not lead to a new read.

## Refused calls

None. No GitHub write was needed apart from the pushes.

## Not verified

- No browser, no layout check at the three widths, no screen reader.
- No Playwright run. No spec uses a control that changed.
- No run against a real API or agent; the answers in the tests are written by hand from the routes.
- Translations were not read by native speakers.
- The whole web and API unit suites and the integration suites are left to CI.

## Decisions for the owner

1. **Reason for findings of several customers.** It is required and stored on each of them, with a hint not to name a customer. The alternative is to refuse a dismissal across customers. Recommendation: keep it; one rule is easier to follow.
2. **When a removal counts as unanswered.** 7 days and 2 hours, from the server's default lifetime of a command. That default can be configured, and the page cannot see it. Recommendation: keep it until the API writes expiry on the finding.
3. **A different removal while one waits.** For example deletion while encryption waits: still offered, as decided ("the same action"). Recommendation: block every removal while one waits, in the API and the page together.

## Release note

Sensitive data findings now show whether a deletion, encryption or quarantine is waiting, done or failed, and CIS fixes can be approved or rejected several at a time. Dismissing several fleet findings now asks for a reason, as it does for one.

## Pull request text

Title: `fix(web): show what was asked for on CIS fixes, sensitive files and fleet findings`

```markdown
## Summary

- **Sensitive data:** the status column says which removal was asked for, its state, since when, and why it failed. While a removal waits, the same one is not offered again for that finding; the dialog leaves waiting findings out and says how many.
- **CIS hardening:** several requests can be approved or rejected with one question that names the number of devices and the checks. Each keeps its own result, and a refused one shows its reason. Compliance rows name the customer, link the baseline and open with a real button.
- **Fleet findings:** dismissing several findings requires a reason, with the same field and words as for one.

## Linked Issues

Refs #14905

Shipped: the web part of the four points. Not shipped: the name of the person who requested a CIS fix (needs the API), the removal state in the scan's drawer, and the customer's name on the PAM tabs and in the administrator accounts drawer.

## Merge Danger

**Door:** two-way

**Blast radius:** the CIS hardening page, the sensitive data findings and the dialog that dismisses fleet findings

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests, seen failing first
- [ ] Manual testing

All after the last code change:

| check | result |
|---|---|
| `pnpm pre-pr` (contracts, ESLint, typecheck of API, web, docs and shared, with `astro check`) | 68 passed, 0 failed, 0 skipped |
| `vitest run src/components/cisHardening src/components/fleet` | 44 of 44 files, 613 tests passed |
| `vitest run src/components/sensitiveData src/lib/i18n` | 44 of 44 files, 562 tests passed |
| `vitest run src/components/shared` | 125 of 125 files, 1927 tests passed |
| `vitest run src/lib/__tests__ src/locales src/lib/i18n` | 118 of 118 files, 2229 tests passed, 1 todo |
| the other web tests that read the source from disk | 119 of 119 files, 2728 tests passed |

API tests were not run: nothing under `apps/api` changed.

### Not verified

- Not looked at in a browser, and no layout check at 390, 1024 and 1280 px.
- Playwright was not run; no spec uses a control that changed.
- The whole web and API unit suites and the integration suites are left to CI.

## UI coherence

Page type: lists. Shared parts: `BulkBar`, `SelectBoxes`, `useListSelection`, `ConfirmDialog`, `DeviceCell`, `RowOrganization`, `CisBaselineLink`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

pt-BR strings are machine-drafted pending native review.
es-419, fr-FR, fr-CA, de-DE, and it-IT strings are machine-drafted pending native review.
tr-TR strings are machine-drafted pending native review.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXDZndzW8DM2bhUFAok
```
