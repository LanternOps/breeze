# Handoff: A1, the shared contract for a report's own filter and columns

- **PR:** #15388, https://github.com/LanternOps/breeze/pull/15388 (open, not merged; the issue is not closed)
- **State:** done, with one check left to CI: the API typecheck. Nothing calls the new code yet.
- **Refused calls:** none.
- **Left running:** nothing. No local stack was started.

## The contract (written before the code)

Everything below comes from `@breeze/shared` (root barrel), except the case table.

**`types.ts`**
- `REPORT_SELECTION_TYPES`, `ReportSelectionType` — the five report types that take a `selection`.
- `isReportSelectionType(type: string): type is ReportSelectionType` — the one test for "does this type take the key".
- `ReportSelection` — `{ version: 1; filter?: FilterConditionGroup; columns?: string[] }`, the stored `config.selection`.
- `ReportRowField` — one column: `key`, `label`, `type`, `operators`, `enumValues?`, `filterable`.

**`fields.ts`**
- `REPORT_ROW_FIELDS: Readonly<Record<ReportSelectionType, readonly ReportRowField[]>>` — each type's columns, in the order of the generator's row.
- `ReportRowFieldKey<T extends ReportSelectionType>` — the keys of one type as literal types, for A4's type-level check against the row type.

**`parse.ts`**
- `MAX_REPORT_FILTER_CONDITIONS` (50), `MAX_REPORT_FILTER_LIST_VALUES` (100), `MAX_REPORT_FILTER_TEXT` (500), `MAX_REPORT_FILTER_AMOUNT` (3650).
- `ReportSelectionIssue` — `{ path: (string | number)[]; message: string }`; the path starts inside `selection`.
- `parseReportSelection(type: string, raw: unknown)` — `{ ok: true; selection } | { ok: false; issues }`; the selection it returns is what to store and run.

**`words.ts`**
- `reportFilterText(type: ReportSelectionType, filter: FilterConditionGroup): string` — the filter as one English line.
- `MAX_REPORT_FILTER_WORDS` (2,000) — the longest text; a longer one is cut and ends with "… (shortened)". Added after the review.
- `reportFilterNotes(filterText: string | undefined): string[]` — `[]` or `["Filter: …"]`, for CSV, Excel, PDF and email.

**`unapplied.ts`**
- `UnappliedRule` — `{ join: 'and' | 'or' | null; field: string; operator: string; value: string }`, as stored by the old builder.
- `unappliedReportRules(type: string, config: unknown): UnappliedRule[]` — the old rules nobody has decided about; never throws.

**`@breeze/shared/testing/reportFilterCases`** (tests only, not in the barrel)
- `REPORT_FILTER_CASES: readonly ReportFilterCase[]` — `{ name, type, filter, expect: string[], sql: boolean }`; `sql: false` marks the cases on `issues`.
- `REPORT_FILTER_CASE_NOW` and `reportFilterCaseRows(type, now)` — the rows as `{ key, row }`, placed around any `now`.
- `REPORT_FILTER_WINDOW_CASES` — `{ name, now, amount, unit, start }`: the exact first instant of a "within the last" window, month ends and leap days included.

### Checked against the later waves

| Wave | Calls |
|---|---|
| A2 | `REPORT_ROW_FIELDS`, `ReportRowField`, `ReportSelection`, `ReportSelectionType`; the three case tables |
| A4 | `isReportSelectionType`, `parseReportSelection`, `reportFilterText`, `REPORT_ROW_FIELDS`, `ReportRowFieldKey` |
| A5 | `reportFilterNotes` |
| A6 | `isReportSelectionType`, `parseReportSelection`, `unappliedReportRules` |
| W2 | `unappliedReportRules`, `UnappliedRule` |
| W4 | `isReportSelectionType`, `REPORT_ROW_FIELDS`, `ReportSelection`, `ReportSelectionIssue`, the four limits |

## Release note

None: nothing calls the new code. Nothing was seen in a browser; there is no page to see.

## Checks

- `cd packages/shared && npx vitest run`: 429 files, 9,857 tests passed, 1 skipped. The new tests are 88 with the browser-safe barrel test.
- `cd apps/api && npx vitest run contract` (two shards): 290 files, 9,574 tests passed, 3 skipped.
- `pnpm pre-pr`: 57 passed, 1 failed. The failure is the API typecheck, which ran out of memory and was stopped before it gave a result; it is **left to CI**. The typechecks of `@breeze/shared` and `@breeze/web` (`astro check` included) passed.
- Every new test file was seen red against stubs first. The field snapshot is data, so it was seen red against a changed field list.
- The case table was compared once with the Devices list's own `applyOperator` in an embedded Postgres: all 66 SQL cases and all 12 window cases agree. The web's `conditionIsReady` takes all 83 conditions of the table.
- After the merge of `main`: the full `packages/shared` suite and its typecheck again, green. `pre-pr` and the contract tests ran before that merge, which touched nothing in `packages/shared`.

**Seen red:** 58 tests against stubs, for missing behaviour. Then `every case passes the validator` (a case over the 3,650 limit in the table itself), and the 9 tests written for the review findings. The field tests were seen red against a mutated field list (5 of 10).

## Review

Review run: in-session reviewer subagent (one round). It checked the module against A2, A4, A5, A6, A7, W2 and W4: no export is missing for any of them.

| Finding | Result |
|---|---|
| A column that is an object or a deep array made the validator throw | fixed |
| An entry that is both a condition and a group, or has an extra key such as `negate`, lost that part without an error | fixed: an unknown key inside the filter is refused |
| Two old severity places gave "critical, high" and "low" as two rules that contradict each other | fixed: one list, as the old preview read it |
| Text with NUL or half a character is accepted, but `jsonb` cannot store it | fixed: refused |
| A quote inside a value could break out of the quotes in the words | fixed: printed as `'` |
| The words could be millions of characters long | fixed: cut at 2,000 characters, and the text says so |
| Unclear messages for a wrong time window and for more than 500 conditions | fixed |
| `isNull` with a value of an unreadable shape is refused, not ignored | left: it fails closed, and the filter bar never sends one |
| "Installed is between" from the shared date editor is refused | for W4, below |

## For later waves

- **W4:** the shared range editor (`DateRangeInput` in `components/filters/ValueInput.tsx`) holds both ends as `Date`, also on a day-only field. `installDate` takes only `YYYY-MM-DD`, and the validator refuses a `Date`. `builderConfig.ts` must cut a `between` on a `date` field to the day, and turn the ends of a `datetime` range into ISO text if it calls the validator before the config becomes JSON.
- **W4:** an unknown key inside a condition is refused, so the page may not add its own (an `id`, for example). The filter bar adds none today.
- **A2:** `REPORT_FILTER_CASES` leaves the exact edge of a window to `REPORT_FILTER_WINDOW_CASES`, because SQL reads its own clock. The accent and Cyrillic cases need a UTF-8 database.
- **A2:** `issues contains` looks for the text inside each entry, as `tags contains` does on the Devices list.

## Where the plan and this branch differ

- `REPORT_ROW_FIELDS` is in `fields.ts` (the plan's file list), not in `types.ts` (its code block). The import path is the barrel either way.
- Four additions to the contract: `isReportSelectionType`, `ReportRowFieldKey`, `MAX_REPORT_FILTER_AMOUNT`, `MAX_REPORT_FILTER_WORDS`.
- Free text stands in quotes in the words: `Title contains "disk"`. Closed values do not: `Severity is critical or high`.
- A day given for a date-time field is stored as midnight UTC, so all instants have one form.

## Decisions for the owner

1. **Words are cut at 2,000 characters**, ending with "… (shortened)". An Excel cell holds 32,767. Another limit is one constant.
2. **A data source choice that `filters` already holds is not "unapplied".** §3.6 names every platform or severity other than "all". Read literally, a report that already has the rule would be marked "Filter not applied", which would be untrue.

## Not verified

- The API typecheck: out of memory here, left to CI.
- The whole API unit and web suites, and the integration suites, were left to CI.
- The case table on the real test stack: that is A2's lasting test.
