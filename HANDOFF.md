# Working pages and windows on paper

Branch: `fix/working-pages-on-paper`, from `origin/fix/shared-parts-joined-62` (`ed6e65eb12`). No pull request is open.

| # | Point | State |
|---|---|---|
| 1 | A printed ticket loses a part of the conversation | **fixed now.** All comments are on paper, no reply form. One thing is left for the owner of `TicketWorkbench.tsx`: printed from a window of 1024 px or wider, the details do not print and one empty sheet follows (before: three). One line repairs both, see "Lines for files of others" |
| 2 | An open window lies on every printed sheet | **fixed now.** The codes: one sheet instead of five, with product, account and day |
| 3 | Working pages print their buttons | **fixed now** |
| 4 | The timesheet on paper has no name | **fixed now** |
| 5 | The note "The header shows …; this page shows …" prints | **fixed now**, in the three places that draw it (shared record header, organization, device) |
| 6 | The time in the audit trail wraps | **fixed now.** 13 to 14 entries a sheet instead of 9 to 10 with the same data |

## Deviations

1. **`W/auth/MfaRecoveryCodes.tsx` does not exist**, in this state or in the history that I have. The sheet with codes is drawn by `IssuedRecoveryCodes` in `W/settings/MFASettings.tsx`. The lines for paper are a new small part, `W/auth/RecoveryCodesOnPaper.tsx`, mounted there in one line. If somebody else creates `MfaRecoveryCodes.tsx`, mount it there as well.
2. **"Marks in the pages named"** I read as: also in the shared parts that draw those pages (list table, cards, pager, filter bar, record header, fact popover, the button "Connect Desktop"). Other pages with these parts lose the same buttons on paper.
3. **The strip of tabs is not hidden as a whole.** Its open tab stays and looks like a heading. That needs no second text in each page.
4. **A rule in place of many marks:** a button stays when it holds a block, has the class `text-left` (the class of names, tiles and lines here), or is text without an icon in the cell of a table. Only the others that hold a value have `data-print="keep"`.
5. **Two repairs beyond the list, needed by it:** a run of three or more changes in a ticket is folded into a button; on paper they are written out. The due date of an invoice is a button for a person who may change it, and keeps its text.
6. **Filters are hidden, as the brief says,** so a filtered list does not say on paper that it is filtered. See "Decisions".
7. A tick box in a form (not a row of a list) stays: it is a value.

## Sheets

Printed from the built web app with the made-up answers of `e2e-tests/narrow-windows` (with 25 comments and 30 audit entries added), by Chromium, A4 portrait, window 1280 × 800. This is not a running product with a database. Each cell: sheets in English light / German dark / English dark / German light.

| Page | Before | After | What is on them |
|---|---|---|---|
| Ticket, 25 comments | 7 / 8 / 7 / 8 | 5 / 5 / 5 / 5 | Before: comment 2 missing (English), boxes cut under the reply form, three empty sheets at the end. After: all comments; the last sheet is empty (see point 1) |
| Ticket, other organization in the header | 7 / 8 / 7 / 8 | 5 / 5 / 5 / 5 | The note about the header is gone, the customer stays |
| Ticket, window 1800 px | 7 / 8 / 7 / 8 | 5 / 5 / 5 / 5 | As the first row |
| Window with recovery codes | 5 / 5 / 5 / 5 | 1 / 1 / 1 / 1 | Before: the window on every sheet, over the profile. After: codes, account, day |
| Drawer (an audit entry) | 4 / 3 / 4 / 3 | 1 / 1 / 1 / 1 | Only the drawer |
| Two windows over each other | 4 / 3 / 4 / 3 | 1 / 1 / 1 / 1 | Only the upper one |
| Invoice, tab Detail | 2 / 2 / 2 / 2 | 2 / 2 / 2 / 2 | Buttons and "Record payment" gone; due date kept |
| Contract | 2 / 2 / 2 / 2 | 2 / 2 / 2 / 2 | Buttons, search, pages and row tick boxes gone; "Portal" (a value) kept |
| Timesheet | 2 / 2 / 2 / 2 | 2 / 2 / 2 / 2 | Name and days on top; tick boxes, "Edit" and "Delete" gone |
| Audit trail, 30 entries | 4 / 3 / 4 / 3 | 3 / 3 / 3 / 3 | Time in one line, no filters, no "View details" |
| Posture report | 1 / 1 / 1 / 1 | 1 / 1 / 1 / 1 | All figures kept; category and window stay, they say what the report counts |
| Device list | 1 / 1 / 1 / 1 | 1 / 1 / 1 / 1 | Filters, tick boxes and buttons gone |
| Device, Overview | 2 / 3 / 2 / 3 | 3 / 3 / 3 / 3 | Buttons and tabs gone; larger text |
| Device, Hardware | 3 / 2 / 3 / 2 | 2 / 2 / 2 / 2 | As above |
| Device, Software | 1 / 1 / 1 / 1 | 1 / 1 / 1 / 1 | Search and publisher gone; publisher cut, as before |
| Device, Alerts | 1 / 2 / 1 / 2 | 2 / 2 / 2 / 2 | The second sheet holds only the edge of the box |
| Organization, Overview | 3 / 3 / 3 / 3 | 4 / 4 / 4 / 4 | Not named in the brief; larger text |
| Alerts | 1 / 1 / 1 / 1 | 1 / 1 / 1 / 1 | Not named in the brief; its own tick boxes and links as tabs stay |
| Preview of an invoice | 2 / 2 / 2 / 2 | 2 / 2 / 2 / 2 | The same, pixel for pixel |
| Preview of a quote | 1 / 1 / 1 / 1 | 1 / 1 / 1 / 1 | The same, pixel for pixel |

Some pages have a sheet more: Chromium shrinks a page that is wider than the sheet, and without the wide strips it no longer has to (read from the sheets: the text is larger; not measured). I looked at every sheet after the change in at least one combination, at the named pages in two or more, and counted the sheets in all four.

**Still cut, as before:** very wide tables at the right edge: software of a device (publisher), lines of an invoice with very long amounts, memory modules, device list (columns after CPU). The test names are extremely long words.

**Preview of a quote and an invoice:** the sheets are the same pixel for pixel before and after, in all four combinations.

**Customer portal:** not printed. No file of `apps/portal` or `packages/` is changed, and `print.css` is loaded by the web app alone.

## Checks

- Web tests: 1663 of 3816 files ran, all passed (30401 tests passed, 1 skipped, 1 todo). These are every test of each folder that I changed, of `layouts`, `styles` and `lib/i18n`, and every test that reads files from disk.
- `npx astro check`: 0 errors, 0 warnings, on the final state.
- `pnpm pre-pr`: 79 of 80 checks passed. The one that failed, `golangci-lint`, had no `pcap.h` on this machine (no Go file is changed here). With the header installed, the same command ran alone: 0 issues. The whole of `pre-pr` was not run again.
- API, contract and integration tests: not run, no file of the API is changed.
- Production build of the web app: passes.

## Seen red

Each test ran against the old sources first.

- Points 1 to 6: 31 failed of 598 in 20 files, each for the missing mark, rule or text (for example `expected 'block' to be 'none'`, `expected 'normal' to be 'nowrap !important'`, `Unable to find … recovery-codes-on-paper`).
- After the review: 15 failed of 229 in 8 files, for the missing mark, and `RangeError: Invalid time value` for a week in the address that is no date. That error came from my own first version of point 4 and never left this branch.

## Review

One reviewer read the difference. Fixed: due date of an invoice, the week that is no date, folded changes of a ticket, the count of hidden guests in the device list, detections of an anomaly, "N more values" of a network device, and two buttons that still printed ("Reset" of a monitor, "+" of a billing period). Left: filters (see "Decisions").

## To look at in a browser

1. A ticket with 25 comments and three status changes in a row, window 1280 px: print. All comments and changes, no reply form. Also in Firefox and Safari: only Chromium was tried.
2. The same ticket with the line for `TicketWorkbench.tsx` in: the details stand below the conversation, no empty sheet.
3. Profile, "Generate new codes": print with the window open. One sheet with account and day.
4. An audit entry, "View details", then print: only the drawer. Then a question over a drawer: only the question.
5. An invoice that is sent, as a person who may change it, tab Detail: the due date is there; no "Send", no "Record payment".
6. A device whose open tab stands in "More" (narrow window): its name is the heading.
7. Timesheet: your own, and one of another technician, chosen in the list. Then an empty week of a technician without the right to list users: days, no name (nothing on the page knows it).
8. Device list with a VM host that is folded: "N guest VMs hidden" is on paper.
9. A page with the working organization set to another customer: no note about the header, the name of the customer is there.

## Decisions for the owner

1. **Should a filtered list say on paper that it is filtered?** Today nothing says it. Recommendation: yes, later, one line of text for paper in the filter bar and the audit trail.
2. **Should a ticket always print its details?** Recommendation: yes, with the line below. On a narrow window it then prints both parts as well, also when only one tab is open.

## Lines for files of others

**`W/tickets/TicketWorkbench.tsx`, line 167** (tried in a scratch build: 5 sheets, all comments, then the details, no empty sheet):

```ts
const wide = useMediaQuery('print, (min-width: 1024px)', true);
```

Reason: the width of the paper is under 1024 px, so the page changes to its tabs while it is being printed.

**`data-print="keep"`** on buttons that hold a value, on pages outside this brief. Without it their text is not on paper:

- `W/alerts/AlertsSummary.tsx` ~231 (count for each severity)
- `W/common/AiInitiatorChip.tsx` ~116
- `W/software/ComplianceDashboard.tsx` ~966, ~1004, ~1031 (counts)
- `W/configurationPolicies/featureTabs/WakeStatusPanel.tsx` ~182
- `W/billing/quotes/AcceptanceEvidenceControl.tsx` ~108 (file name)
- `W/settings/ConnectedAppsList.tsx` ~72
- `W/settings/partnerSettings/InheritanceLine.tsx` ~53
- `W/flows/FlowStepList.tsx` ~217
- `W/reports/ReportBuilder.tsx` ~855
- `W/vulnerabilities/SoftwareGroupTable.tsx` ~204, `W/vulnerabilities/VulnerabilityTable.tsx` ~210 (cards on a phone)
- `W/remote/RegistryEditor.tsx` ~1172

**Windows that do not use `Dialog` or `Drawer`** have no `.dialog-backdrop`, so point 2 does not reach them. Nothing to change in `Dialog.tsx`.

**`apps/web/DESIGN.md`**, one line for the marks: "On paper: `print:hidden` for a part that is only for the screen; `data-print="keep"` on a button whose text is a value; `data-print="one-line"` for a time in a table."

**Documentation (`D/`):** no page describes printing; nothing to change.

## Release note

Printing from the console is cleaner. A ticket prints its whole conversation, an open window prints alone, and working pages leave out their buttons, filters and tick boxes. A printed timesheet says whose it is and for which days, and a sheet of recovery codes names the account and the day.

## Pull request text

**fix(web): working pages and open windows on paper**

What a person prints from the console is now what they read on the page.

- A ticket prints all comments and changes, without the reply form.
- An open dialog or drawer prints alone; of two, the upper one. A sheet of recovery codes names the product, the account and the day.
- Buttons, filter bars, row tick boxes and the form "Record payment" are left out. A button that holds a name or a figure keeps its text, and the open tab stands as a heading.
- A timesheet says whose it is and for which days.
- The note about the organization in the header is left out; the name of the customer stays.
- The time of an audit entry stands in one line.

`styles/print.css` carries the rules. Marks: `data-print="whole" | "keep" | "one-line"` and `print:hidden`. Previews of quotes and invoices print exactly as before. Two new texts, in all eight languages. No API change, no migration.

Refs #14905

## Round 2

`origin/fix/shared-parts-joined-66` was not there; I read `-65`, which does not hold this branch. Nothing was merged.

| # | Point | State | Commit |
|---|---|---|---|
| 1 | The ticket list prints empty | **fixed now.** Two causes: the rule for lists, and the box of `/tickets`, which keeps the height of the window. With the rule alone, 2 of 60 added tickets were on paper; now 60 of 60 are, on `/tickets` and in the tab of an organization. A row is not split between two sheets | `e12729896c` |
| 2 | States and names vanish | **fixed now.** The rule, the places that you named, and what the walk and a search found. Tables below | `accff9fe83` |
| 3 | Windows from the second sheet on | **fixed now.** A table 70 rem wide with 90 rows: six sheets, the names of the columns on each, the last column on paper | `0332c398c5` |
| 4 | An open action menu prints over the text | **fixed now.** Everything that stands beside the frame at the end of `body` and is not a window is hidden. The sheets of a device with and without the open menu have the same text | `3c2de52e2c` |
| 5 | Head of a device | **fixed now.** The folded facts stand there, on more lines | `9018438a40` |
| 6 | 10 px on the screen | **fixed now.** 12 px below the last row became 2 px, as it was before this branch | `cb0441b49b` |

### Every `role="listbox"`

| File | What it is | Printed |
|---|---|---|
| `tickets/TicketQueueList.tsx` | the queue of tickets | **yes**, without the tick boxes |
| `shared/TimezoneSelect.tsx` | open choice in a popover | no (`print:hidden` on the popover) |
| `billing/shared/OrgCombobox.tsx` | open choice in a popover | no (`print:hidden` on the popover) |
| `catalog/CatalogItemPicker.tsx` | open choice at the end of `body` | no (rule of point 4) |
| `layout/CommandPalette.tsx` | search, a window of its own | no, unless the search is open: then it is the open window, and prints alone on one sheet |

The list in `configurationPolicies/featureTabs/InlineEntityPicker.tsx` has no such role; its popover has `print:hidden` too. `layouts/printedLists.test.tsx` fails for a new listbox until somebody writes down what it is.

### What only the rule takes away

Every page of `pages.ts`, printed from a window of 1280 and of 360 px, with and without the rule (68 pages, 136 visits). These got the mark:

| Found by | Text | File |
|---|---|---|
| your list | status; script of a job; Target OS; Type and Billing; "64 on offline devices"; Bundle; versions and number of devices; counts and failures of a removal | `WebhookList`, `InlineEntityPicker`, `ScriptForm`, `CatalogItemEditorDrawer`, `AlertsSummary`, `CatalogBundleContents`, `software/titles/columns`, `TitleRemovalStatus` |
| the walk | "Recently resolved (1)" | `integrations/ConnectionHealthPanel.tsx` |
| the walk | the open tab ("All", "Scans") | `automations/AutomationsPage.tsx`, `security/SecurityScansPage.tsx` |
| a search of the source | chosen push mode | `integrations/AccountingConnectionPanel.tsx` |
| a search of the source | chosen roles and systems; chosen kinds of data | `configurationPolicies/AssignmentRoleOsFilters.tsx`, `sensitiveData/PoliciesTab.tsx`, `sensitiveData/CreateScanModal.tsx` |
| a search of the source | lines shown in a chart; chosen range | `security/TrendsPage.tsx`, `ai-risk/AiRiskDashboard.tsx` |
| a search of the source | state of a baseline | `auditBaselines/BaselineList.tsx` |
| a search of the source | figures and counts | `backup/BackupVerificationOverview.tsx`, `BackupProfilePolicies.tsx`, `SeedSeriesRow.tsx`, `billing/InvoiceLineDevices.tsx`, `patches/PatchDevicesPopover.tsx`, `settings/portalAccess/PortalAccessPolicyForm.tsx` |
| a search of the source | names and paths | `backup/SnapshotBrowser.tsx`, `admin/PreviewFeaturesAdmin.tsx`, `topology/*` (five files), `remote/FileManager.tsx`, `remote/RegistryEditor.tsx` |

The walk sees only what its made-up answers fill, so I also searched the source for buttons that hold data. That search reads text and can miss one. A part chosen by its class alone got the mark only while it is chosen.

These 223 texts still go:

| Text | Page | What it is |
|---|---|---|
| + More details | `/billing/quotes/:id` | action: opens a menu, a form or a part of the page |
| Actions | `/devices/:id#hardware` and 9 more | action: opens a menu, a form or a part of the page |
| Add | `/devices` and 1 more | action: opens a menu, a form or a part of the page |
| Add from catalog | `/billing/quotes/:id` | action: opens a menu, a form or a part of the page |
| Add from detected tools | `/organizations/:id#trust` | action: opens a menu, a form or a part of the page |
| AI lookup | `/billing/quotes/:id` | action: opens a menu, a form or a part of the page |
| Breeze AI | `/scripts/:id` | action: opens a menu, a form or a part of the page |
| Columns | `/devices` and 29 more | action: opens a menu, a form or a part of the page |
| Deny | `/approvals` | action: opens a menu, a form or a part of the page |
| Export CSV | `/devices` and 2 more | action: opens a menu, a form or a part of the page |
| Link device | `/tickets/new` | action: opens a menu, a form or a part of the page |
| Show 1 earlier version | `/scripts/:id` | action: opens a menu, a form or a part of the page |
| Show offending services & components | `/devices/:id#overview` | action: opens a menu, a form or a part of the page |
| Variables | `/scripts/:id` | action: opens a menu, a form or a part of the page |
| 128 Critical | `/alerts` | figure, has the mark on your side (`AlertsSummary.tsx`), not on this branch |
| 256 High | `/alerts` | figure, has the mark on your side (`AlertsSummary.tsx`), not on this branch |
| 300 Low | `/alerts` | figure, has the mark on your side (`AlertsSummary.tsx`), not on this branch |
| 512 Medium | `/alerts` | figure, has the mark on your side (`AlertsSummary.tsx`), not on this branch |
| 88 Info | `/alerts` | figure, has the mark on your side (`AlertsSummary.tsx`), not on this branch |
| 1y | `/devices/:id#performance` | choice that is not made, or a tool of an editor |
| 30d | `/devices/:id#overview` and 1 more | choice that is not made, or a tool of an editor |
| 7d | `/devices/:id#overview` and 1 more | choice that is not made, or a tool of an editor |
| Agreement / terms | `/billing/quotes/:id` | choice that is not made, or a tool of an editor |
| All orgs | `/devices/groups` | choice that is not made, or a tool of an editor |
| All runs | `/devices/:id#scripts` | choice that is not made, or a tool of an editor |
| Awaiting signature | `/organizations/:id#billing` | choice that is not made, or a tool of an editor |
| Bold | `/organizations/:id#trust` and 1 more | choice that is not made, or a tool of an editor |
| Bulleted list | `/organizations/:id#trust` and 1 more | choice that is not made, or a tool of an editor |
| Callout | `/billing/quotes/:id` | choice that is not made, or a tool of an editor |
| Compact | `/profile` | choice that is not made, or a tool of an editor |
| Dark | `/profile` | choice that is not made, or a tool of an editor |
| Declined / voided / expired | `/organizations/:id#billing` | choice that is not made, or a tool of an editor |
| Dense | `/profile` | choice that is not made, or a tool of an editor |
| Heading | `/organizations/:id#trust` and 1 more | choice that is not made, or a tool of an editor |
| Image | `/billing/quotes/:id` | choice that is not made, or a tool of an editor |
| Italic | `/organizations/:id#trust` and 1 more | choice that is not made, or a tool of an editor |
| Light | `/profile` | choice that is not made, or a tool of an editor |
| Link | `/organizations/:id#trust` and 1 more | choice that is not made, or a tool of an editor |
| Newest | `/approvals` | choice that is not made, or a tool of an editor |
| Numbered list | `/organizations/:id#trust` and 1 more | choice that is not made, or a tool of an editor |
| Organization groups | `/devices/groups` | choice that is not made, or a tool of an editor |
| Pricing table | `/billing/quotes/:id` | choice that is not made, or a tool of an editor |
| Rich text | `/billing/quotes/:id` | choice that is not made, or a tool of an editor |
| Show cost & margin | `/billing/invoices/:id` and 1 more | choice that is not made, or a tool of an editor |
| Single select | `/security/scans` | choice that is not made, or a tool of an editor |
| Subheading | `/organizations/:id#trust` and 1 more | choice that is not made, or a tool of an editor |
| Table | `/organizations/:id#trust` and 1 more | choice that is not made, or a tool of an editor |
| Underline | `/organizations/:id#trust` and 1 more | choice that is not made, or a tool of an editor |
| Unlinked only | `/organizations/:id#billing` | choice that is not made, or a tool of an editor |
| 4 more | `/devices/:id#hardware` and 9 more | opens what is folded; the facts themselves are on paper (point 5) |
| Accept on behalf | `/billing/quotes/:id` | action |
| Ack | `/devices/:id#alerts` | action |
| Acknowledge | `/alerts/:id` | action |
| Add contact | `/organizations/:id#contacts` | action |
| Add Custom Field | `/settings/custom-fields` | action |
| Add deliverable | `/organizations/:id#service` | action |
| Add exit code | `/scripts/:id` | action |
| Add item | `/settings/catalog` | action |
| Add key date | `/organizations/:id#overview` | action |
| Add manually | `/organizations/:id#trust` | action |
| Add organization | `/organizations` | action |
| Add parameter | `/scripts/:id` | action |
| Add passkey | `/profile` | action |
| Add question | `/organizations/:id#trust` | action |
| Add routing rule | `/alerts/delivery` | action |
| Add section | `/billing/quotes/:id` | action |
| Add site | `/organizations/:id#sites` and 1 more | action |
| Add status | `/settings/ticketing` | action |
| Add website | `/organizations/:id#trust` | action |
| Apply | `/tickets/:id` | action |
| Apply template set | `/organizations/:id#service` | action |
| Apply time policy now | `/devices/:id#details` | action |
| Approve | `/approvals` | action |
| Ask AI about reliability | `/devices/:id#overview` | action |
| Ask AI about this | `/devices/:id#hardware` and 22 more | action |
| Assign | `/devices/unassigned#000000000006` | action |
| Attach to configuration policy… | `/alerts/monitors` | action |
| Bulk import | `/organizations` | action |
| Cancel | `/devices/unassigned#000000000006` and 2 more | action |
| Cancel scan | `/security/scans` | action |
| Change | `/profile` | action |
| Change password | `/profile` | action |
| Change picture | `/profile` | action |
| Collect now | `/devices/:id#security` | action |
| Connect | `/profile` | action |
| Convert everything… | `/alerts/monitors` | action |
| Copy invoice link | `/billing/invoices/:id` | action |
| Copy link | `/organizations/:id#trust` | action |
| Copy snippet | `/organizations/:id#trust` | action |
| Copy with a different owner or parent | `/configuration-policies/:id` | action |
| Create Group | `/devices/groups` | action |
| Create Key | `/settings/api-keys` and 1 more | action |
| Create Role | `/settings/roles` | action |
| Create ticket | `/devices/:id#alerts` and 1 more | action |
| Declare | `/organizations/:id#trust` | action |
| Delete | `/devices/groups` and 3 more | action |
| Delete expired | `/settings/enrollment-keys` | action |
| details | `/devices/:id#overview` | action |
| Dismiss | `/devices/:id#patches` and 2 more | action |
| Download CSV | `/organizations/:id#trust` | action |
| Download JSON | `/organizations/:id#trust` | action |
| Download PDF | `/billing/invoices/:id` and 1 more | action |
| Duplicate | `/scripts/:id` | action |
| Edit | `/devices/groups` and 5 more | action |
| Edit details | `/configuration-policies/:id` | action |
| Export | `/patches` and 1 more | action |
| Export billables | `/billing/invoices` | action |
| Export Logs | `/organizations/:id#activity` | action |
| Generate | `/alerts/:id` | action |
| Generate new codes | `/profile` | action |
| Import | `/devices` | action |
| Import bundle | `/scripts` | action |
| Import CSV | `/organizations/:id#contacts` | action |
| Import from another RMM | `/settings/custom-fields` | action |
| Import from Library | `/scripts` | action |
| Import from Pax8 | `/settings/catalog` | action |
| Import from TD SYNNEX | `/settings/catalog` | action |
| Install 3rd-party patches (0) (1 pending approval) | `/devices/:id#patches` | action |
| Install latest | `/devices/:id#patches` | action |
| Install pending OS patches (0) | `/devices/:id#patches` | action |
| Invite user | `/organizations/:id#users` and 1 more | action |
| Mark work done | `/devices/:id#overview` | action |
| Move down | `/organizations/:id#trust` | action |
| Move up | `/organizations/:id#trust` | action |
| New Channel | `/alerts/delivery` | action |
| New escalation policy | `/alerts/delivery` | action |
| New invoice | `/organizations/:id#billing` and 1 more | action |
| New quote | `/organizations/:id#billing` and 1 more | action |
| New ring | `/configuration-policies/:id` | action |
| New variable | `/settings/variables` | action |
| Not right | `/tickets/:id` | action |
| Preview | `/organizations/:id#trust` | action |
| Publish update | `/organizations/:id#trust` | action |
| Push to QuickBooks | `/billing/invoices/:id` | action |
| Re-check | `/devices/:id#patches` | action |
| Re-declare | `/organizations/:id#trust` | action |
| Record signed agreement | `/organizations/:id#billing` | action |
| Refresh | `/devices/groups` and 7 more | action |
| Refresh patch data | `/devices/:id#patches` | action |
| Register this device | `/profile` | action |
| Reinstall 12.4.1 | `/devices/:id#patches` | action |
| Remove | `/organizations/:id#trust` and 2 more | action |
| Remove from dashboard | `/devices/groups` | action |
| Remove key | `/profile` | action |
| Remove old device | `/devices/:id#hardware` and 9 more | action |
| Rename | `/profile` | action |
| Request payment | `/billing/invoices/:id` | action |
| Research deeper | `/alerts/:id` | action |
| Reset customer link | `/billing/invoices/:id` | action |
| Reset to inherited | `/organizations/:id#trust` | action |
| Resolve | `/devices/:id#alerts` | action |
| Restart tour | `/profile` | action |
| Resync | `/devices/:id#details` | action |
| Reveal | `/devices/:id#security` | action |
| Reverse | `/billing/invoices/:id` | action |
| Review | `/alerts/monitors` | action |
| Revoke | `/profile` | action |
| Rotate key | `/devices/:id#security` | action |
| Run 3rd-party scan | `/devices/:id#patches` | action |
| Run all backups | `/backup` | action |
| Run on devices | `/scripts/:id` | action |
| Run OS patch scan | `/devices/:id#patches` | action |
| Run overdue backups | `/backup` | action |
| Run Scan | `/patches` | action |
| Run script | `/devices/:id#hardware` and 9 more | action |
| Save | `/organizations/:id#trust` and 1 more | action |
| Save access settings | `/organizations/:id#trust` | action |
| Save billing settings | `/settings/billing#documents` | action |
| Save Changes | `/scripts/:id` | action |
| Save changes | `/profile` | action |
| Save content | `/organizations/:id#trust` | action |
| Save defaults | `/alerts/monitors` | action |
| Save documents | `/organizations/:id#trust` | action |
| Save FAQ | `/organizations/:id#trust` | action |
| Save key | `/profile` | action |
| Save Settings | `/settings/partner` | action |
| Save subprocessors | `/organizations/:id#trust` | action |
| Save websites | `/organizations/:id#trust` | action |
| Save · reaches 2246 devices | `/configuration-policies/:id` | action |
| See all | `/backup` | action |
| See all alerts | `/backup` | action |
| Select all 3 shown | `/tickets` | action |
| Send for signature | `/organizations/:id#billing` | action |
| Send message | `/organizations/:id#overview` and 10 more | action |
| Send proposal | `/billing/quotes/:id` | action |
| Set timezone to expected | `/devices/:id#details` | action |
| Shortcuts ? | `/tickets` | action |
| Show on dashboard | `/devices/groups` | action |
| Show only Northwind Harbour Logistics Partners | `/approvals` | action |
| Show processes | `/devices/:id#performance` | action |
| Start scan | `/security/scans` | action |
| Start shadow for all convertible | `/jobs` | action |
| Suppress | `/devices/:id#alerts` | action |
| Test | `/alerts/delivery` | action |
| Test Run | `/scripts/:id` | action |
| Tidy with AI | `/billing/quotes/:id` | action |
| Undo | `/alerts/monitors` | action |
| Uninstall | `/devices/:id#software` | action |
| Unpublish | `/organizations/:id#trust` | action |
| Update | `/devices/:id#software` | action |
| Upload document | `/organizations/:id#documents` | action |
| Use default | `/organizations/:id#trust` | action |
| Use partner default | `/alerts/delivery` | action |
| View all | `/backup` | action |
| View Connection health documentation | `/integrations` | action |
| View details | `/organizations/:id#activity` | action |
| Void invoice | `/billing/invoices/:id` | action |
| Withdraw | `/organizations/:id#trust` | action |
| ↑ | `/organizations/:id#trust` | action |
| ↓ | `/organizations/:id#trust` | action |
| Alert workflows | `/jobs` | tab that is not open |
| On demand | `/jobs` | tab that is not open |
| Scheduled | `/jobs` | tab that is not open |
| Sweeps | `/security/scans` | tab that is not open |
| Threats | `/security/scans` | tab that is not open |
| Webhooks | `/jobs` | tab that is not open |
| All | `/devices/:id#activities` and 1 more | filter |
| All devices | `/security/scans` | filter |
| Device: all | `/pam#requests` | filter |
| Failed | `/devices/:id#activities` | filter |
| Filters | `/organizations/:id#activity` | filter |
| Success | `/devices/:id#activities` | filter |
| More | `/devices/:id#hardware` and 9 more | opens the other tabs (the name of an open one stays) |

### Seen red

With the tests of this round and the source of `f50a38d3f5`: 51 of 187 tests in 5 files failed, 50 for the right reason (the queue and its tick boxes, a made choice, the table in a window, four kinds of popover, the folded facts, the run as one child of the feed, and one for each marked place). One failed for a wrong anchor of my own, which is repaired. The test for a long queue came later: red with the old page, and red with the old rules.

### Checks of round 2

| Check | Result |
|---|---|
| Web tests: the print tests, `src/styles`, `src/layouts`, every changed folder with everything below, every test that reads the source from disk | 2,267 of 3,816 files, all passed (42,270 tests passed, 5 skipped, 1 todo). Afterwards one test file got a missing property (`31cf1a8dbd`); it and `dashboardPrint.test.ts` ran again: 87 of 87 passed |
| `npx astro check` | 0 errors, 0 warnings (7,351 files). The first run found two type errors in the new test; they are fixed |
| The pages of round 1 again, English light and German dark, 21 pages | 42 of 42 printed. 15 pages have the same number of sheets and the same text as after round 1, among them ticket, windows, previews, timesheet, audit trail, device list. Changed as meant: alerts (the offline count), contract (the chosen filter "Signed" stays), the four tabs of a device (its facts; Hardware has three sheets in English instead of two) |
| Ticket list, 3 and 63 rows; tab Tickets of an organization; window with a long, wide table; device with and without the open menu | looked at the first sheets of each |
| `pnpm pre-pr` | not run in this round: you did not list it |

As in round 1: Chromium, the built app, made-up answers; the long list and the long table were put into the page by a script. No running product, no Firefox, no Safari. No second person read this round's difference.

### Lines for when the branches meet

- **`-65` conflicts with this branch in two files.** `webhooks/WebhookList.tsx`: take the version of `-65` and put `data-print="keep"` on the `<button>` in the cell of the status (about line 218). Then change the anchor in `layouts/printedLists.test.tsx` from `'handleToggle(webhook, event)}'` to `'onToggle(webhook, status'`. `automations/AutomationsPage.tsx`: take `-65` and put `data-print={tab === key ? 'keep' : undefined}` on the button in `JobTabs` (about line 211).
- `alerts/AlertsSummary.tsx`: here only the count of offline devices has the mark; the severity counts have it on your side.

### Not done

- "Import tickets" and "Create ticket" on the ticket list, and links like them on other pages, still print: they are links, not buttons, and the rule is about buttons.

### Corrected sentences

**Pull request text**, in place of the third point and with one more:

- Buttons, filter bars, row tick boxes and the form "Record payment" are left out. A button that says a name, a figure or a state keeps its text, a choice that is made stays, and the open tab stands as a heading.
- The list of tickets prints every row, and a table in an open window repeats its head and fits the sheet. An open menu is not printed, and the facts of a device that are folded on the screen are on paper.

**Release note:**

Printing from the console is cleaner. A ticket prints its whole conversation, the list of tickets prints every row, and an open window prints alone. Working pages leave out their buttons, filters and tick boxes, and keep the names, figures and states that stand in them. A printed timesheet says whose it is and for which days, and a sheet of recovery codes names the account and the day.
