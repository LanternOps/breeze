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

## Round 2

| # | point | result | where | test (red first) |
|---|---|---|---|---|
| 1 | With one organization selected the list shows sets of others | fixed | `DetectionRulesPage.tsx` (`listed`): filtered before the list, its filter choices and its counts see it. Nothing is shown until the selection is known. An address of a set of another organization still opens it and names the organization. | `DetectionRulesPage.test.tsx`, "with one organization selected" (4 tests, all with sets of two organizations; the one on the address was green before: it holds what must stay) |
| 2 | Controls for a person limited to some sites | needs the API | Not changed, not guessed. See "Needs the API". | none |
| 3 | A late answer closes a newer form | fixed | `CreateRuleSetForm.tsx` (`onLateCreated`), `DetectionRulesPage.tsx`. The list is read again, because the set was made. Fields and owner are locked while they are sent. The import of indicators had the same fault and is fixed too (`IocImportPanel.tsx`). | `DetectionRulesPage.test.tsx`: "a new set that was given up while it was sent does not close the next one", "an import that was left does not lead back to its set" |
| 4 | Auto-quarantine is not visible without the right to change it | fixed | `RuleSetEditor.tsx`: "Auto-quarantine is on." or "is off." as text wherever the switch is not shown, built-in sets included | `RuleSetEditor.test.tsx`: "someone who may not change the set still sees whether auto-quarantine is on" (on and off) |
| 5 | The DNS line is missing without any integration; "active" | fixed | `DnsSecurityIntegrationsTab.tsx`, `DnsCoverage.tsx`, 8 languages, `dns-security.mdx`. Not shown when the integrations could not be read. | `dnsSecurityJourneys.test.tsx`: "says so as well when no organization has an integration", and the two that count |
| 6 | DNS cover during a change of organization | fixed | `DnsSecurityIntegrationsTab.tsx`: the rows carry the selection they were read for. Under another one neither the line nor the table draws them, and the tab reads again. A change also no longer can announce an integration as deleted only because it is out of view. | `dnsSecurityJourneys.test.tsx`: "after a change of organization, waits for the rows of the new selection", "a late answer of the selection before is not taken for the new one"; the two on the announcement were seen red with the guard taken out |

## Release note

Detection rule sets can now be searched, filtered, sorted and opened as links, and their description can be edited. The list follows the selected organization. With all organizations selected, DNS security shows which organizations have no active DNS integration.

## Needs the API

- **Finding 3.** `GET /security/sweeps` takes `state`, `orgId`, `page` and `limit`; `GET /security/threats` has no parameter for a rule set. Both need a rule-set filter. The web can then link from the set to both lists.
- **Finding 6.** DNS policies have `GET`, `POST` and `PATCH /policies/:id/domains` only. Needed: a `PATCH` for the name and `isActive`, and a `DELETE`. A route alone is not enough for "switch off": `jobs/dnsSyncJob.ts` reads `isActive` of the integration, not of the policy. Switching off and deleting must also take the domains away at the provider, or say that they stay there.

- **Round 2, point 2.** The web cannot tell that a person is limited to some sites. `GET /users/me` sends permissions and `canManagePartnerWide`, nothing about sites, and the rule sets come without a word on whether the person may change them. No page works it out for the person who is signed in; the configuration policy page shows it only because its API sends `access: { canEdit, reason: 'site_restricted' }`. Needed: a flag beside `canManagePartnerWide` in `GET /users/me` (one place, also of use to other pages; recommended), or the same `access` on each rule set. The web then adds one reason to `readOnlyReason` in `RuleSetEditor.tsx` and hides "New rule set". Until then the server refuses the change and the person sees its message; what they typed stays.

## Decisions for the owner

1. **Cover of DNS security per site.** Breeze stores an integration for a whole organization and has no site on it, so the page cannot say which sites are filtered. The page now states this. Recommendation: keep it at the organization until a provider reports its networks or sites, then map these to Breeze sites. Do not add a site field that people fill in by hand: it would go stale and look like measured cover.
2. Decided in round 2: with one organization selected, the list of rule sets shows its own sets, those for all organizations and the built-in ones.

## Look at in a browser

Nothing was looked at in a browser in this session (you looked at the list, the links and the description after round 1). At 390, 1024 and 1280 px:

- `/security/detection-rules`, all organizations, with sets in several states (built-in, for all organizations, for one organization, disabled, with errors): search, both filters, sort, the cards at 390. Open a set from a filtered list, then use the way back.
- `/security/detection-rules#<set id>` of a custom set: pencil, change the description, then choose another tab without saving. Check a long name and description at 390.
- The same as a person with `devices:write` but not `devices:execute`: a set with auto-quarantine on shows its rules without the controls and says why; on another set the auto-quarantine switch is off and says why.
- `/security/detection-rules` as a person with access to selected organizations only: "New rule set" offers one organization, not all.
- `/dns-security`, Integrations tab, all organizations: the line and the list below it with some integrations, with none, and with one switched off.
- Both pages while the organization is changed in the header: no rows of the former one, no wrong number on the way.
- `/security/detection-rules#<set id>` without `devices:write`, with `devices:execute`: the text on auto-quarantine above "Sweep now".

## Checks

After round 2:

| Check | Result |
|---|---|
| `vitest run src/components/security` | 64 files, 1214 passed |
| `vitest run src/components/dnsSecurity src/components/devices/pageFilterFieldLabels.test.tsx` | 11 files, 311 passed |
| `vitest run src/lib/__tests__ src/lib/i18n src/locales src/components/devices/pageFilterFieldLabels.test.tsx` | 108 files, 1999 passed, 1 todo |
| `eslint` on the changed folders | clean |
| `pnpm pre-pr` (`HEAVY_POOL=4 PRE_PR_JOBS=2`), after the last code change; holds `astro check` for web and docs | 61 passed, 0 failed, 0 skipped |
| `vitest run src/components/shared` (round 1; nothing there changed since) | 103 files, 1530 passed |

The API typecheck and the API contract tests were not run: no API file changes.

**Seen red first:** round 1: 25 tests of detection rules, 2 of the DNS line, 9 of the fixes from the review. Round 2: 12, and 2 more with the guard taken out.

**One test of round 1 was unsteady.** "a new rule set that was given up for a link does not open again" failed once when two suites ran side by side. The test pressed "Back" before the form that was given up had signed off, so the page asked once more. The test now waits; 12 runs, four at a time, passed. The page was not changed for it.

## Review

Review run: in-session reviewer subagent, once, on the whole diff. No important finding, 7 minor ones, all fixed, each with a test:

1. Rule changes and auto-quarantine follow `devices:execute`.
2. The form for a new set offers "All organizations" only to those who may use it.
3. The way back leads to the newest state of the list, however the set was opened.
4. Name and description take no text while they are saved.
5. A confirmed question about unsaved text closes the form it was about.
6. A new set that was given up does not open again.
7. An older read of a set does not replace a newer one.

The fixes from that review went into the independent review that led to round 2. The changes of round 2 were not reviewed by a second reader.

The docs said that deleting a rule from a set with auto-quarantine does not need `devices:execute`. The route asks for it, so the sentence was corrected.

## Refused calls

None, in both rounds. `@strix-security review` was asked for again after the last push of round 2.

## Not verified

- Browser, layout widths, screen reader: not checked.
- Playwright: not run. No spec uses a changed control.
- Whole web suite, API unit suite, integration suites: left to CI. CI was not waited for.
- The translations were written here and not read by a native speaker.
