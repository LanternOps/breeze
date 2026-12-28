# Handoff: detection rules and DNS security

**PR:** #15638, https://github.com/LanternOps/breeze/pull/15638 (branch `fix/detection-rules-and-dns-pages`, `Refs #14971, #14905`, not merged)

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | detection-rules | F3 (BS): the description of a rule set cannot be changed | fixed | The pencil opens name and description. Only changed fields are sent. |
| 2 | detection-rules | F4 (BM): no search, filter or sort in the list | fixed | On `ObjectList`. Search in name and description, filters for status and owner, sort. All in the address. |
| 3 | detection-rules | F5 (BM): no link from a rule set to its sweeps and threats | needs the API | Neither list can be asked for one rule set. See "Needs the API". |
| 4 | detection-rules | F6 (CS): the name is not a link | fixed | `HashLink` to `#<set id>`; opens in a new tab as well. |
| 5 | dns-security | F3 (AL): which organization and site an integration covers | fixed | Two halves. The organization of each integration and policy was fixed already (`RowOrganization` in `DnsSecurityIntegrationsTab.tsx` and `DnsSecurityPoliciesTab.tsx`, on `main` before this work). New: the line that says how many organizations have an integration and names the ones without. Cover per site is a question for the owner, below. |
| 6 | dns-security | F8 (BM): a policy cannot be renamed, switched off or deleted | needs the API | No such routes. See "Needs the API". |

Left, other work: every file directly in `components/security/` (not changed).

## Release note

Detection rule sets can now be searched, filtered, sorted and opened as links, and their description can be edited. With all organizations selected, DNS security shows which organizations have no DNS integration.

## Needs the API

- **Finding 3.** `GET /security/sweeps` takes `state`, `orgId`, `page` and `limit`; `GET /security/threats` has no parameter for a rule set. Both need a rule-set filter. The web can then link from the set to both lists.
- **Finding 6.** DNS policies have `GET`, `POST` and `PATCH /policies/:id/domains` only. Needed: a `PATCH` for the name and `isActive`, and a `DELETE`. A route alone is not enough for "switch off": `jobs/dnsSyncJob.ts` reads `isActive` of the integration, not of the policy. Switching off and deleting must also take the domains away at the provider, or say that they stay there.

## Decisions for the owner

1. **Cover of DNS security per site.** Breeze stores an integration for a whole organization and has no site on it, so the page cannot say which sites are filtered. The page now states this. Recommendation: keep it at the organization until a provider reports its networks or sites, then map these to Breeze sites. Do not add a site field that people fill in by hand: it would go stale and look like measured cover.
2. **Detection rules and the organization in the switcher.** The list shows every rule set the person can read, whatever organization is selected, because sets for all organizations apply everywhere. The new owner filter narrows it. Recommendation: keep it.

## Look at in a browser

Nothing was looked at in a browser in this session. At 390, 1024 and 1280 px:

- `/security/detection-rules`, all organizations, with sets in several states (built-in, for all organizations, for one organization, disabled, with errors): search, both filters, sort, the cards at 390. Open a set from a filtered list, then use the way back.
- `/security/detection-rules#<set id>` of a custom set: pencil, change the description, then choose another tab without saving. Check a long name and description at 390.
- The same as a person with `devices:write` but not `devices:execute`: a set with auto-quarantine on shows its rules without the controls and says why; on another set the auto-quarantine switch is off and says why.
- `/security/detection-rules` as a person with access to selected organizations only: "New rule set" offers one organization, not all.
- `/dns-security`, Integrations tab, all organizations, at least one with and one without an integration: the line and the list below it.

## Checks

| Check | Result |
|---|---|
| `vitest run src/components/security src/components/dnsSecurity` | 74 files, 1372 passed |
| `vitest run src/components/shared` (before the fixes from the review; nothing in that folder changed) | 103 files, 1530 passed |
| `vitest run src/lib/__tests__ src/lib/i18n src/locales src/components/devices/pageFilterFieldLabels.test.tsx`, after merging `main` | 108 files, 1999 passed, 1 todo |
| `eslint` on `src/components/security`, `src/components/dnsSecurity`, `src/locales` | clean |
| `pnpm pre-pr`, `HEAVY_POOL=4 PRE_PR_JOBS=2`, after the last code change | 61 passed, 0 failed, 0 skipped (before the last merge of `main`, which changed nothing in these folders) |

After the last merge of `main`, before the last push: `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and `pageFilterFieldLabels.test.tsx` 108 files, 1999 passed, 1 todo; `src/components/security/detectionRules` and `src/components/dnsSecurity` 15 files, 288 passed.

`astro check` ran as part of `pnpm pre-pr`, for web and docs. The API typecheck and the API contract tests were not run: no API file changes.

**Seen red first:** 25 tests of detection rules (description, list, link, permissions), 2 of the DNS line, 9 of the fixes from the review. The tests for the organization on each DNS row were green before the change, which is how finding 5's first half was confirmed.

## Review

Review run: in-session reviewer subagent, once, on the whole diff. No important finding, 7 minor ones, all fixed, each with a test:

1. Rule changes and auto-quarantine follow `devices:execute`.
2. The form for a new set offers "All organizations" only to those who may use it.
3. The way back leads to the newest state of the list, however the set was opened.
4. Name and description take no text while they are saved.
5. A confirmed question about unsaved text closes the form it was about.
6. A new set that was given up does not open again.
7. An older read of a set does not replace a newer one.

The fixes themselves had no second review.

The docs said that deleting a rule from a set with auto-quarantine does not need `devices:execute`. The route asks for it, so the sentence was corrected.

## Refused calls

None. The PR and both comments (review summary, then `@strix-security review` after the last push) went through on the first try.

## Not verified

- Browser, layout widths, screen reader: not checked.
- Playwright: not run. No spec uses a changed control.
- Whole web suite, API unit suite, integration suites: left to CI. CI was not waited for.
- The translations were written here and not read by a native speaker.
