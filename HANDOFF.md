# Handoff: wave F4c (#14892), the backup jobs list on the shared filter bar

- PR: #15319, https://github.com/LanternOps/breeze/pull/15319, base `main`, head `feature/14884-shared-ui-parts/wave-14892` at `a6316d3a58`.
- Premise: held. The list drew its own search and selects; the tickets page mounts `FilterBar` (through `TicketFilterBar`).

## Release note

- The backup jobs list has the same filter bar as the other lists: filter by one or several statuses and by configuration, combine them, and share the filtered list as a link. Links from before keep working.

## Before and after

| | Before | After |
|---|---|---|
| Fields | status (one), configuration (one) in selects; search | status (one or several), configuration (one per condition), search, Advanced with AND / OR |
| Quick filters | none | Failed, Partial, Running; no counts |
| Chips | none | one per condition, e.g. "Status is Failed", "Config is Nightly" |
| Address | `class=`, `config=`, `q=`, `job=` | `filters=`, `q=`, `job=`; the old keys are read and rewritten |
| Empty | one sentence | "no jobs" and "none match" (with Clear) are two states |

`config=<name>` selects every job whose configuration has exactly that name. The name is the value, so old links keep their rows.

## Link forms and their tests

All in `apps/web/src/components/backup/`. F = `backupJobFilter.test.ts`, L = `BackupJobList.filter.test.tsx`, D = `BackupDashboard.test.tsx`.

| Form | Test |
|---|---|
| `class=<status>`, all eight, bare or behind `overview&` | F, L, D |
| `config=<name>`, with a comma, `--` | F, L (plain name), D (plain name) |
| `class` + `config`, with `q`, `job`, `sort` | F, L |
| `job=<id>`, bare and behind `overview&` | F, L, D |
| `job=<id>` that is not in the list | L, `BackupJobList.test.tsx` |
| `job` over an open list: A then B, A then A; Back | F, L |
| `filters=…`, with `job` | L, D |
| `class=<unknown>`, `class=a,b`, damaged `filters` | F, L, D (`class=<unknown>`) |
| `class` / `config` without a value | F |
| from another tab; plain `/backup`; `#overview` | D |
| `#profiles` | D ("opens the profiles …"), `BackupDashboard.allOrganizations.test.tsx` |

Finding 2 of the page review (a link opens the Overview without the list) was mostly fixed on `main` already; each form now has a test.

## Review

In-session reviewer subagent, one round: one important and three minor findings, all fixed, each with a test that was red first. The list is in the PR comment.

## Checks

| Check | Result |
|---|---|
| web `src/components/backup` | 56 files, 1549 passed |
| web `src/components/shared` | 98 files, 1455 passed |
| web `src/lib/__tests__ src/locales src/lib/i18n` + `pageFilterFieldLabels` | 107 files, 1944 passed, 1 todo |
| api `vitest run contract` | 287 files, 9511 passed, 3 skipped |
| `pnpm pre-pr`, after the last code change | 58 passed, 0 failed, 0 skipped (includes eslint and typecheck of `apps/web`) |

Seen red: 20 of the list tests against the old list (no bar, no held state, filter lost on a job link, stale answer shown, question left open, late details failure, Retry on a 400); the organization switch test against the old dashboard; the tests for the four review findings.

Not seen red: `backupJobFilter.test.ts` was written after `backupJobFilter.ts`, and the link tests in D pass on the old dashboard file too, so those are regression tests.

Refused calls: none.

## Not verified

- Nothing was seen in a real browser: the bar's look on a narrow screen, the drawer over the bar, and Back with the real router.
- No Playwright spec was run; none uses the removed controls.
- Whole web suite, whole API unit suite and integration suites: left to CI. CI results were not awaited.
- `apps/api` was not type checked here; nothing in it changed.

## Decisions for the owner

1. **Organization in the configuration choice.** Not added: the job list is only shown for one organization, so there is no place where two organizations' configurations meet. If the list is ever shown for all organizations, the API must send the organization with each job first.
2. **`apps/api/src/data/docsIndex.json`** was not regenerated, although one line of `backup/monitoring.mdx` changed (it named a date range filter that does not exist). The brief says to leave `apps/api` alone. The next docs change will carry it, or run `pnpm exec tsx scripts/build-docs-index.ts`.
3. A Stop question now closes by itself when its job ends or leaves the filtered list while the question is open.

## For the next wave

- A link to one record over an open list needs the list's keys put back in the capture phase of `hashchange`, and a mark on the history entry so that Back is not taken for a new link. See `useLinkedJob` in `BackupJobList.tsx` and `keepListOnJobLink`.
- `useListSetChange` closes a question when the address changes, not when a poll moves a row out of the list. `useBackupJobActions` does that itself (`isShown`).
- A static list needs its own `supports` for fields and operators; `backupJobFilterSupports` is a small example.
- A new `*FilterFields(t)` factory must be listed in `pageFilterFieldLabels.test.tsx`.
