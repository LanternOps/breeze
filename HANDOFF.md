# Ticketing, billing, catalog and deliverable template settings: handoff

- PR: #15504, https://github.com/LanternOps/breeze/pull/15504 (review summary and `@strix-security review` posted after the last push)
- Work branch: `fix/ticketing-and-billing-settings-say-more`
- Review run: in-session reviewer subagent

## Findings

| # | Finding | Result |
|---|---|---|
| 1 | catalog F2, Pax8 imports always taxable | fixed: a "Taxable" box in the import, on by default; the API already took the value |
| 2 | catalog F9, item editor drops edits | fixed: Escape, Cancel, close and a click outside ask; leaving the page asks too |
| 3 | ticketing F2, "Active" badge on a switched-off template | fixed |
| 4 | ticketing F6, order arrows swap with another table | fixed: they move within the table shown |
| 5 | ticketing F7, "Re-test" says nothing | fixed: good and bad results are said |
| 6 | ticketing F9, "SLA enforcement arrives" text | fixed |
| 7 | ticketing F11, "copied" when nothing was copied | fixed |
| 8 | ticketing F12, mailbox disconnected on one click | fixed for Microsoft 365 and Gmail |
| 9 | ticketing F13, canned response and step deleted on one click | fixed |
| 10 | deliverable templates F2, empty days saved as 7 and 14 | fixed: refused at the field, nothing sent |
| 11 | deliverable templates F3, deliverable deleted on one click | fixed |
| 12 | billing F4, "Reminder settings saved" for fees | fixed |
| 13 | billing F6, work type archived on one click | fixed: the question names the effect on ticket categories |
| 14 | billing F8, typed work type name lost | fixed, also when another rename is opened |
| 15 | billing F9, wrong website disables Save elsewhere | fixed: Save leads to the field |
| 16 | billing F12, billing profile drawer drops edits | fixed |
| 17 | catalog F10, organization prices and image save at once | fixed by saying so in both sections (see Decisions) |
| 18 | ticketing F14, label correction changes the key | fixed: a stored field keeps its key |
| 19 | ticketing F15, step cannot be renamed or moved | fixed |
| 20 | ticketing F16, routing rule editor off screen | fixed: a drawer; Back asks before it drops text |
| 21 | billing F2, "Organization usage is unavailable." | fixed: looked up when the menu opens |
| 22 | billing F7, archived profiles hidden, no restore | fixed for profiles and work types |
| 23 | billing F10, Save undoes a colleague's change | fixed in the web; three required fields need the API for a complete answer (see below) |
| 24 | catalog F11, "USD 12.5", no way to the organization | fixed: an amount, and the name links to the organization |
| 25 | ticketing F10, no message after reorder or switch | fixed |
| 26 | deliverable templates F5, two names for one switch | fixed: the name of the deliverable itself |
| 27 | billing F11, "clients", fee in hundredths of a percent | fixed |
| 28 | billing F13, one message for all, Archive disabled without a reason | fixed |
| 29 | ticketing F17, hand-written tab strip | fixed: `OverflowTabs` |

None was fixed on `main` already.

## Checks (round 1; for the current state see Round 2)

| Check | Result |
|---|---|
| New tests on the old code | red for the intended reason: ticketing 27, billing 32, catalog 14, deliverable templates 13, after the review 4 |
| `npx vitest run` on the 22 changed test files, final commit | 602 passed |
| `npx vitest run src/lib/__tests__ src/lib/i18n src/locales`, final commit | 1855 passed, 1 todo |
| `npx vitest run src/components/settings`, before the review commit | 4380 passed (265 files) |
| `npx vitest run src/components/billing src/components/shared src/locales`, before the review commit | 3948 passed (275 files) |
| `npx astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr` (contracts, ESLint on changed files, type checks), final commit | 59 passed, 0 failed, 0 skipped |

## Review summary

Twelve findings. Fixed: typed text dropped by another checklist step, another work type and Back from a routing rule; an open step still counted after its template was deleted; typing while Billing saves; stale usage in a profile menu (no test of its own); a test that proved too little; an outdated comment. Not changed: three points under "Left" and "One private note", and one that is right as it is (a new item whose bundle components were not saved still asks).

## Not verified

- No browser: layout at 390, 1024 and 1280 px was not measured.
- Playwright was not run; `autopay-processing-fees.spec.ts` was adapted.
- The complete web and API unit suites and the integration suites were left to CI. CI results were not awaited.

## Refused calls

None.

## Left

- Text typed in the editors of canned responses, intake forms, statuses and categories can still be dropped by another Edit, New or tab. It was so before and is not in the list; the diff had reached its limit.
- Removing an organization price or the product image in the catalog editor still happens on one click.
- The Pax8 import window still has its own overlay, on the baseline as before.

## Needs the API

- `PATCH /partner/billing-settings` requires currency, invoice prefix and payment terms in every request. The page reads those three again just before it saves, so a change made between that read and the save can still be undone. A route that takes only the changed fields would close it.

## Look at in a browser

- `/settings/ticketing#statuses`: move a status with the arrows; the first and last of each table have no arrow past the end.
- `#routing`: click a rule; type; press Back.
- `#forms`: correct the label of a stored field that the title template uses, and save.
- `#email`: Re-test and Disconnect on a connected mailbox.
- `#templates`: a template switched off; rename, move and delete a step; delete a canned response.
- The tab strip at 390 px (tabs go under More).
- `/settings/billing#rates`: open the menu of a profile that organizations use; the default profile's Archive; archive and restore a profile and a work type.
- `/settings/billing#documents`: type a website without `https://`, go to Defaults, press Save.
- `/settings/billing`, Payments: card fee in percent.
- `/settings/catalog`: edit an item, change the name, press Escape; an item with an organization price; the Pax8 import window (Pax8 connected).
- `/settings/deliverable-templates`: empty the lead days and save; remove a deliverable; delete a set; a user with `contracts:read` only.

## Decisions for the owner

- **Pax8 and tax:** these products are software, so "Auto-tax hardware items" does not cover them. The import has its own box, on by default as before. A product imported earlier keeps its tax setting.
- **Catalog editor:** organization prices and the image still save at once, and now say so. Holding them back until Save would be a larger change.
- **Restoring a billing profile asks first**, because organizations keep their assignment through an archive and get its rates again.
- **Card fee** is typed in percent with at most two decimals and stored as before.
- **Billing fields are locked while a save runs**, because the answer replaces them.
- **Gmail disconnect** does not say what happens to replies on existing tickets, because that was not verified.

## Round 2

After the independent review of `9404788dcd`. Same branch, same PR, not merged. Fix commit `801ab6bede`, then merges of `main`; head `17c11a13a0`. `@strix-security review` was posted again after the last push.

| # | Point | Result |
|---|---|---|
| 1 | stored card fee of 0 % | fixed: the typed text is used only when it stands for the stored value and is not empty. 0 shows as 0 with the caption of an own value, for the partner and an organization, loaded and after typing and saving, and can be cleared to inherit |
| 2 | decimal comma | fixed: a text field with `inputMode="decimal"` that takes a point or a comma. Text that is no number is refused at the field and never stored as "inherit" |
| 3 | steps changed by a colleague | fixed for move, rename and delete: after a 400, 404 or 409 the page reads the steps again and says what happened. The new text of a deleted step goes to the field for a new step. If nothing changed, or the list cannot be read, the reason of the server is shown |
| 4 | shared percent formatter | fixed: `formatPercent` for both percentages |
| 5 | controls follow the permissions of their routes | fixed for the controls named: routing rules (create, edit, reorder, switch) and the Microsoft 365 mailbox (Re-test, Disconnect), with the reason |

| Check | Result |
|---|---|
| New tests on the old code | red for the intended reason: ticketing 27, billing 32, catalog 14, deliverable templates 13, after the first review 4, after the second 18 |
| `npx vitest run src/components/settings`, with `main` merged | 4476 passed (270 files) |
| `npx vitest run src/components/billing src/components/shared src/lib/__tests__ src/lib/i18n src/locales`, with `main` merged | 5210 passed, 1 todo, 1 failed: the overlay baseline list, which still held a merge conflict |
| The conflict resolved: `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and the test files of round 2 | 2247 passed, 1 todo (123 files) |
| `npx astro check`, with `main` merged | 0 errors, 0 warnings |
| `pnpm pre-pr` (contracts, ESLint on changed files, type checks) | 59 passed, 0 failed, 0 skipped |

- Of the 18 red tests, 2 are existing ones that now expect text instead of a number in the fee field.
- A merge conflict in `no-fixed-inset-overlay.txt` was resolved by dropping both lines: each side had removed one of them.
- `InheritedField` in `components/shared` got an optional `inputMode`, because point 2 needs it. Nothing else uses it.
- `e2e-tests/tests/autopay-processing-fees.spec.ts` needs no change (it fills `3`). It was not run.
- Docs: no name of a control changed.

**Not verified in round 2:** no browser; Playwright not run; the complete suites are left to CI, whose result was not awaited. No reviewer subagent was run on this round.

**Decisions for the owner, round 2**

- The PR now has 2,830 changed lines without locales, above the 2,500 at which the brief says to stop adding. Only the five points were added.
- Percentages follow the user's language for numbers, so the fee reads "2,50 %" for a German user. The field itself shows a stored value with a point until something is typed.

**Look at in a browser, round 2:** `/settings/billing`, Payments, with a stored fee of 0 % and typing `1,5`; `/settings/ticketing#templates` in two windows, delete a step in one and move a step in the other; `#routing` as a user who can only read tickets.

## Release note

Settings for ticketing, billing, catalog and deliverable templates now ask before they delete something or drop unsaved text, and say what each action did. You can restore archived billing profiles and work types, rename and reorder checklist steps, choose whether a Pax8 import is taxable, and enter the card fee as a percentage.

## One private note for the orchestrator

One private note for the orchestrator: look at `apps/web/src/components/settings/M365MailboxCard.tsx`, `GmailMailboxCard.tsx` and `InboundFallbackAssigneeEditor.tsx` in the same folder.
