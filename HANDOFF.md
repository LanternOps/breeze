| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | all | one shared read of the limit to sites | fixed | `apps/web/src/lib/siteLimit.ts` |
| 2a | AI agents, impact | own read of the limit | fixed | `aiAgents/useSiteLimit.ts` is deleted; the link needs "surely not limited" as before |
| 2b | flow run | own read of the limit | fixed | the import and its one call changed, see "Deviations" |
| 2c | software titles | own read of the limit | fixed | only the inside of `useSiteLimited.ts`; callers and their tests unchanged |
| 2d | configuration policies | own read of the limit | left | another change replaces it, as asked |
| 3 | all | one notice | fixed | `components/shared/SiteLimitNotice.tsx`, nine whole sentences in 8 languages |
| 4a | peripherals: policies | new, edit, switch on and off | fixed | a policy opened by a link is shown read only |
| 4b | peripherals: activity | "Allow…" | fixed | |
| 4c | detection rules | rule sets, rules, import, publish | fixed | |
| 4d | detection rules | test a file, sweep now | left: the server allows it | |
| 4e | DNS security | integrations, stored data, policies, domain rules | fixed | |
| 4f | DNS security | sync now | left: the server allows it | |
| 4g | alert delivery | channels and their test, escalation policies, the rule for everything else | fixed | |
| 4h | alert delivery | ordinary routing rules | left: the server allows it | for the person's own sites; the form now asks for at least one site |
| 4i | custom fields | definitions, import | fixed | |
| 4j | AI for Office | policy, organization mapping, templates | fixed | |
| 4k | PAM | signer groups, default verdict | fixed | rules and requests unchanged |
| 5 | all of point 4 | one table test | fixed | `src/lib/__tests__/siteLimitPages.test.tsx` |
| 6 | alert delivery | "Everything else" read "Inbox only" for a limited person, who is not sent that rule | fixed | found by the reviewer; the row now says that it is not shown to them |
| 7 | AI for Office: sessions | Flag and Unflag are refused for the same reason | left | the file is not in the brief; see "For the next waves" |

None of the points was fixed on `origin/main` already.

## Where it stands

- Branch `fix/site-limit-known-first`, from `origin/fix/shared-parts-joined-9`. Pushed. **No pull request was opened**, as asked. `origin/main` was not merged.
- Hook, three ways become one, one notice, the page groups, the table test, 8 languages, one sentence in the documentation: done.
- `docsIndex.json` was not touched: it has to be rebuilt.
- Nothing under `apps/api` or `packages/` changed.
- Review run: in-session reviewer subagent. Eight findings: seven fixed (rows 6 and the points below), one left (row 7).
  - values typed in the AI for Office policy before the limit was known went on standing there, locked: they go back to the saved ones;
  - forms and questions already open when the limit becomes known close on every page, not on some;
  - typed domains that are no longer visible asked an "unsaved" question;
  - the notice on alert delivery was shown without the permission to change alerts;
  - the table test gave a limited person a rule that the server does not send;
  - Portuguese used two words for a site on one page.

The base got three more commits after this branch was cut; they were not merged in. A trial merge has no conflict.

## Deviations

1. `FlowRunPage.tsx`: the import and also the one call changed, because `useSiteLimit()` has no argument. One flow test, "is not asked about where there is nothing to offer", became "is asked about once, also when another run is opened": the read is now shared for the session.
2. `components/shared` has two new files: the notice and the test beside it.
3. Software titles: while the answer is unknown, the page still uses what it knew before ("keep removing" allowed or not), so that its callers' tests hold.
4. Alert delivery and the AI for Office policy look at no permission today. There the buttons go by the limit alone. The notice on alert delivery also asks for the permission; the one on the policy does not, because the locked form needs its reason.
5. The notice of AI for Office is one text for the organizations and the policy.
6. A form opened in the moment before the limit is known closes when it becomes known, and the text typed in it is gone. The server would have refused it.
7. Mocks in seven existing test files got what the new hook reads (`useAuthStore`, `useJwtClaims`). Their assertions are unchanged.

## Look at in a browser

Needed: an organization with two sites and the data below; person A with access to one site and a role that may write (devices, organizations, alerts, AI templates, PAM policy); person B with the same role and all sites; person C of the partner. Look at 390, 1024 and 1280 px.

1. Peripherals, one policy and one blocked event. A: notice once, no "New", no edit or switch in the row, no "Allow…". Open the policy by its link: read only. B and C: everything, no notice.
2. Detection rules, one rule set of the organization with one rule. A: notice in the list and in the rule set, no change, "Test a file" and the sweep work.
3. DNS security, one integration, one policy with one domain, one event. A: no notice on the overview, notice on the other tabs; only "Sync now" in the row.
4. Alert delivery, one channel, one escalation policy, one rule for A's site, a rule for everything else with a channel. A: channels and escalation policies without buttons; the rule of the site can be edited; "Everything else" says who sees where these alerts go. A new rule without a site cannot be saved and says why.
5. Custom fields, one field. A: notice, no create, edit, delete or import.
6. AI for Office, one mapped organization, one template. A: no unmap, no change to templates; the policy is locked, without Save, with the notice; "Back" and the test sample work.
7. PAM, one signer group and one rule. A: signer groups read only; the default verdict is locked with the notice beside it; rules as before.
8. Sign out as A and sign in as B in the same tab: no notice remains.
9. Block `/users/me` in the browser's tools and load a page as A: everything as today, no notice.
10. One page in German and one in Turkish at 390 px: the notice wraps.

## For the next waves

- `useSiteLimit()` is cached for the session. A test that needs another answer calls `runLogoutHooks()` first. A test that mocks `stores/auth` needs `useAuthStore` in the mock.
- `unknown` must never hide or lock anything; compare with `=== 'limited'`.
- `configurationPolicies/page/useSiteLimit.ts` can use the shared hook.
- `clientAi/SessionsTab.tsx`: Flag and Unflag are refused for this reason too. The line: `const canFlag = can("organizations", "write") && useSiteLimit() !== "limited";` with the hook called first.
- Limited persons see what read-only persons see today. For channels, escalation policies, custom fields and templates, details that only the edit form shows are therefore not visible to them.
- No shared part was missing anything.

## Release note

People whose access is limited to some sites now see on each page which settings they can only view because they hold for the whole organization, instead of finding out from an error after they saved. This covers peripheral policies, detection rules, DNS security, alert delivery, custom fields, AI for Office and PAM.

## Decisions for the owner

1. Should AI for Office sessions hide Flag and Unflag as well? Recommended: yes, one line, in the next wave.
2. Should a limited person be able to open a read-only view of a channel, an escalation policy, a custom field and a template? Recommended: yes, later, together with the same view for people without the permission.
3. Should the server send the rule for everything else to a limited person, read only? Recommended: leave it; the row now says that it is not shown.

## Checks

| what | result |
|---|---|
| `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/lib/siteLimit*`, `src/locales` | 244 of 244 files, 4077 tests passed, 1 todo |
| web tests that read the source from disk | 204 of 204 files, 4625 tests passed, 1 todo |
| `peripherals`, `security`, `dnsSecurity`, `alerts`, `clientAi`, `pam` | 220 of 220 files, 3663 tests passed |
| `settings` | 287 of 287 files, 5039 tests passed |
| `aiAgents`, `flows`, `software` | 176 of 176 files, 3393 tests passed |
| eslint on the changed files | passed |
| `pnpm pre-pr`, after the last code change, with `astro check` | 66 passed, 0 failed, 0 skipped |

Seen red first:

- hook: 13 tests, the file did not exist; software titles: the first new test with the old inside.
- table test: 17 of 64 failed with the pages as they were (no notice, all buttons offered); the other 47, for people without the limit and for the unknown answer, passed before and after. For this one run the line that waits for `/users/me` was taken out.
- after the review: 7 of 71 failed on the previous commit. One of them, the AI for Office policy, failed there for a wrong reason and was rewritten.
- that rewritten test and the new one in `RoutingRuleDrawer.test.tsx` were written after the code; both were seen failing for the right reason with the line they guard taken out.

Refused calls: none.

Not verified: nothing was looked at in a browser; no Playwright spec was run, and none was found that uses a changed control; the translations were not read by a native speaker; the rest of the web suite, the API, integration and agent suites are left to CI.

## Pull request text

feat(web): pages know before the click that access is limited to some sites

```
Refs #14905

People of an organization whose access is limited to some sites can view settings that hold for the whole organization, and the server refuses a change. The pages now know this before the click.

## What changes

- One hook, `lib/siteLimit.ts`: `useSiteLimit()` answers `unknown`, `none` or `limited`. One read for all components and for the session; it is forgotten on sign-out and when another person signs in. Only sessions of an organization ask. `unknown` hides and locks nothing.
- The reads in AI agents, flow runs and software titles use it.
- One notice, `components/shared/SiteLimitNotice.tsx`, in whole sentences in all 8 languages.
- Peripherals, detection rules, DNS security, alert delivery, custom fields, AI for Office (organizations, policy, templates) and PAM (signer groups, default verdict) show the notice once, do not offer what the server refuses for this reason, and open linked forms read only. Reading, searching, exporting, testing a rule file, "Sync now" and the routing rules of the person's own sites stay.
- Alert delivery: a routing rule of a limited person needs at least one site, and the form says so. "Everything else" says when its channels are not shown to the person.
- Documentation: one sentence in "Users and roles".

## Evidence

| what | result |
|---|---|
| `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/lib/siteLimit*`, `src/locales` | 244 of 244 files, 4077 tests passed, 1 todo |
| web tests that read the source from disk | 204 of 204 files, 4625 tests passed, 1 todo |
| `peripherals`, `security`, `dnsSecurity`, `alerts`, `clientAi`, `pam` | 220 of 220 files, 3663 tests passed |
| `settings` | 287 of 287 files, 5039 tests passed |
| `aiAgents`, `flows`, `software` | 176 of 176 files, 3393 tests passed |
| eslint on the changed files | passed |
| `pnpm pre-pr`, after the last code change, with `astro check` | 66 passed, 0 failed, 0 skipped |

- New tests were seen failing without the change. The table test `siteLimitPages.test.tsx` runs 17 pages with a limited person, a person without the limit, and an unknown answer, with the real hook and a mocked `/users/me`.
- Review run: in-session reviewer subagent.

## Settings

No setting is added or moved.

## Not verified

- Not looked at in a browser; the layout at 390, 1024 and 1280 px was not checked.
- Playwright specs were not run.
- Left to CI: the rest of the web suite, the API, integration and agent suites.
- `docsIndex.json` needs a rebuild.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MjiLmckkYJZcEVmfZY
```
