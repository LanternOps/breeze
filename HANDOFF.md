## State

Finished. Branch read: `fix/shared-parts-joined-61` at `71d4409df7`. No product code was changed.

`W/` = `apps/web/src/components/`, `L/` = `apps/web/src/`, `A/` = `apps/api/src/`.

How each point was found is written beside it:
- **seen** = done in the running product, with the file or the sheet opened
- **scratch** = shown with a small test in a scratch folder
- **read** = found in the code only, not seen running

Test data: a customer with a long German name, 60 devices in each of two organizations, an invoice and a quote of 60 lines, a contract of 40 lines, a ticket with 25 comments, 40 time entries, 120 lines of audit trail.

**In short**
- The row counts are mostly right. Device list, audit trail and session history export all pages of the list.
- The worst faults are on documents that leave the house: the invoice PDF, and the date of a report PDF.
- Printing works for documents (the Preview of a quote or an invoice). It does not work for working pages: buttons are printed, and on a ticket a comment is lost.
- From the dark theme the five pages tried (quote, invoice, contract, two tabs of a device) print on white.

---

## 1. Findings, the worst for a person first

### 1. The invoice PDF prints a long customer name over the address (seen)
- **Did:** downloaded the PDF of an invoice for a customer whose name needs two lines.
- **Came:** the second line of the name lies on the street line. A long name of the sender does the same.
- **Should:** the address starts below the name, as in the quote PDF.
- **Where:** `A/services/invoicePdf.ts:226-245` (fixed `y + 28`, then `+= 13`). The quote does it right with `doc.y` (`A/services/quotePdf.ts:815-845`).
- **Repair, tried:** `let fromY = Math.max(y + 28, doc.y + 1)`, the same for `billY`, and each `x += N` becomes `x = Math.max(x + N, doc.y + 1)`. Name and address stand apart. All 114 `invoicePdf*` tests pass, the golden ones unchanged.

### 2. An old report says that it was made today (seen)
- **Did:** downloaded the PDF of a report run completed on 3 November 2026, on 2 January 2027.
- **Came:** "Prepared Jan 2, 2027", and the file `hardware_lifecycle-report-2027-01-02.pdf`. The figures are those of November.
- **Should:** the day of the run, in the text and in the name. The portal does it right (`completedAt`, `A/services/portal/reportsSelfService.ts:846`).
- **Where:** `W/reports/reportExport.ts` (`new Date()` for the name and for `generatedAt`), called from `W/reports/ReportsList.tsx:527`. Read, same cause: `W/fleetDesign/FleetDesignPage.tsx:463`, `W/aiAgents/RunDetailPage.tsx:1575,1610`, and the name of CSV and Excel files in `A/routes/reports/runs.ts:559`.
- **Repair, tried:** a `generatedAt` option in `exportReport`, filled with `run.completedAt`. The file name then carries the day of the run, and the 57 existing `reportExport*` tests pass. The text inside the repaired PDF was not looked at. No type check was run.

### 3. A printed ticket loses a part of the conversation (seen)
- **Did:** printed a ticket with 25 comments.
- **Came:** 4 sheets. The reply box lies over the conversation on the first sheet. Comment 2 is not on paper at all and comment 3 is partly covered. The buttons, the choices and the reply form are printed.
- **Should:** the whole conversation, without the form.
- **Where:** `W/tickets/TicketWorkbench.tsx:986` and `:1077` (a box of a fixed height that scrolls, `min-h-0` and `basis-0`). `L/styles/print.css` opens the overflow but not the height.
- **Repair, tried** as a style added to the page: in print, `basis-0` boxes get `flex: none; height: auto`, and their parents `display: block; height: auto`. All 25 comments are on paper (8 sheets), and no reply form.

### 4. Recovery codes: the window lies on every sheet, over the profile (seen)
- **Did:** set up two-factor sign-in and printed the window "Save your recovery codes".
- **Came:** 4 sheets. The codes stand on each of them, over the grey form with name and e-mail address. "Copy codes" and "Done" are printed too. The codes are shown only once, so many people will print here.
- **Should:** one sheet with the codes.
- **Where:** `W/shared/Dialog.tsx:466` (`fixed inset-0`), with no rule for a window in `L/styles/print.css`. It applies to every window of the product.
- **Repair, tried** as a style: when a `.dialog-backdrop` is open, hide each `[data-frame]` without it, make the backdrop `position: static` and hide its buttons. Result: one clean sheet. The sheet should also say which product and which account the codes are for.

### 5. A loss is not a number in the spreadsheet (scratch)
- **Did:** opened a CSV with negative amounts (for example the margin in "client profitability") in LibreOffice.
- **Came:** `-120.50` is written as `'-120.50` and becomes text. A sum leaves every loss out and is too high, without a warning.
- **Should:** a number.
- **Where:** `packages/shared/src/utils/csvExport.ts:18-28`. The protection against formulas takes every leading minus.
- **Repair, tried:** return the value unchanged when it matches `/^-\d+(\.\d+)?$/`. 23 existing tests pass. Real formulas stay neutralized.

### 6. "Export" of patch compliance is a different thing from the list beside it (seen)
- **Did:** pressed "Export" beside the list of devices, with a ring chosen.
- **Came:** a file of 14 lines `metric,value` with codes such as `org_id` and `scanned_devices`. No device is in it, and no name of the customer. The chosen ring is sent and ignored: a request with an invented ring also gave a full file. The file is called `patch-compliance-<id>.csv`, and the message shows that same id.
- **Should:** the devices of the list with the same filter, or a button that says "Summary of the whole organization".
- **Meanwhile (read):** the button is active again as soon as the job is queued. Who leaves the page loses the download. A failure is told.
- **Where:** `A/routes/patches/schemas.ts:211` (no `ringId`), `A/jobs/patchComplianceReportWorker.ts:192-230`, `W/patches/usePatchComplianceExport.ts`, `W/patches/PatchComplianceDeviceList.tsx:186`.
- **Smallest repair, not tried:** the honest label, readable names, the customer in the file name. The ring needs a change in the worker.

### 7. Names outside Western Europe come out garbled in PDFs (scratch)
- **Did:** made an invoice for "Łódź Şirket", and one in Cyrillic.
- **Came:** wrong characters, or empty boxes with the condensed theme. The product ships in Turkish, so this meets real customers. German is correct.
- **Where:** `A/services/documentThemes.ts:86-94`, `packages/shared/src/reportPdf/reportPdf.ts:1474`.
- **Repair, not small:** embed a font with Latin Extended (and Cyrillic) in both PDF writers.

### 8. Working pages print their buttons (seen)

| Page | What was on paper |
|---|---|
| Invoice, tab Detail (opens first) | "Ask AI", "Send invoice", "Void invoice", the form "Record payment", and an empty last sheet |
| Quote, a draft | The editor: 13 sheets with fields, checkboxes, "Tidy with AI" |
| Device | "Wake", "Run script", "Power", the strip of tabs; only the open tab |
| Contract | "Ask AI about this", "Send for signature", "…" |
| Timesheet | "Edit" and "Delete" on each entry, checkboxes, "Log time"; **no name of the person**, only "My timesheet" |
| Audit trail | "Filters", "Export Logs", "View details" on each line |
| Posture report | "Refresh", "Export CSV" |
| Report, ad hoc | The whole form above the table; only page 1 of 3 (25 of 62 rows; the sheet says so) |
| Device list | Search, filters, "Export CSV", checkboxes |

- On the web pages for one record of another customer, the note "The header shows … ; this page shows …" is printed as well. On paper there is no header.
- **Where:** `L/styles/print.css` hides the frame and the last column of a table, but no button in the page. Timesheet: `W/time/TimesheetPage.tsx:829`.
- **Repair, tried** as a style: hide `button`, checkboxes, `textarea` and `[role=tablist]` in `[data-frame='page']`, except in a `thead` and except buttons with a block inside. Invoice (4 sheets, no empty one), device and timesheet are clean. **It also hid the tile "Never scanned" of the posture report, which is a button.** So the rule needs a marker such as `data-print="keep"` for such tiles. Input fields and choices stayed.
- **Meanwhile a person can** use Preview for quotes and invoices, which prints well.

### 9. CSV files and a German Excel (bytes seen; Excel itself not tried)
- No CSV carries a byte order mark. By known behaviour of Excel, a double click then shows `MÃ¼ller` for `Müller`.
- By the same known behaviour a German Excel puts a file with commas into one column. The xlsx export of reports has neither problem.
- **Where:** nothing in web, API or shared writes the mark.
- **Smallest repair, not tried:** in `L/lib/downloadBlob.ts` put `\uFEFF` in front of a `text/csv` blob. This covers the web downloads that use it and leaves the API as it is for scripts. An Excel choice on the device list would solve the comma.

### 10. "Disk usage" is missing from the device export without a word (seen)
- **Did:** switched the column "Disk Usage" on and exported.
- **Came:** every other column, no "Disk Usage", and no message. There is a message for left-out columns, but this one is filtered out before it.
- **Where:** `W/devices/list/deviceListExport.ts`, `NOT_EXPORTED` and `exportPlan`.
- **Smallest repair, not tried:** add the label to `omitted` for a visible column in `NOT_EXPORTED`.

### 11. Files speak in codes where the page speaks in words

| File | What stands in it | Page says | Where |
|---|---|---|---|
| Audit trail (seen) | `actorId`, `device.update`, `success` | User, "Updated device", "Succeeded" | `A/routes/auditLogs.ts` |
| Report CSV and Excel (seen for CSV) | `deviceId`, `ramTotalMb` | "Device ID", "Ram Total Mb" | `W/reports/reportExport.ts`; a comment says it is on purpose, for scripts |
| Session history (seen) | `desktop`, `disconnected`; English heads in every language; no organization | Translated words | `W/remote/SessionHistoryPage.tsx:100` |
| Portal devices (seen) | `windows`, `offline`, `unknown`; no hostname | "Windows", "OFFLINE", "Not known" | `A/services/portal/deviceReadModel.ts:157-194` |
| Access requests audit (read) | Codes as heads, the last one "Organization" | Translated words | `W/pam/PamAuditTab.tsx:55-235` |
| Billable entries (seen) | `snake_case`, `not_billed` | Words | `A/routes/tickets/export.ts` |
| Quote, to be ordered (read) | `partNumber`, `extCost` | Words | `W/billing/quotes/QuoteOrderBreakdown.tsx:174-194` |
| Time status (seen) | Codes, and a sentence in line 1, so the heads are in line 2 | Words | `A/routes/timeStatus.ts` |
| AI usage (read) | `snake_case`, money in cents | Words | `A/routes/clientAi/adminUsage.ts`; pinned as a contract |

- **Smallest repair:** for files that a person downloads, the words of the page. Where a script reads the file, keep the code and add a column with the word. This is a decision for the owner, because some of it is documented as intended.

### 12. The event log export says neither how much nor from where (read)
- It holds only the events loaded and filtered at that moment, and the button does not say so.
- Dates have no zone. The name is `<Log>-events.csv` without the device.
- **Where:** `W/remote/EventViewer.tsx:241-265, 644`.
- **Smallest repair:** the number in the button, ISO dates, the device in the name.

### 13. Names of files do not say for whom (seen)
- Portal report: `portal-report-<id>.pdf` (`A/routes/portal/reports.ts:140,166`).
- `audit-logs-…`, `session-history-…`, `devices-…`, `fleet-posture-rmm-…` and `device_inventory-report-…` carry a UTC date and no customer.
- The portal device file shows how it should be: `<customer>-devices-2027-01-02.csv`.

### 14. Sheets 2 to 4 of an invoice PDF carry no number (seen)
- No page number and no invoice number, so a lost sheet is not noticed. The quote PDF has both (`A/services/quotePdf.ts:1217-1241`).
- **Where:** `A/services/invoicePdf.ts`. **Repair:** take over the footer of the quote.
- "Page X of Y" and "CONTENTS" of the quote are fixed in English (read). Labels such as "INVOICE" on a German invoice are English by a written decision; only mentioned.

### 15. The device inventory PDF gives the widest column to an id (seen)
- 60 devices make 9 readable pages with heads on each. But the device id takes the most room, the states are codes, and no customer is named.
- **Where:** `packages/shared/src/reportPdf/reportPdf.ts`, generic table. **Repair:** leave `deviceId` out of the PDF and name the customer.

### 16. Smaller points
- Audit trail on paper: about six entries on a sheet, because the time wraps to three lines (seen).
- Access requests audit: pages are read without removing doubles, so a request that arrives meanwhile can give a double or a missing line; the session history already solves this (read).
- Session history: a duration of 0 is written as empty (read).
- Device comparison "PDF" opens a window without style or language (read, `W/devices/deviceCompareExport.ts`).
- `L/lib/downloadBlob.ts` frees the file in the same moment in which it starts the download; the trust export waits 60 seconds on purpose (read). No failure was seen.
- The portal has no print style. Invoice and devices print well all the same, with the bar "Menu, New ticket, Sign out" and the button on sheet 1 (seen).

---

## 2. A long export, and one that fails

"Slow" = each answer held back by 4 seconds. "Fails" = the server answers 500.

| Export | Meanwhile | When it fails |
|---|---|---|
| Invoice PDF | "Preparing…", button locked. Good | "Could not download the invoice PDF." Good |
| Session history | Button locked, text unchanged | Message, the page stays |
| **Audit trail** | **Nothing. The button stays active, a second click starts a second export** | Message, the page stays |
| Device list | Not timed | Message, the page stays |
| Posture report | Made from the page, at once | Cannot fail on the server |
| Patch compliance (read) | Banner with an id; button active again at once | Message |
| Portal, invoice PDF | Not timed | "Could not download the invoice PDF. Try again in a moment." Good |
| Portal, reports and devices (read) | Plain links: only what the browser shows | No message in the page |

- The messages of audit trail, sessions and devices pass on the server's own English sentence, when there is one.
- **Audit trail:** `W/audit/AuditLogViewer.tsx:448-478`. Repair: one state `exporting`, as in the session history.
- **Limits are told:** audit trail 10,000 lines (note on the page), device list above 10,000 (read: refused with a message), access requests and session history (read: partial file, named as such).

---

## 3. What holds and needs nothing

- **Device list:** "This page", "Selected (n)" and "All matching (n)" with the number. 62, 50 and, after a search, 3 rows, each as on the page and in its order. English heads are a ruling of the owner.
- **Audit trail and session history:** all pages, for the chosen organization. Filters are passed (read).
- Comma, quote and umlaut stand right in the files. Times in ISO with `Z`, or with "UTC" in the portal.
- **Invoice PDF, quote PDF:** 60 lines on 4 pages each, heads repeated, total once and equal to the page (600.00).
- **Report PDF:** an empty list says "No data available for the selected filters."
- **On paper:** heads of tables repeat on each sheet of invoice, contract, audit trail, device list and report.

---

## 4. List of exports and downloads

**Web, CSV:** device list; device comparison; posture report; time status and its history; patch compliance; printers (supplies, usage); reports (ad hoc, saved, runs, series); audit trail; log search; session history; event log; access requests audit; access review; billable entries; AI for Office usage; quote "to be ordered" (also as copied table); trust questionnaire; sample for the import of organizations.

**Web, Excel:** reports. An Excel report sent by e-mail comes as CSV, and the choice says so.

**Web, PDF:** quote; invoice; signed agreements and templates; reports; AI impact; agent run narrative; fleet design; device comparison (a print window).

**Web, JSON and others:** trust questionnaire; script bundle; filters that could not be converted; proof of acceptance; documents of an organization; attachments of tickets; artifacts of runs; files of a device; incident report (text); installers; recovery package of the backup; manifests of the Office add-ins.

**API only:** audit of elevations; export of a tenant.

**Portal:** devices CSV; report PDF and CSV; invoice, quote and agreement PDF; documents; trust documents; attachments of tickets.

**Printed by people:** the ten of the brief, and the device list, the preview of a quote or an invoice, and the portal pages for invoices and devices.

---

## 5. Packages, no file in two of them

| # | Package | Findings | Files |
|---|---|---|---|
| A | Invoice PDF: header, footer | 1, 14 | `A/services/invoicePdf.ts`, `A/services/quotePdf.ts` |
| B | Day, heads and name of a report file | 2, 11, 13 | `W/reports/reportExport.ts`, `W/reports/ReportsList.tsx`, `W/fleetDesign/FleetDesignPage.tsx`, `W/aiAgents/RunDetailPage.tsx`, `A/routes/reports/runs.ts` |
| C | Paper | 3, 4, 8, 16 | `L/styles/print.css`, `W/shared/Dialog.tsx`, `W/tickets/TicketWorkbench.tsx`, `W/time/TimesheetPage.tsx`, `W/devices/FleetPostureReport.tsx` |
| D | CSV basis | 5, 9 | `packages/shared/src/utils/csvExport.ts`, `L/lib/downloadBlob.ts` |
| E | Patch compliance | 6 | `A/routes/patches/schemas.ts`, `A/jobs/patchComplianceReportWorker.ts`, `W/patches/usePatchComplianceExport.ts`, `W/patches/PatchComplianceDeviceList.tsx` |
| F | Fonts and columns of PDFs | 7, 15 | `A/services/documentThemes.ts`, `packages/shared/src/reportPdf/reportPdf.ts` |
| G | Device list and comparison | 10, 16 | `W/devices/list/deviceListExport.ts`, `W/devices/deviceCompareExport.ts` |
| H | Records: audit, sessions, events, access requests | 11, 12, 13, 16, section 2 | `W/audit/AuditLogViewer.tsx`, `A/routes/auditLogs.ts`, `W/remote/SessionHistoryPage.tsx`, `W/remote/EventViewer.tsx`, `W/pam/PamAuditTab.tsx` |
| I | Portal | 11, 13 | `A/routes/portal/reports.ts`, `A/services/portal/deviceReadModel.ts` |
| J | Billing and time files | 11 | `A/routes/tickets/export.ts`, `W/billing/quotes/QuoteOrderBreakdown.tsx`, `A/routes/timeStatus.ts` |

Order: A, B and D are small and concern money and papers that leave the house. Then C.

---

## 6. Not reached

- Excel itself: there was none on the machine. Files were opened with LibreOffice.
- Printing from the dark theme: ticket, timesheet, audit trail, posture report, reports and recovery codes.
- The signed agreement PDF, and the AI impact, narrative and fleet design PDFs.
- The pages in German. The data was German, the interface English; that the files are not translated was read in the code.
- Exports in the browser of printers (no printers in the data), access requests (button locked, no entries), access review, log search, event log, trust questionnaire, script bundle and quote "to be ordered".
- An export of several thousand rows. "Slow" was a held-back answer, not a large file.
- The page for forced two-factor setup: `W/auth/ForcedMfaSetupPage.tsx` also shows the codes; its print was not tried.
- Points for the owner and private notes for the orchestrator: none.
