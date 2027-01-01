# Handoff: imports can be started with the keyboard, and tell the truth

Branch `fix/import-by-keyboard`, on top of `fix/shared-parts-joined-15` (`edf514efbf`). No pull request was opened, as asked. `origin/main` was not merged.

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Organizations, Bulk import (`BulkOrgImport.tsx`) | 23, no file with the keyboard | fixed | shared `FileField` |
| 2 | Organization, Contacts, Import CSV (`BulkContactImport.tsx`) | 23, no file with the keyboard | fixed | shared `FileField` |
| 3 | Import from another RMM, step 1 (`CustomFieldDefinitionImportStep.tsx`) | 23, no file with the keyboard | fixed | dropping a file works now too; the text promised it and nothing took the drop |
| 4 | Import from another RMM, step 2 (`CustomFieldValueImportStep.tsx`) | 23, no file with the keyboard | fixed | as step 1 |
| 5 | Fleet posture, product rows (`FleetPostureReport.tsx`) | 23, a row opens only on a click | fixed | a button with `aria-expanded` in the first cell; a click on the row still works |
| 6 | Organizations, Bulk import | 20 (import only), green "0 imported, 3 skipped" | fixed | `importOutcome.ts`, one rule for both |
| 7 | Organization, Contacts, Import CSV | 20 (import only), same rule | fixed | some added and some left alone was green; it is a warning now |
| 8 | Wisp thread attachments (`ai/WispThreadAttachments.tsx:103-131`) | 23, other inputs behind a `div` with a click | was fixed already | `role="button"`, `tabIndex`, Enter and Space at :108-113; focus outline from `styles/globals.css` |

None of the points in the five named files was fixed on `main` either (checked there: the same `hidden` input, the same `<tr onClick>`, the same green message).

**Point 23: closed.** **Point 20, import only: closed** for the two imports it names. The import of companies from a PSA has the same fault and is not one of them, see "Left".

## Every file input in `apps/web/src`

Hidden behind a `div` with a click: the four imports (fixed) and `ai/WispThreadAttachments.tsx:118` (works already). There is no other one outside the folders that were left out.

Not that case, unchanged:
- Opened by a real button, so the keyboard works: `agreements/AgreementTemplateEditor.tsx:512`, `scripts/ScriptBundleImport.tsx:416` and `:430`, `billing/quotes/AcceptanceEvidenceControl.tsx:130`, `billing/quotes/QuoteLineRows.tsx:1630` (from the menu of the line), `remote/FileManager.tsx:1046`.
- A visible input: `deliverables/OccurrenceDrawer.tsx:455`, `agreements/RecordSignedAgreementDialog.tsx:490`, `billing/quotes/AcceptOnBehalfDialog.tsx:377`, `billing/quotes/QuoteEditor.tsx:2439` and `:2783`, `organizations/record/OrgDocumentsTab.tsx:464`, `security/detectionRules/RuleTestPanel.tsx:153`.

Left out as the brief says, `components/{settings,software,tickets,topology}`. Seen there in passing:
- **Not reachable with the keyboard: `settings/BrandingEditor.tsx:175` and `settings/OrgBrandingEditor.tsx:383`.** A `display: none` input in a label. `sr-only` on the input and `focus-within:ring-2 focus-within:ring-ring` on the label, as in `PartnerBrandingTab.tsx:213`, is enough.
- Fine: `PartnerBrandingTab.tsx` (two), `ProfilePage.tsx:1913`, `CatalogItemEditorDrawer.tsx:1026`, `AddPackageModal.tsx:1016`, `SoftwareVersionManager.tsx:1354`, `TicketComposer.tsx:400`. `topology` has none.

## Left

- `components/psa/PsaCompanyImport.tsx:158-170` creates organizations with the same kind of answer and still says green "0 imported, 3 skipped". It is not under "Yours". Use `importOutcome(s)` and the keys `settings:bulkOrgImport.summary.nothingImported` / `nothingImportedEmpty`, then remove `allFailed` from that block: only this file reads it.
- Visible inputs without a label: `OrgDocumentsTab.tsx:464` and `QuoteEditor.tsx:2439`, `:2783`. Their caption is a plain `span` or missing. Another finding, not changed.
- The import of organizations does not check the limit of 1,000 rows before it sends; the contacts do (`MAX_IMPORT_ROWS`). Not changed.

## Deviations

1. Two new files that "Yours" does not name: `organizations/importOutcome.ts` (the one rule) and `shared/form/fileFieldTestKit.ts` (test help). `components/shared/form/` did not exist.
2. When every row fails, both imports now give a **warning** ("Nothing was imported: 2 failed."), not an error. That is the rule of the brief taken literally; two tests that expected an error were changed. The red list of failed rows stays.
3. Updated (merged) rows count as written: "0 imported, 1 updated." is a success.
4. A contact file that cannot be read is now reported beside the field, not in a toast, and the file chosen before stays. The key `bulkContactImport.errors.fileRead` is gone, `common:fileField.*` is new.
5. Found in review and fixed: in both organization imports an older preview could land under a newer file or column. It is dropped now. The file field is also off while a preview or an import runs.
6. Only files that end in `.csv` are taken. A `.txt` with commas could be dropped before.

## Decisions for the owner

1. **Every row refused: warning or error?** Recommendation: keep the warning, one rule is easier to trust, and the red list names each row.
2. **Limit of 10 MB per file.** The brief gives no number. Recommendation: keep it. It is `FILE_FIELD_MAX_BYTES` in `FileField.tsx`, and each page can pass its own `maxBytes`.
3. **PSA company import.** Recommendation: give it the same rule in the next package that owns `components/psa`.

## What to look at in a browser

1. Organizations, Bulk import. Press Tab to the file area: a ring is around it. Space opens the picker. Data: any CSV with a column `organization`.
2. Same place: drop an `.xlsx`. A red line beside the area names the file; a CSV chosen before stays.
3. Same place: import a CSV whose organizations are all linked already, with "skip". A yellow "Nothing was imported: N skipped.", and the same line in the panel. Then a file with one new and one linked organization: yellow with both numbers. Then only new ones: green.
4. An organization, Contacts, Import CSV: steps 1 to 3 again, with columns `name` and `email`.
5. Devices, Import from another RMM: the file area of both steps with Tab and Space, and by dropping a file.
6. Fleet posture with at least one detected product: Tab to the product name, Enter opens the devices, Enter closes them. A click anywhere in the row still does the same.
7. With a screen reader: after a choice it says "Chosen file: …", and the error is read at once.
8. Steps 1 and 6 at 390 px.

## What the next waves must know

- `components/shared/form/FileField.tsx` is the file field for text files read in the browser. It gives the text, checks ending and size, and drops a slow read of an older file. A page that uploads the file itself needs an `onFile` beside `onText`.
- Tests that choose a file with the keyboard: `fileFieldTestKit.ts`. jsdom knows no `hidden` class; `loadHiddenClass()` adds it, without it such a test is green on the old code.

## Review

Review run: in-session reviewer subagent, one round, two findings, both fixed.
1. High: the key `bulkOrgImport.summary.allFailed` had been removed while `PsaCompanyImport.tsx` still reads it. Restored in all 8 languages.
2. Low: an older preview could land under a newer file. Fixed in both imports, with four tests seen red without the check.

## Checks

After the last code change:

| check | result |
|---|---|
| Web tests: `components/organizations`, `components/devices`, `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, every test that reads the source from disk, and `PsaCompanyImport` | 840 of 840 files passed, 15,076 tests passed, 1 todo. The web app has 3,482 test files; the rest is left to CI. |
| `pnpm pre-pr`, complete | 68 passed, 0 failed, 0 skipped. It holds lint of the changed files, the script contracts, `astro check` for web, and the typechecks of API, shared and docs. |
| API tests | not run, nothing under `apps/api` changed |
| Push of `fix/import-by-keyboard` | done |

**Seen red first:** 17 tests before the change. Keyboard: the input never gets the focus. Posture: no button in the row. Messages: a success or an error in place of the warning. Wrong type: no message. One of the 17 was a missing space in the description of the new field. Four more for the overtaken preview.

**In Chromium** (the real components with the real styles, answers from a stub, no stack): Tab reaches each of the four fields and the ring is there; Space opened the picker every time. Enter opened it in most tries and missed some; a bare `<input type="file">` without any of our code missed as often in the same headless browser (30 of 130, ours 24 of 148), so that is the browser under automation. A dropped `.xlsx` with a very long name is refused and breaks into lines. No sideways scrolling in the four imports at 390, 1024 and 1280. The Posture row opens and closes with Enter, Space, a click on the row and a click on the name.

**Refused calls:** none.

**Not verified:** a running stack with a real API; a real screen reader; Firefox and Safari; Posture at 390 px (only the element around the product name changed); the Playwright specs (none needed a change: `e2e-tests/pages/RmmCustomFieldImportPage.ts` uses test ids that stayed, and `setInputFiles` works on the new input; not run); the whole web and API suites, left to CI.

Docs: `apps/docs` describes these imports by their menu names only, nothing to change.

## Release note

CSV imports of organizations, contacts and custom fields can now be started with the keyboard, show the chosen file, and say beside the field when a file cannot be used. An import that skipped or refused rows no longer looks like a full success, and product rows in the Fleet posture report open with the keyboard.

## Pull request text

fix(web): imports can be started with the keyboard, and tell the truth

````markdown
## Summary

- One shared file field (`components/shared/form/FileField.tsx`) for the four CSV imports: organizations, contacts, custom field definitions, custom field values. Tab reaches it, Space or Enter opens the picker, the focus ring is visible, and dropping a file works. The chosen file is shown and read out. A wrong type, a file over 10 MB or an unreadable file is said beside the field, and the file in use stays.
- Each product row of the Fleet posture report has a button with `aria-expanded`. A click on the row still works.
- One rule for what an import of organizations or contacts reports: nothing imported is a warning; some imported and some skipped or failed is a warning with both numbers; all imported is a success.
- A preview that a newer file or column has overtaken is dropped in both imports.

## Linked Issues

Refs #14905

Shipped: the keyboard findings for the imports and Posture, and the import part of the finding on wrong success messages. The rest of the issue is not in this PR.

## Merge Danger

**Door:** two-way

**Blast radius:** the four CSV import panels and the Fleet posture report

## Type of Change

- [x] Bug fix

## UI coherence

Page types are unchanged (rules 9 and 13). Shared parts used: `FileField` (new), `runAction`, `showToast`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. Four hand-written file areas are gone.

## Testing

- [x] Added new tests, each seen red first
- [x] Web tests of the changed folders, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales` and every test that reads the source from disk: 840 of 840 files, 15,076 tests passed, 1 todo
- [x] `pnpm pre-pr`: 68 passed, 0 failed, 0 skipped (with `astro check`)
- [x] Manual: the real components in Chromium with stubbed answers, keyboard only, at 390, 1024 and 1280 px for the imports

## Not verified

- A running stack with a real API, a real screen reader, Firefox and Safari.
- Playwright specs were not run. None needed a change; the test ids stayed.
- The whole web and API suites are left to CI.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXETfZ89HKCfmT7LtdJ
````
