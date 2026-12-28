# Handoff: "Last patch installed" column (15498)

**PR:** #15511, https://github.com/LanternOps/breeze/pull/15511, branch `feat/15498-last-patch-installed-column`. Open, not merged; the issue was not closed by hand.

## Answers the brief asks for

- **Sort:** devices without an install come last in both directions (`NULLS LAST`).
- **Default or picker:** column picker only. The default columns are already wider than the list at 1280 px (1299 px in a 974 px area; 1390 px with the new column). The page itself does not scroll sideways in either case, because the table scrolls in its own frame. A new default column would also have appeared in saved column choices.
- **Export:** worked already, no API code change. A test now covers this field.
- **Docs:** patching page updated, docs index regenerated. The generator also added one section of another page ("Automatic scans") that was missing from the committed index.

## Release note

- Patches: the Compliance list has an optional **Last patch installed** column (turn it on under Columns). It can be sorted and is included in the CSV export.

## Review summary

Review run: in-session reviewer subagent. 7 findings, no blocker. Fixed: hover text and docs for "Never" when installs have no date; a dash for a device known only for a stale container image; header translations; docs on day-only dates and column position. Kept: ring narrowing and column position (see decisions).

## Checks

| Check | Result |
|---|---|
| Web: patch list, tab, export, i18n, locales, `no-*` guards | 79 files, 1584 passed |
| Web: the two patch list suites after the last merge of `main` | 81 passed |
| API: `vitest run contract` | 290 files, 9589 passed, 3 skipped; run before the last text fixes and the merges of `main` |
| API: `export.projection`, `aiToolsDocs`, `mcpGuidancePromptTools` | 3 files, 63 passed |
| `pnpm pre-pr` (before the last merge of `main`) | 60 passed, 1 failed: the API typecheck was killed for lack of memory |

**Seen red:** 6 new web tests before the column existed; the dash for a stale image and the "Never" hover text before their fixes; the saved-choice and not-by-default tests with the column temporarily made a default. The API export test was never red, because the export already supported the field.

**Refused calls:** none.

## Not verified

- API typecheck (left to CI; the API diff is one test file and the docs index).
- Whole API unit suite, whole web suite, integration suites (left to CI). CI results were not waited for.
- The page against a real API and database; the browser check used a stubbed API, before the hover text on "Never" was added.
- Translations by a native speaker.

## Decisions for the owner

1. **Position when turned on.** The column is right after "Last Activity" in the registry, but the shared list draws a column that is off by default after the visible ones. Placing it beside "Last Activity" needs a change to the shared list for every list. Left as it is and documented.
2. **"Never" covers dated installs only.** Homebrew packages have no date and installed Linux packages are not stored, so such devices can read "Never". Telling "installed, date unknown" apart needs a change to the patch projection, which was out of scope.
3. **No version in the docs paragraph,** because the release that will carry it was not given.
