# Lists with long names

Branch `fix/lists-with-long-names`, from `origin/fix/shared-parts-joined-43`. No pull request is open.

| Point | Result | What changed |
|---|---|---|
| LK7 long customer name | fixed now (contracts, quotes, deletion requests) | The customer column has a greatest width of 192 px, 384 px from 1536 px up. The whole name is the tooltip. Invoices: see "Lines for files of others" |
| LK5 EDR findings | fixed now | Severity and status stand under the name of the finding. Device and name have a greatest width |
| RE5 billing summary | fixed now | A long name takes a second line |
| RN2 webhooks | fixed now | Test, Edit and Delete stay at the right edge. The URL is shorter below 1536 px |
| RN3 audit, View details (and the later finding at 1280 px) | fixed now | One button for each row, in the first column below the resource type. Only the text stays under Details. At 1280 px its right edge was outside the frame (1516 of 1256 px in the finding); now the first column ends at about 425 px, in German 449 px |
| RN11 audit detail window | fixed now | The details, a long action code and the snapshot of the changes stay inside the window |
| RN7 event logs, message | fixed now | 320 px below 1536 px, 640 px above it |
| RN16 trust queue | fixed now | Review requested and the blockers come right after the reason |
| RN20 network changes, baselines | fixed now | Status is second in the changes. Schedule and Known assets come before the site in the baselines |
| LK19 deposit words | fixed now | `text-success-ink`, `text-warning-ink` |
| LK24 Clear in the audit trail | fixed now | `CHIP_TONE.danger` |
| SB6 event logs, Start and End (added later) | fixed now | The search fields take two rows from 1024 px up. Time range, Start and End have double width |

Nothing was fixed already, and nothing was left out.

## Numbers from a browser

Production build, made-up answers, a customer name of 60 letters. "Needs / has" is the width of the table and of its frame. A percentage is the part of a cell that is in view.

| List | Window | Before | After |
|---|---|---|---|
| Contracts | 1280 en | 1024 / 974, name 87 px, row 137 px, estimate 49 % | 974 / 974, name 244 px, row 57 px, all in view |
| | 1280 de | 1092 / 974, estimate 0 % | 974 / 974, all in view |
| | 1024 en, de | cadence, next bill and estimate 0 % | cadence 100 %; next bill 100 % (de 39 %); estimate still 0 % |
| Quotes | 1280 en, de | 1007 / 974, created 74 % (de 71 %) | 974 / 974, all in view |
| | 1024 en, de | status 14 %, total 0 %, created 0 % | status and total 100 %, created 20 % (de 15 %) |
| Deletion requests | 1024 en | 924 / 718, reason and status 0 % | 718 / 718, all in view |
| | 1024 de | 988 / 718 | 775 / 718, status 50 % |
| | 1280 de | 988 / 974 | 974 / 974 |
| SentinelOne | 1024 en | 1273 / 668, threat 31 %, severity and status 0 % | 672 / 668, threat with severity and status 100 % |
| | 1024 de | 1322 / 668, threat 24 %, severity and status 0 % | 695 / 668, threat with severity and status 100 % |
| | 1280 en, de | severity, status and date 0 % | 924 / 924, all in view |
| Huntress, other EDR | 1280 en | 1286 and 1309 / 924 | 924 / 924 |
| Billing summary | 1280 en, de | 532 / 257 (de 535), amount 0 % | 257 / 257, all in view |
| Webhooks | 1280 en, de | actions 0 % | actions and status 100 %; last delivery 14 % (de 0 %) |
| Audit trail | 1024, 1280 en, de | View details 0 % | 100 % |
| Audit detail window | 360 en, de | text 500 px past its box, a long action code 190 px | 0 |
| Event logs, one long word and a 39-letter device | 1280 en, de | device 20 % (de 22 %) | 59 % (de 62 %) |
| Trust queue | 1280 en, de | review requested 0 % | 100 % |
| Network changes | 1024 en, de | status 31 % (de 48 %) | 100 % |
| Baselines | 1280 en, de | schedule and known assets 0 % | 100 % |
| Event log fields Start and End, need 232 px | 1280 en, de | 124 px each | 370 px each |
| | 1024 en, de | 88 px each | 267 px each |
| Event log field "Last 24 hours", needs 129 px (de 162) | 1280 en, de | 124 px | 370 px |
| | 1024 en, de | 88 px | 267 px |

At 360 px all lists except the webhooks are cards and look as before. No page scrolls sideways at 360, 768, 1024 or 1280 px, except 15 px on the German network changes and baselines at 768 px, which was so before. With short names the contracts, quotes, deletion requests, billing summary and event log table measure the same as before.

## Deviations

1. **The greatest width is in the cells, not in `ListTable`.** A property of a column needs a line in `shared/list/types.ts`, which was not mine. `ListTable.tsx` is unchanged.
2. **Webhooks:** the URL also got shorter, because the pinned actions would have covered the status at 1280 px.
3. **Trust queue:** the review moved further than "before Devices". There it would still have been under the actions.
4. **RE5** uses `wrap-anywhere` and not `break-words`, so that one long word breaks too.
5. **RN11** covers two more places in the same window: the snapshot boxes and the action code.
6. **SB6:** the single row of six fields is gone at every width, not only below `xl` or `2xl`. Start and End need 232 px each and still had only 216 px in a window of 1920 px.
7. **RN3** was first a pinned action of the row, as the brief says. A later message asked for the first column instead, and that is better: the pinned action covered the result. Both commits are on the branch.
8. `trustQueue.contract.test.tsx` fixed the old order of the columns; it has the new one.
9. The review said that no unit test guards the widths. By the brief the browser numbers are the proof for those, so none was added.

## What is worse than before

- **Audit trail:** the rows are 109 px high, not 89. In German the first column is 32 px wider, so at 1024 px the result is 33 % in view and was 64 % (in English 65 %, was 69 %).
- **Webhooks at 1280 px:** the last delivery is under the actions until one scrolls.
- **Webhooks on a phone:** the pinned actions leave about 92 px for the other columns. See decision 1.
- **Trust queue at 1280 px:** the date of the change and the number of devices are under the actions. Before, it was the review and the devices. In German the signup address is 61 % in view.
- **Saved columns:** a person who has changed the columns, the sorting or the page size of the trust queue, the network changes or the baselines keeps the old order until "Reset columns".

## Checks

- **Web tests, wide run:** 705 of 705 files ran: every folder that changed, the shared lists, integrations and organizations, and all 226 files that read the source from disk. 13,633 tests passed and 1 failed: the trust queue order, because the file was edited during the run.
- **Web tests, again on the last commit:** 282 of 282 files: the audit, event log and admin folders and the 226 files that read the source. 6,371 tests passed, 1 is a `todo`.
- **`npx astro check`:** 7,206 files, 0 errors, 0 warnings.
- **`pnpm pre-pr`:** 79 of 80 steps passed. The Go lint failed because the system header `pcap.h` was missing. With the header installed, that lint alone reports 0 issues. The whole command was not run again.
- **Narrow windows spec:** 135 of 137 passed. The two others are the organization overview at 360 and 1280 px: the page fits now, and the spec asks to take it out of `knownTooWide.ts`. They fail in the same way on the base branch.
- **API, contract and integration tests:** none ran, because no route or service changed.
- **Review:** one round, six findings. Two were repaired (the signup address of the trust queue, a long action code on a phone). The webhooks on a phone are decision 1. Saved columns, missing width tests and invoices are named in this file. SB6 was not in what the reviewer read, and neither was the move of View details into the first column.

## Seen red

Each new test ran against the old code and failed for its own reason:

- LK19: the contrast of the deposit words was 1.91 to 1.
- LK24: the button had the fixed rose classes.
- RN3: the button was not in the first cell of its row. This test was seen red against the pinned version; the earlier one was seen red against the old code.
- LK5: severity and status were not in the cell of the name (SentinelOne and Huntress).
- RN16, RN20: the order of the columns in the trust queue, the changes and the baselines.

LK7, RE5, RN2, RN7, RN11 and SB6 are layout points, shown by the numbers above.

## To look at in a browser

1. Contracts, quotes and account deletion requests at 1280 px, one customer with a name of 60 letters: all columns in view, the whole name as a tooltip. Then at 1600 px: the name has more room.
2. Security → EDR, SentinelOne, Huntress and other EDR at 1024 px, one open finding with a long name and a device name of 39 letters: severity and status under the name. Look at the dark theme too.
3. Partner overview at 1280 px, one organization with a long name and a recurring amount: the amount is in view.
4. Integrations → Webhooks at 1280 px and at 360 px, one webhook with a URL of 60 letters: Test, Edit and Delete at the edge while the table scrolls below them.
5. Audit trail at 1024 px in English and at 1280 px in German, one entry with details: View details in the first column; it opens with the keyboard, and the focus returns to it.
6. The detail window of that entry at 360 px, with a long path in the details and with changes before and after: nothing runs out of the window.
7. Audit trail, dark theme, a filter set: the Clear button.
8. Event logs at 1024 and 1280 px in English and German, one error with a path of 90 letters in it: the device is in view beside it at 1280 px. Start, End and "Last 24 hours" can be read in full.
9. Trust queue at 1280 px, one partner that requested a review.
10. Discovery → Changes at 1024 px and Baselines at 1280 px, one change and one baseline at a site with a long name.
11. Quotes, one with an unpaid and one with a paid deposit, light and dark.

## Decisions for the owner

1. **Should the webhook actions stay pinned on a phone?** The brief asked for it, and then they are always in reach, but a URL can only be read in pieces. Recommendation: keep it until the list moves to the shared `ObjectList`, which gives cards.
2. **Should the trust queue leave out a column at first?** At 1024 px Review requested is 42 % in view in English and not at all in German. Recommendation: hide "Devices" and "Changed" at first.

## Lines for files of others

`apps/web/src/components/billing/invoiceColumns.tsx:51`. Before: at 1280 px 1129 / 974, status 0 %, balance 40 %. Not tried:

```tsx
cell: (inv) => <div className="sm:max-w-48 2xl:max-w-sm"><EntityLink kind="org" id={inv.orgId} name={orgName(inv.orgId)} tone="muted" /></div>,
```

`apps/web/src/components/shared/list/types.ts`, later, when the open change of `ListTable.tsx` is in: a property `maxWidth?: string` on `ListColumn`, which `ListTable` puts on a `div` around the cell. The four wrappers can go then.

`e2e-tests/narrow-windows/knownTooWide.ts`: take out both lines of the organization overview, `58` under 360 and `63` under 1280:

```ts
[`/organizations/${ID.org}#overview`]: 58,
[`/organizations/${ID.org}#overview`]: 63,
```

`apps/web/src/components/shared/EntityLink.tsx`, `security/S1ThreatList.tsx`, documentation: no lines needed.

## Release note

Lists stay readable when a customer, a device or a message has a long name: contracts, quotes, account deletion requests, EDR findings, the partner billing summary and the event logs. Severity and status of an EDR finding stand under its name. The actions of webhooks stay at the edge of the table, and "View details" in the audit trail stands in the first column. The start and the end of an event log search can be read in full.

## Pull request text

**fix(web): one long name does not push the rest of a list out of the window**

One long customer name, device name or message pushed the other columns of a list out of the window on a laptop, and the actions at the right edge covered what one needs to decide.

- Contracts, quotes and account deletion requests: the customer column has a greatest width, and the whole name is its tooltip.
- EDR findings: severity and status stand under the name of the finding.
- Partner billing summary: a long name takes a second line, so the amounts stay in view.
- Webhooks: Test, Edit and Delete stay at the right edge of the table.
- Audit trail: View details stands in the first column. The detail window no longer runs over on a phone. Clear takes the colours of the theme.
- Event logs: a long message leaves room for the device. The search fields take two rows, so that Start and End can be read in full.
- Trust queue, network changes and baselines: the columns needed for the decision come first. A person who saved their own columns keeps them; "Reset columns" gives the new order.
- Quotes: the deposit words have enough contrast.

Measured in a browser at 360, 768, 1024 and 1280 px in English and German. No change to the API, no migration, no new setting.

Refs #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuvLQ8D8ebhZEYCMULz
