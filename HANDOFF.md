| Point | Result |
|---|---|
| **S14** Names of the fields in Priorities | **Fixed now.** All three fields of a row are named "Urgent Label", "Urgent Response (min)", "Urgent Resolution (min)". The brief says only "label" was missing. In the code the two time fields had no name either. |
| **S17** Time Tracking refuses Save silently | **Fixed now.** The first wrong field gets the focus. Each wrong field is marked and tied to its own reason. The reason goes as soon as the value is right. |
| **S18** Result of "Run test" | **Fixed now.** The result comes into a `role="status"` that is always there. What could not be applied comes into a `role="alert"` beside it. A test that failed is said by the toast, as before, and not a second time. |
| **S19** Canned responses and intake forms open above the list | **Fixed now.** Both open in the shared `Drawer`. Closing with typed text asks first. The focus goes back to Edit, or to New. |
| **S20** Statuses | **Fixed now.** |
| **S20** Priorities | **Fixed now.** After Save the form is not read again, so text typed meanwhile stays. |
| **S20** Work types (add, rename, after-hours, restore) | **Fixed now.** |
| **S20** Categories | **Partly fixed already.** The rows stayed on screen and older answers were dropped already (`loadSeq` and `changing` in `TicketCategoriesPage.tsx`). **Fixed now:** the focus after Save, Cancel, Add and at the last arrow, the names, and "Loading" that came back for an empty list. |

Branch: `fix/keys-ticket-settings`, from `origin/fix/shared-parts-joined-24`. No pull request is open. Nothing under `apps/api` changed.

## Deviations

1. **Save without a name.** Save and Add no longer use `disabled`, which drops the focus. They are `aria-disabled` and name the missing field with the shared `MissingFieldsHint`. In the add lines of Categories and Work types only a screen reader gets that text, and pressing Add goes to the empty field.
2. **Default time of a category (1 to 1440 minutes).** Save was switched off without a reason. Now Save marks the field and says the reason (new text).
3. **A refused intake form** goes to the first wrong field. The reasons are at the bottom of the drawer and the field can be far above.
4. **Fields inside an intake form.** Move and Remove kept no focus. A moved field now keeps it. After Remove it goes to the label of the next field, not to its Remove, because a second press would take that field too.
5. **An order that is refused is taken back at once** (Statuses, Categories). Before, it stayed on screen when the next read failed too.
6. **Approval settings changed while Time Tracking is being saved stay.** Before, the answer replaced them.
7. **A failed first read uses the shared `ReadFailed`.** Retry keeps the focus and a second failure is said again.
8. **Test ids in Time Tracking** now follow the field: `time-suggestions-min-session-error`, `time-suggestions-merge-gap-error`, `location-suggestions-radius-error`, `approval-ttl-error`. Nothing outside the test of the card used the old ones.
9. **Older tests changed on purpose:** the checks for `disabled` on arrows and on Save/Add in Statuses and Categories now check `aria-disabled`, and the ones for Save and Add also that nothing is sent.
10. **Wrong translations that are now a drawer title, a field name or a hint:** "Nouvelle forme", "Étiquette de terrain" and "Carrosserie" in both French catalogs, "Nueva forma" in Spanish.
11. Error toasts that had a fixed English text in Statuses and Priorities use their translated text.

## Checks

All on the final code of `fix/keys-ticket-settings`.

| Check | Result |
|---|---|
| Web tests: all of `components/settings` and `components/billing`, every web test that reads files from disk, `src/lib/i18n`, `src/locales` | 672 of 672 files passed; 12,568 tests passed, 1 is a `todo` from before |
| Of these, new: `ticketSettingsKeyboard.test.tsx` | 55 tests passed |
| `npx astro check` in `apps/web` | On the first commit: 0 errors, 0 warnings. On the final code it ran as part of `pnpm pre-pr` and passed. |
| `pnpm pre-pr` | 71 passed, 0 failed, 0 skipped |
| Tests of `apps/api` | Not run, nothing changed there |

Once, `astro check` ran beside four test files, against "one heavy command at a time". Everything after that ran one by one.

## What was seen red

- The first 39 keyboard tests, before any change. One of them ("a new status") was red for a wrong reason, an address missing in the mock. That was corrected.
- After the review, 13 tests against the code from before the fixes: refused order (2), Retry after a failed first read (6), restored work type, Create without a name, refused intake form, options of a list field, approval settings changed during Save.
- Not seen red on their own, because they were written beside the change: "a new status given up after the question", "typed text that is given up" and "a category with a wrong default time".

## Review

One reviewer read the diff and named 8 points. All 8 were right and are fixed: a restored work type was reported as missing in Billing, a refused intake form did not go to the field, a refused order stayed, approval settings were overwritten, Retry gave no sign, buttons without a reason, wrong translations, and one name for all label fields.

## To look at in a browser

jsdom has no layout, no screen reader and does not drop the focus from a control that gets disabled. Not looked at in a browser:

1. Settings → Ticketing → Statuses, with three custom statuses in one group. With the keyboard: Deactivate, Activate, arrow down to the end, Edit, Save, Cancel. The focus ring stays in the row.
2. The same on Categories, with one category that has a child.
3. Priorities: type `4h`, press Save. The form stays and shows 240.
4. Settings → Billing → Rates, with two work types: add, rename, tick after-hours, archive, restore.
5. Canned responses, with two entries: open Edit, type, press Escape, keep the text, close, delete the first. Look at the drawer at 375 px too.
6. Intake forms, with one form of three fields, one of them a list: the drawer at 1280 px and at 375 px. The preview stands beside the fields from 768 px on. Clear the name and press Save while scrolled to the end: the page goes to the name.
7. Time Tracking: minimum session `5` and merge gap `999`, press Save. Both reasons stand under their fields and the line does not jump.
8. Routing, "Test a ticket", with a rule that matches and one that sets a category that is switched off. With a screen reader: the result is read once, and again after a second run.

## Decisions for the owner

1. **Empty merge gap.** An emptied "merge gap" is saved as 0, as before. Recommendation: refuse it like a wrong value. It was left because it changes what is saved.
2. **Hint at a switched-off Save.** The forms show "what is missing" from the start, as other drawers do. Recommendation: keep it.

## Lines for files of others

None. `apps/docs/src/content/docs/features/ticketing.mdx` does not say where these forms open, so it stays right.

## Release note

Ticket settings work better with the keyboard and with a screen reader. Lists stay on screen after a change and the focus stays where you were. Canned responses and intake forms now open in a side panel. Fields and buttons say what they are for, and Time Tracking says why it could not be saved.

## Pull request text

fix(web): keep the focus and say the outcome in the ticket settings

Refs #14905

With the keyboard, a change in the ticket settings threw you back to the top of the page: the list was replaced by "Loading" and the button you had pressed was gone. Some fields had no name, and some refusals and results were not read out.

- **Lists stay.** Statuses, categories, priorities and work types show "Loading" only for the first read. After a change the focus stays on the same button, or goes to the row it belongs to. An older answer never replaces a newer one, and an order that is refused is taken back.
- **Forms in a drawer.** Canned responses and intake forms open in the shared `Drawer`. Closing with typed text asks first, and the focus goes back to where it came from.
- **Names.** The fields of Priorities have names, and the buttons of a row say what they do and to what ("Edit: Waiting").
- **Refusals.** Time Tracking, the default time of a category and intake forms mark the wrong field, give the reason and go there.
- **Results.** The result of "Test a ticket" is announced.

Buttons that are sending use `aria-disabled` with a guard in the handler, because `disabled` drops the focus. New texts are in all 8 languages.

Settings rule 9: no setting is added or moved.

Tests: `ticketSettingsKeyboard.test.tsx` uses real key presses and checks where the focus is.
