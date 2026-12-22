# `/agreements/signed`: Signed agreements

- Component: `components/agreements/SignedAgreementsPage.tsx`. Type: List.
- Marked in code at `613231353701d6a004dae27bce65611850a3dca5`, 2026-12-22. In the app: not run.
- Not looked at: the signing page the customer sees; the content of the certified copy; what each role sees; the live sending of mail.

The marks are for the shell and its tabs together. Paths are under `apps/web/src/` unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | n/a: the rule covers devices, assets, tickets and alerts | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a: the list has no bulk action | code |
| 6 | One filter language | Fail | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

## Tabs

| Tab | Where it differs |
|---|---|
| Signed (opens first) | The filed agreements, with the filter "unlinked only": F1, F3, F4, F7. |
| Awaiting signature | Requests that wait for a signature, a table of its own: F2, F5, F6. |
| Declined / voided / expired | The same table with the reason for the end. No row action. |

## Shared faults

Described once in the [area's inventory](README.md#shared-faults).

- SF1, page headers are written by hand (rule 13): `components/agreements/AgreementsShell.tsx:32-35` and `components/agreements/SignedAgreementsPage.tsx:268-272`.
- SF2, lists, their search box and their filters are written by hand (rules 6 and 13): `components/agreements/SignedAgreementsPage.tsx:305-336` and `:374-376`; there is no search, no sort and no organization filter.
- SF3, loading and error states are written by hand, and several have no Retry (rule 15): no Retry at `components/agreements/SignedAgreementsPage.tsx:350-356` and `components/agreements/AgreementRequestsTable.tsx:200-209`.
- SF4, the organization of a row is plain text (rule 2): `components/agreements/SignedAgreementsPage.tsx:418` and `components/agreements/AgreementRequestsTable.tsx:263`.
- SF5, when the organization names cannot be read, the Organization column shows something that is not a name (rule 15): `components/agreements/SignedAgreementsPage.tsx:184-187` and `:418`.
- SF6, dates do not follow the date format and time zone the user chose (rule 4): `components/agreements/SignedAgreementsPage.tsx:14` and `:425`.
- SF9, the tab strip is written by hand (rule 13): `components/agreements/AgreementsShell.tsx:36-55`.

## Findings

### F1. The choice of a contract to link shows the newest 50 contracts of the organization and does not say so; an older contract cannot be linked.
- Rule: 15. Mark: Fail.
- Evidence: `components/agreements/SignedAgreementsPage.tsx:199-208` asks without a limit and `:528-541` draws the choice; the server stops at 50 (`apps/api/src/services/contractService.ts:642-645`). The dialogs for sending and recording do the same (`components/agreements/SendAgreementDialog.tsx:195-200`, `components/agreements/RecordSignedAgreementDialog.tsx:181-188`), verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: a choice that searches on the server, or that says it is cut. Filed: . Fixed: .

### F2. After recording a signed agreement on the view "Awaiting signature" or "Declined / voided / expired", only a passing message confirms it: the new agreement is on another view and the page does not go there.
- Rule: 9. Mark: Partial.
- Evidence: `components/agreements/SignedAgreementsPage.tsx:486-489` and `:152`; after sending, the page does switch to the right view (`:499-503`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: switch to the view "Signed", as sending switches to "Awaiting signature". Filed: . Fixed: .

### F3. A signed agreement does not name its contract: the cell says "View contract" for every linked agreement. The template name is plain text.
- Rule: 2. Mark: Fail.
- Evidence: `components/agreements/SignedAgreementsPage.tsx:441-454` and `:393-397`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: send the contract name with the row and link both names. Filed: . Fixed: .

### F4. The dialog that links an agreement to a contract is written by hand; Escape does not close it and the focus stays on the page behind it.
- Rule: 14. Mark: Partial.
- Evidence: `components/agreements/SignedAgreementsPage.tsx:507-571`; the two other dialogs of the page use the shared `Dialog`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: use `Dialog`. Filed: . Fixed: .

### F5. Delete draft deletes an agreement request on one click, without asking.
- Rule: 9. Mark: Partial.
- Evidence: `components/agreements/AgreementRequestsTable.tsx:318-327` and `:178-191`; withdrawing a sent request does ask (`:308-315`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: ask with `ConfirmDialog`. Filed: . Fixed: .

### F6. Remind mails every recipient on one click, without asking; the row names only the first two.
- Rule: 9. Mark: Partial.
- Evidence: `components/agreements/AgreementRequestsTable.tsx:291-299` and `:124-136`; the row cuts the list at two (`:26`, `:250-251`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: ask, with the list of recipients. Filed: . Fixed: .

### F7. The filter "unlinked only" stays on when the user goes to "Awaiting signature" and back, but a reload in between drops it.
- Rule: 12. Mark: Partial.
- Evidence: `components/agreements/SignedAgreementsPage.tsx:121-127` and `:133-136`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: keep the filter in the hash on every view. Filed: . Fixed: .

### F8. Searching for "signed" finds the page for agreement templates, and "signed agreements" finds no page; this page has no entry of its own.
- Rule: 11. Mark: Partial.
- Evidence: `lib/paletteIndex.ts:76` gives the word "signed" to the templates page, and the sidebar has one entry (`components/layout/Sidebar.tsx:502`); the page is listed in `lib/__tests__/baselines/no-orphan-pages.txt`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: give the palette an entry for this page. Filed: . Fixed: .

### F9. In the first step of sending and when recording an agreement, the main button can be off without saying which field is missing.
- Rule: 9. Mark: Partial.
- Evidence: `components/agreements/SendAgreementDialog.tsx:630-638` and `components/agreements/RecordSignedAgreementDialog.tsx:522-530`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: say what is missing next to the button. Filed: . Fixed: .

### F10. A screen reader announces the tabs of this page as "Agreement templates".
- Rule: 4. Mark: Partial.
- Evidence: `components/agreements/AgreementsShell.tsx:36` uses the name of the first tab for the whole strip, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: name the strip "Agreements". Filed: . Fixed: .
