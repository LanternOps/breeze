# Handoff: same-page links and billing details

PR 15239: https://github.com/LanternOps/breeze/pull/15239
Branch `fix/same-page-links-and-billing-details`, tip `8a913f5e41`. CI was still running when this was written.

**First thing to look at:** the typecheck of `apps/api` never finished here (out of memory, also when run alone). CI has to answer it.

## Points

| Point | State | What was done, or why not |
|---|---|---|
| 1-4 Same-page hash links | Done | All links found are listed below; the guard test now follows addresses built elsewhere |
| 5 Portal: void invoices | Done | Not part of the total outstanding; the page of a void invoice no longer reads "Balance due" |
| 6 Catalog currency | Done | `GET /catalog` answers with `partnerCurrencyCode`; the catalog screens read it there |
| 7 Voiding a contract invoice | Done | Both dialogs say that the period is not billed again and name the way to reissue |
| 8 Dates on the organization overview | Half | Plain dates keep their day. "Issued" is left: the server stamps the UTC day, so it is no display fault. See decision 1 |
| 9 Dates in the console's language | Done | `lib/dateOnly.ts`, `billing/shared/format.ts`, the banner of a declined quote |
| 10 Contract header on a narrow screen | Done | Wraps; seen at 390 px |
| 11 Amounts with too many decimals | Done | Payment, invoice line and contract line say so at the field |
| 12 Tax rate | Done | Up to three decimals, in the console's language |
| 13 Period on the invoice | **Left** | Neither `invoices` nor `invoice_lines` holds a period, `getInvoice` does not read `contract_billing_periods`, and the lines are written in `contractService.ts`, which was off limits |
| 14 Tile of open tickets | Done | "With open tickets" counts organizations; the line below reads "Tickets: 4 open, 10 SLA breached" |
| 15 Assignee list | Done | Ticket and bulk bar offer active users only; a former assignee keeps the name. The filter of the ticket list still offers everybody, so old tickets can be found |
| 16 Refused reads | Done | `/organizations` and `/discovery` say that access is missing, without a retry |
| 17 Fallback map | Done | Cause below |
| 18 Timesheet | Done | Date and text use the same language in the first render; the person select is no longer cut off |

**Cause of 17.** The map lives in `components/discovery/NetworkTopologyMap.tsx`. It was built with the `preset` layout, which only reads saved positions. No layout ever ran, except by the Auto-arrange button in edit mode. `discovery/topologyArrange.ts` now arranges what has no saved position, the same way at every load.

## Same-page links found

Fixed:

- `shared/RecordJumpOffs`, `shared/ActionMenu`, `shared/record/RecordHeader`
- `layout/Breadcrumbs`, `layout/KeyboardShortcutsHelp`
- `sites/record/SiteAppliedPoliciesList`
- `devices/time/DomainGroupView`
- `security/VulnerabilitiesPage`, `security/sweeps/SweepDialog`
- `ai/AiApprovalDialog`, `ai/AiPlanReviewCard`, `ai/WispConcernsPanel`
- `backup/BackupOverviewContent`
- `topology/TopologyExplorer`
- `tickets/TicketComposerZone`
- `flows/flowListActions`
- `configurationPolicies/featureTabs/LegacyFreezeNotice` (mounted nowhere at present)
- `auth/MfaPolicyOffBanner` (found by the review)

Looked at, no fault: `SiteList`, `AlertSubjectChip`, `ReadinessChips`, `PrinterSuppliesTable`, `UserLink`, `EntityLink`, "view all" on the organization overview, the docs link in `AiChatMessages`.

Left, the folder belongs to another change: `software/DeploymentWizard.tsx` and `software/fleetDeployment/FleetDeploymentOutcome.tsx`, both to `/software#policies`. The software page has no such tab, so the address has to change too; the policies are at `/software-policies`.

## Seen red before the change

| Part | Failing first |
|---|---|
| Links | 15 web tests |
| Portal and void invoices | 6 portal, 1 web |
| Catalog currency | 1 API, 32 web |
| Rest of billing | 18 web, 4 shared |
| Tickets, organizations, discovery, time | 14 web |
| Review fixes | banner, tax rate and guard (web), void invoice (portal) |

The first version of the banner test passed without the fix, because the test browser follows hash links itself. It was corrected and then seen red.

## Checks

| Check | Result |
|---|---|
| Web: all component folders changed, `src/lib`, `src/locales`, `src/__tests__` | 1463 files, 22903 passed, 2 failed (tests of `ActionMenu` links, corrected since) |
| Web after the review fixes | 150 files, 2450 passed |
| Web after merging `main` | 649 files, 11144 passed; web typecheck clean |
| Portal, whole suite | 160 files, 1820 passed; after the review fixes the 3 invoice files, 104 passed |
| `packages/shared`, whole suite | 422 files, 9654 passed |
| API: catalog, invoices, tickets | 330 files, 8258 passed |
| All contract tests | 286 files, 9491 passed |
| `node --test .github/scripts/*.test.mjs` | 1652 passed |
| `pnpm pre-pr` | 60 of 61 gates passed; **the API typecheck failed for lack of memory** |
| Browser, API answered by fixtures | Contract header at 390 px, German timesheet west of UTC without a hydration error, fallback map with 14 unplaced devices |

`pre-pr`, the contract tests and the API, portal and shared suites ran before the last merge of `main`, not again after it. The full web run came before the review fixes.

## Review

Run: in-session reviewer subagent. 9 findings, 1 important (the MFA banner link). 6 dealt with, 3 left: the software links, the ticket routing rules, and the map after one device is placed by hand. The PR comment has the list.

## Refused calls

None.

## Not verified

- The API typecheck.
- Left to CI: the whole API unit suite, web folders this PR does not touch, the integration suites, the end-to-end tests.
- Nothing ran against a real API or database.
- The translations were not read by native speakers.
- The new storage key of the map view has no test.
- `main` moved by one more commit just before the last push; that commit is not merged into the branch. GitHub reported the PR as mergeable.

## Decisions for the owner

1. **Which day is an invoice issued?** The server stamps the UTC day, so an invoice issued in the evening west of UTC carries the next day. Stamping in the partner's time zone also moves the due date, the year in the number and the PDF. Recommended, as a change of its own. Places: `invoiceService.ts`, `quoteLifecycle.ts`, `quoteAcceptService.ts`.
2. **Period on the invoice (13).** Needs a read of `contract_billing_periods` in `getInvoice`, or a column. The read is enough to show it.
3. **Ticket routing rules** still offer invited and disabled people; such a rule leaves its tickets unassigned. The helper `assignableUsers` fits there.
4. **Fallback map:** save the worked-out positions when somebody places the first device? Today the others are arranged below it at the next load.

## Release note

Links to a tab of the page you are already on now open that tab, and invoices, contracts and the catalog show the right currency, dates and tax rate and refuse amounts with too many decimals. Tickets can be assigned only to people who can sign in, and the network map spreads out devices nobody has placed yet.
