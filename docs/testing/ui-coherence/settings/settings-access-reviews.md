# `/settings/access-reviews`: Access reviews

- Component: `components/settings/AccessReviewPage.tsx`, `components/settings/AccessReviewList.tsx`, `components/settings/AccessReviewForm.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, a review as the person who was asked to do it, the e-mail that is sent, narrow screens.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | n/a (one search field and one status filter) | code |
| 7 | A view before a page | Partial | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

## Shared faults on this page

Described, with cost and fix, in the [area README](README.md#shared-faults) under the same number.

- 1, a hand-written page header (rule 13). `components/settings/AccessReviewPage.tsx:603-607`.
- 2, hand-written overlays (rule 14). Create and review. `components/settings/AccessReviewForm.tsx:119`; `components/settings/AccessReviewPage.tsx:709`.
- 3, the browser's own question box (rule 14). Complete, which takes access away. `components/settings/AccessReviewPage.tsx:510`.
- 5, english text or stored codes (rule 4). The status, and the column names of the CSV. `components/settings/AccessReviewPage.tsx:157-175,728`.
- 7, a failed read drawn as empty (rule 15). When the reviewers cannot be read, the form says "No reviewers found." `components/settings/AccessReviewForm.tsx:213-215`; `components/settings/AccessReviewPage.tsx:232-233`.
- 8, no access shown as a failed load (rule 15). A partner user without access to all organizations gets this always. `components/settings/AccessReviewPage.tsx:203-206,587-599`; `apps/api/src/routes/accessReviews.ts:44-52`.
- 9, state that is not in the address (rule 12). An open review cannot be linked. `components/settings/AccessReviewList.tsx:118-145`; `components/settings/AccessReviewPage.tsx:808-823`.
- 11, names that are plain text (rule 2). `components/settings/AccessReviewPage.tsx:920-930`.
- 12, no sorting, no pages (rule 13). `components/settings/AccessReviewList.tsx:147-170`.

## Findings

### F1. Several reviewers can be ticked, but only the first is stored; with none ticked you become the reviewer. The page says neither.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/AccessReviewForm.tsx:92-104,216-233`; `components/settings/AccessReviewPage.tsx:357-358`; `apps/api/src/routes/accessReviews.ts:58,139`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: a single choice that shows the default. Filed: . Fixed: .

### F2. When the message to the reviewer fails after a review is created, the error is cleared at once and the window closes as if all went well.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/AccessReviewPage.tsx:338-346,378,198-203`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: a message that stays, through `runAction`. Filed: . Fixed: .

### F3. The choice "Scope" changes nothing: an MSP user always gets a review of MSP staff, never of the selected customer.

- Rule: 10. Mark: Partial.
- Evidence: `components/settings/AccessReviewForm.tsx:184-199`; `components/settings/AccessReviewPage.tsx:359`; `apps/api/src/routes/accessReviews.ts:54-59,70-80`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: replace the choice with a sentence that says who will be reviewed. Filed: . Fixed: .

### F4. When Complete is refused, the page says only "Failed to complete review", behind the window; the reason from the server is dropped.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/AccessReviewPage.tsx:512-526,609`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: `runAction` with the server's text. Filed: . Fixed: .

### F5. On its due date a review already reads "1 day overdue"; "Due today" can never appear.

- Rule: 15. Mark: Partial.
- Evidence: `components/settings/AccessReviewPage.tsx:128-153`; `components/settings/AccessReviewList.tsx:51-70`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: compare calendar days. Filed: . Fixed: .

### F6. A finished review still shows "days overdue" in the list.

- Rule: 15. Mark: Partial.
- Evidence: `components/settings/AccessReviewList.tsx:195-206`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: no due text once it is completed. Filed: . Fixed: .

### F7. Every single decision reloads the review: the filter goes back to "all", the selection is cleared and reasons typed for other rows are lost.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/AccessReviewPage.tsx:408-409,245-256`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: update the one row. Filed: . Fixed: .

### F8. When part of a decision for several people fails, the ones that were saved are not shown, and the error is behind the window.

- Rule: 5. Mark: Partial.
- Evidence: `components/settings/AccessReviewPage.tsx:430-460`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: an outcome per row and a refresh. Filed: . Fixed: .

### F9. When creating a review is refused and there are none yet, the page becomes an error page and what was typed is gone.

- Rule: 15. Mark: Partial.
- Evidence: `components/settings/AccessReviewPage.tsx:380-381,587-599`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: keep the form open and show the message in it. Filed: . Fixed: .

### F10. A person's row shows three permissions and "+N more", which cannot be opened, so the decision is made without seeing the rest.

- Rule: 7. Mark: Partial.
- Evidence: `components/settings/AccessReviewPage.tsx:932-943`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: let it expand. Filed: . Fixed: .

### F11. "Last Active" is the last sign-in, which the users page calls "Last login".

- Rule: 4. Mark: Partial.
- Evidence: `components/settings/AccessReviewPage.tsx:888-892,950`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: "Last login". Filed: . Fixed: .

### F12. With no reviews at all, the list says "No access reviews match your criteria."

- Rule: 15. Mark: Partial.
- Evidence: `components/settings/AccessReviewList.tsx:223-230`. Verified in code.
- Cost: C. Size: S.
- Belongs to: S1.
- Fix: `EmptyState` with "New review". Filed: . Fixed: .
