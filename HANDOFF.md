# Handoff: report builder spec

- **PR:** #14994 (draft, docs only), https://github.com/LanternOps/breeze/pull/14994
- **Branch:** `spec/report-builder-real-filters`, base main. Code read at `bffbca0c32`.
- **File:** `docs/superpowers/specs/web-ui/2026-12-22-report-builder-real-filters-spec.md`

## Open decisions and recommendations

- **D1** Stored rules that were never applied: **A**, apply only after a person adds them to the new filter and saves; mark such reports in the list.
- **D2** Filter format: **A**, the shared condition format, with a field list per report type.
- **D3** Where the filter runs: **A**, in the API over the made rows, one evaluator for report and preview.
- **D4** Other choices: **A**, build columns; remove grouping, aggregation, charts, data source and "save as template".
- **D5** Several formats: **A**, one format per report.
- **D6** "Patches" and "Activity": **A**, true names now (Software, Performance); a real patch report gets its own spec.
- **D7** The name "Compliance": **A**, keep it for now and say on the tile what it checks.
- **D8** Software report reads the table that is filled: **A**, at once, with its own release note.
- **D9** Other API keys that nothing reads: **A**, keep accepting them and correct the docs.

## Worth knowing first

- The software report reads `device_software`, which only test and seed files write. Wave 1 repairs this and does not depend on the rest.
- Wave 4 must ship in a later release than wave 3. An older API or worker would ignore the new filter and send every row.

## Not verified

- Nothing was run: no browser, test, script or EXPLAIN. All facts are from reading code.
- That the software report is empty on a real installation is inferred from the missing writer.
- What an organization merge does with the new config key was not traced. The config moves with the report (inferred).
- The assistant's `generate_report` action `generate` stores a run as `pending`. A search found nothing that processes it later. Not in the spec; worth a separate look.
- Sizes and model tiers of the waves are estimates.

## What the attacking subagent said

It found no weakening of a tenant or site rule, and agreed with one evaluator over the made rows. It listed 19 points.

Fixed in the document:

- The old preview also sent unsaved filters to the server; the text said only the browser filtered.
- Old rules cannot be converted exactly. Its simpler design was taken: show them as text, no conversion.
- Added: the ad hoc page, copies made from a saved report, empty results, the Executive Summary edit page, and the second reader of the unused software table.
- `selection_invalid` needs its own error class, mapped in four callers.
- The filter's words are stored with the run and printed in PDFs made in the browser.
- The assistant's create and update need the config check; an update must not drop the filter silently.
- Combine ignores the dead old keys and keeps column order. The series check is described as it is.
- No write accepts the new key before wave 4.
- Alert Summary reports saved again since creation cannot be marked; the limit is stated.
- `FilterBuilder` needs two small changes. Several line numbers were corrected.

Left as it is:

- The first filtered run stores an unfiltered run as its comparison baseline (suspected, low). The emails and the plain PDF of these five types do not appear to use it.

The corrected text did not get a second review.
