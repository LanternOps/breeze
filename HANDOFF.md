# Wave W5 (#15446): words, documentation, end to end

Branch: `feature/15430-software-approve-and-deny/wave-15446`, started from `ca9d77ba24` (`waves-10-11-4`).

**No pull request.** The brief says to open none. The finished title and text are under "Pull request text".

**The branch may reach `main` only after waves A10, A11 and W4.**

**"Round 2" at the end replaces older statements where they differ.**

## What was asked, and where it stands

1. A refusal names the right list: done.
2. "Keep removing" says which list it is on: done. An absent field means the Default Blocklist, two lists are both named, and nothing is claimed before the preview answered.
3. Approve and Deny texts: done. `titles/columns.tsx` needed no change: nothing in it says that one answer excludes the other.
4. Comments in `packages/shared`: done, comments only.
5. All 8 languages: done. The seven translations are machine-drafted.
6. Documentation in four pages, and `docsIndex.json` rebuilt with its script: done. One placeholder is open, see "Fill in at the release".
7. End-to-end spec with the three tests: written. **It never ran in a browser.**

## Not verified

- Nothing was looked at in a browser, at 390 px or any other width. The texts got longer, so this is worth a look.
- `software-approve-and-deny.spec.ts` was never run as a test. What was done instead is under "Checks".
- No real agent uninstalled anything.
- The documentation site was not built. The links and anchors were compared with the headings by reading.
- The plan's "done when" (the end-to-end run is green on a stack updated from `<release N>`) is still open.
- Left to CI: the whole API and web unit suites and every integration suite.

## Decisions for the owner

1. **The refusal about the Default Allowlist is in English in every language.** The server sends several different reasons in one sentence and no code for each, and this wave may not change the API. The page shows the server's sentence, because it is exact. It recognises the list by its name in that sentence. Better: the API sends the list and the reason as fields, and the page translates them.
2. **Stop removing can warn without need.** The API sends "automatic uninstall is on" from the stored option, also for a list that is switched off or not enforced. The text now says "While the list is active and enforced". An exact answer needs a change in `softwareKeepRemoving.ts`.
3. **The documentation describes the version that has A10, A11 and W4.** Publish it with that release.

## Deviations

- Files beyond the ones the plan names: `removal/` (dialog, actions, result texts), `softwarePolicyName.ts`, `softwarePolicyCompetitors.ts` and `titles/listQuestions.ts` hold texts that name a list.
- `ConfirmDialog` has a new optional `cancelTestId`. Its Cancel button had no test id, and the spec may use only `data-testid`.
- The toast after Stop removing is now a warning when a list goes on uninstalling everything it denies. Before, it did not mention that.
- The same toast names a list only when one was changed.
- Renamed keys: `addedToBlocklist` is now `denied`; `movedDetail` is now `noLongerDenied` and `noLongerAllowed`. Removed: `removal.keepRemovingAlreadyOn`.
- `docsIndex.json` also changed for pages this wave did not touch. The committed file was older than the documentation, and the script rebuilds all of it.
- The spec's tests use an organization of their own each. At the end the rows are deleted and the organization is retired with `deleted_at`, as the trust-center specs do. Audit rows that name it stay.
- An earlier run of the web suites had two red files: `keyUsage.test.ts`, a real fault that is fixed, and a 15-second timeout in `ComplianceDashboard.requests.test.tsx`, which passed alone and in the final run.
- Most tests were written first. Some were written after the code: the refusal and list-name cases in `softwarePolicyName.test.ts`, and the German case in `ListTakeoverDialog.test.tsx`.

## Text, list, test

| Text | List it can name | Test |
|---|---|---|
| Refusal `KEEP_REMOVING_WOULD_ARM_LIST` | Allowlist (the server's sentence), Blocklist (the page's text), none if the answer names none | `titleRemovalActions.test.tsx`, `softwarePolicyName.test.ts` |
| Refusal `KEEP_REMOVING_WILDCARD` | none | `softwareListNames.test.ts` |
| Refusal `SOFTWARE_RULE_KEY_MODE_MISMATCH` | none; says where the option is allowed | `softwareListNames.test.ts` |
| Keep removing is on (toast) | one or both, from `lists` | `titleRemovalActions.test.tsx` |
| Status line under a title | one or both, from `keepRemovingLists` | `TitleRemovalStatus.test.tsx` |
| Keep removing is off (toast) | the lists that changed; none if none changed | `titleRemovalActions.test.tsx` |
| Automatic uninstall is, or still is, on | one or both; for the allowlist also that it covers unlisted software | `titleRemovalActions.test.tsx` |
| Confirm before Keep removing | both: which one depends on the devices | `titleRemovalActions.test.tsx` |
| Removal dialog: help, partial coverage, limit | the list in the preview; none before it answered | `SoftwareRemovalDialog.test.tsx` |
| Takeover question | always the Default Blocklist | `ListTakeoverDialog.test.tsx` |
| Other vendors question | the list in the answer; an absent one is the Default Blocklist | `ListTakeoverDialog.test.tsx` |
| Denied (toast) | none: the answer carries only an id | `policyListActions.test.tsx` |
| Approved: no longer denied, no longer allowed | the list it was taken off | `policyListActions.test.tsx` |
| Every text above, in 8 languages | placeholders present, no fixed list name | `softwareListNames.test.ts` |

## Look at it in a browser

Every server on this version for more than two minutes, and Redis running. Each step needs an organization of its own, with two devices that report the same titles.

1. **No default list.** Approve a title, then deny another. Reload: Allowed and Blocked. The Policies tab has a Default Blocklist with one rule and one approved title.
2. **A Default Blocklist with the rule `Example*`.** Approve "Example Reader". The badge stays Blocked, and the message names `Example*`.
3. **Another software policy, assigned to the organization with priority 10.** Deny a title. The window names that policy and the device count. Cancel: nothing changed. Again, and confirm: Blocked.
4. **A Default Allowlist that decides the devices, allows unknown software, enforcement off.** Remove a title with "Keep removing". The help, the toast and the status line name the Default Allowlist. No blocklist was made.
5. **The same, with a second denied title set to "Uninstall when found".** Keep removing is refused. The message names the Default Allowlist and the second title.
6. **A Default Blocklist, enforcement off, with a second title set to be removed.** The refusal names the Default Blocklist.
7. **A title that is kept removed on both lists.** Stop removing names both. With Auto-uninstall on for one of them, the toast is a warning.
8. **A title without a vendor that two vendors publish.** Deny asks, and names both vendors and the list.
9. Steps 3, 4 and 7 in German and Turkish, and at 390 px: the page does not scroll sideways.

## The end-to-end spec: what it needs

- The seeded admin (access to every organization of the partner) and the seeded Windows device `e65460f3-413c-4599-a9a6-90ee71bbc4ff`. Each test copies that device's platform into its own organization.
- No software policy assigned to the whole partner. It would decide the device too, and the first Deny would ask.
- API, worker and Redis running for two minutes. The spec tries again for four minutes while the servers say "still being updated".
- `docker` access to the database container, as in the neighbouring specs (`E2E_PG_CONTAINER` or the stack file).

## Checks

| Check | Result |
|---|---|
| `npx vitest run` in `apps/web`: all 205 test files that read source from disk, `src/locales`, `src/lib/__tests__`, `src/lib/i18n`, `components/software`, `ConfirmDialog` | 349 of 3392 web test files, 6995 passed, 1 todo, on the final commit |
| `cd apps/api && npx vitest run contract` (`docsIndex.json` changed) | 296 files, 9716 passed, 3 skipped |
| The four API tests that read `docsIndex.json` | 4 files, 65 passed, on the final index |
| `pnpm pre-pr` (lint, script contracts, type checks of api, web, shared and docs) | 65 passed, 0 failed, on the final commit |
| `npx tsc --noEmit -p .` in `e2e-tests` | 0 errors in the new spec; 3 in files this branch does not touch |
| `npx playwright test --list tests/software-approve-and-deny.spec.ts` | 3 tests |
| Test ids of the spec against the components, by `grep` | every one found |
| The spec's SQL (make, read, remove) on a migrated and seeded database, with the spec's own functions | ran; no device, policy or assignment left |
| The server's takeover reading on the third test's data | asks, names "E2E Other Policy", 1 device; without that policy it does not ask |

### Seen red

- Names and texts, before the change: 250 of 615 tests red in 6 of 13 files, for missing keys, missing names and the old words.
- "Unlisted software too": 11 of 383 red first.
- Cancel button test id: red first.
- After the review: 3 of 38 red first (the condition "active and enforced" in two cases, and a list named although none changed).
- `keyUsage.test.ts` found two plural texts whose count it could not see. Fixed.

## Review

Review run: in-session reviewer subagent, once. It read the diff and ran nothing. Eleven findings:

1. The first end-to-end test could not pass: the first Approve answers 201, and the test wanted 200. Fixed.
2. The advice after a refused Keep removing was wrong when an option of the whole list is the reason. Fixed.
3. "Goes on the allowlist alone" was too strong: an active blocklist gets the denial too. Fixed.
4. Stop removing could warn about an uninstall that does not run. The text now has the condition; the rest is decision 2.
5. Stop removing could name a list that was not changed. Fixed, with a test.
6. `<release N>` stands in the page. On purpose, see below.
7. Approve cancels only what the default lists queued. Fixed.
8. Two inexact statements about the log line. Fixed.
9. The table of refusals read as if it quoted the messages, and the bulk sentence was too broad. Fixed.
10. "The same fields" in the policy page was inexact. Fixed.
11. The allowlist refusal is in English. Decision 1.

## Fill in at the release

- `<release N>` in `apps/docs/src/content/docs/deploy/upgrades.mdx`, section "Going back to an older version" (twice). Then run `npx tsx scripts/build-docs-index.ts`.
- The heading "Unreleased: approved and denied software side by side" on the same page.
- `<release N>` in the release note below.

## Release note

**For technicians**

- You can approve some applications and deny others in the same organization. If both answers match an application, the denial wins.
- Approve only records that an application is fine. It no longer creates an allowlist.
- **Keep removing** also works where the Default Allowlist decides the devices. It is refused when it would also install or uninstall anything else.
- The editor of a software policy shows the approved applications of a blocklist and the denied applications of an allowlist, and you can change them there.
- Messages about Approve, Deny and Keep removing now name the list they are about.

**For operators**

- Update every Breeze service together. If a server was started while Redis was not available, restart it before the update.
- Redis must allow `CLIENT SETNAME` and `CLIENT LIST`.
- Right after an update, these answers can be refused for a few minutes with "Some servers are still being updated". The upgrade guide says what to do if that stays.
- Once you have approved an application on a blocklist or denied one on an allowlist, do not go back further than `<release N>`.

## Refused calls

None.

## Pull request text

Title: `feat(web): name the deciding software list, and document approve and deny side by side`

````markdown
**Merge only after waves A10, A11 and W4 of #15430 are on `main`.**

## Summary

- Every text about Approve, Deny and Keep removing names the default list it is about, in all 8 languages. Before, fixed texts said "Default Blocklist" also where the Default Allowlist decides the devices.
- The documentation says what each answer does, which list decides a device, when a Deny asks, when nothing is saved and what to do then, and how long a change takes. The upgrade guide says what an operator does before, during and after the update.
- A new end-to-end spec covers approve beside deny, a wider denial over an approval, and a Deny that asks and is cancelled.

The server is unchanged. In `packages/shared` only comments changed.

## Linked Issues

Closes #15446
Refs #15430

## Merge Danger

**Door:** two-way

**Blast radius:** texts of the software inventory and its removal dialog; four documentation pages

## Type of Change

- [x] New feature
- [x] Documentation

## UI statement

- Page type: list (software inventory). No new page.
- Shared parts: `ConfirmDialog` (new optional `cancelTestId`), `Dialog`, toasts through `runAction`.
- Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. New nouns: 0.
- pt-BR strings are machine-drafted pending native review.
- es-419, fr-FR, fr-CA, de-DE, it-IT and tr-TR strings are machine-drafted pending native review.

## Testing

- [x] Added new tests
- [ ] Manual testing

| Command | Result |
|---|---|
| `npx vitest run` in `apps/web`: all 205 test files that read source from disk, `src/locales`, `src/lib/__tests__`, `src/lib/i18n`, `components/software`, `ConfirmDialog` | 349 of 3392 web test files, 6995 passed, 1 todo, on the final commit |
| `cd apps/api && npx vitest run contract` (`docsIndex.json` changed) | 296 files, 9716 passed, 3 skipped |
| The four API tests that read `docsIndex.json` | 4 files, 65 passed, on the final index |
| `pnpm pre-pr` (lint, script contracts, type checks of api, web, shared and docs) | 65 passed, 0 failed, on the final commit |
| `npx tsc --noEmit -p .` in `e2e-tests` | 0 errors in the new spec; 3 in files this branch does not touch |
| `npx playwright test --list tests/software-approve-and-deny.spec.ts` | 3 tests |

Tests seen red first: 250 of 615 for the names and texts, 11 of 383 for unlisted software, 3 of 38 after the review.

## Not verified

- Nothing was looked at in a browser.
- The end-to-end spec never ran. It was type-checked and listed, its test ids were compared with the components, and its SQL ran against a migrated and seeded database.
- The documentation site was not built.
- The whole API and web unit suites and the integration suites are left to CI.
- `<release N>` in the upgrade guide is filled in at the release.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] States the page type, the shared parts and the count of hand-written parts

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MhfEBjgxeJs9wT6m9K
````

## Round 2

Thirteen review points, on commit `8721c8dd74`. Nothing under `apps/api/src` changed except `data/docsIndex.json`. This section replaces the older statements above where they differ.

### Per point

| # | What changed | Test, or where it was read |
|---|---|---|
| 1 | `KEEP_REMOVING_WILDCARD` says: choose Deny on the application here, then turn on "Uninstall when found" for that row in the policy editor. The documentation adds that a name typed in the editor with `*` covers every name that fits, and that nothing is uninstalled while enforcement is off. | `softwareListNames.test.ts`: in each language Deny comes before the option |
| 2 | With a wider rule left, Approve says that the title's own denial was taken off the list. Many titles are counted apart: own denial taken off, and no longer denied. If the answer does not say which title is which, all are counted under the first words, which are true for both. Without a wider rule the words stay. The sentence for one title shows only with an answer from a server before #15430; the count for many titles shows with today's server too. | `policyListActions.test.tsx` |
| 3 | The two reasons are told apart. The server names titles only when other applications are set to be removed; that text stays. Without titles the new text says that automatic uninstall is on for the list, and that the list would then uninstall by itself everything that is denied on it. | `titleRemovalActions.test.tsx`; `softwareKeepRemoving.ts` sends `titles` in one case only |
| 4 | Keep removing and Stop removing: an answer with status 200 that is no object shows "Saved. The summary of the changes could not be shown.", the text the bulk actions already use. An absent field of a readable answer still means the Default Blocklist. | `titleRemovalActions.test.tsx`: not JSON, null, a text, an array |
| 5 | `codeAllowlistWouldNotApply` takes the list's name from its placeholder in all 8 languages; each had it written out. `noDefaultAllowlist` in German now says "Zulassungsliste" too. `KEEP_REMOVING_APPROVED` had both names written out in all 8, and no placeholder can be filled there: it now says "one of the organization's default software lists". | `softwareListNames.test.ts`: no software text writes out the name of a default list |
| 6 | Clear status: No policy, unless another software policy still names the software or a wider rule still denies it. | `titlesNamedByOtherPolicies`, `policyStatusCtes` |
| 7 | The page asks for several titles, and before Approve of one title without a publisher. Before Deny of one, the server asks, and only if the inventory has the name from other vendors. | `policyListActions.tsx`, `askOtherVendors` |
| 8 | The waiting time starts at the latest of the denial, the finding, and the policy coming into force on the device. | `removalDueAt` |
| 9 | Keep removing goes on one list. If each list decides some devices, it covers only those of the Default Blocklist. The Default Allowlist denies the application too, and uninstalls it only if it already does so by itself. | "two default lists" in `softwareKeepRemovingAllowlist.integration.test.ts`, read and not run |
| 10 | Every list with a change of mode: only if the policy holds approved or denied titles. Above the table: the permission is needed only if the policy uninstalls software by itself after the change; the row about linking says it too. Installing has its own sentence below the table, which was already right. | `carriedRuleListsRefusal`, `automaticSoftwareChangeGate.ts` |
| 11 | `keep_removing_off` reports other rules on the organization's default lists, and not those of other policies. The policy in question is always one of these lists. | `rulesStillKeepRemoving` |
| 12 | Third test: exactly one Deny request in the whole test, counted to after the reload. First test: "Default Blocklist Config" is active and assigned to the organization. | see "End-to-end spec" |
| 13 | The organization is retired in a transaction of its own, after the deletes. | see "End-to-end spec" |

### Seen red

- 73 of 499 tests in 3 files, before the texts and the code changed.
- Three of them (null, a text, an array, point 4) were red for a fault in the test itself. With that fixed and only the code of point 4 taken out, all four cases of point 4 were red.
- Points 6 to 11 are documentation and have no test. Each sentence was compared with the code named above.

### End-to-end spec

- The orchestrator ran the spec on a local stack: with the change of point 13 all three tests passed twice each, 6 of 6. A fresh stack needs no wait. The "two minutes" under "What it needs" and "Look at it in a browser" apply only to a stack that was just updated.
- **The two checks of point 12 were added after that run and have not run in a browser.** The new query ran on a migrated database, on rows made by hand, and gave the expected line. The two transactions of `removePlace` ran there too.
- The lock error of point 13 did not show on those few rows when the update shared the transaction. That it is fixed rests on the orchestrator's run.

### Checks

| Check | Result |
|---|---|
| `npx vitest run` in `apps/web`: `components/software`, all of `src/lib`, `src/locales`, `ConfirmDialog`, and every test that reads source from disk (208) | 574 of 3392 web test files, 10387 passed, 1 todo |
| `cd apps/api && npx vitest run contract` | 296 files, 9716 passed, 3 skipped |
| The four API tests that read `docsIndex.json` | 4 files, 65 passed |
| `npx tsc --noEmit -p .` in `e2e-tests` | 0 errors in the spec; 3 in files this branch does not touch |
| `npx playwright test --list` for the spec | 3 tests |
| `pnpm pre-pr` | 65 passed, 0 failed |

All ran on `8721c8dd74`.

### Not verified

- The new texts were not looked at in a browser, and not at 390 px.
- The seven translations are machine-drafted.
- The documentation site was not built.

### Decisions

Decided by the orchestrator: 1, the refusal about the Default Allowlist stays in the server's words for now, fields from the API come later. 2, as written. 3, yes. None is open.

### Corrected sentences of the pull request text

Summary, third point:

> - A new end-to-end spec covers approve beside deny, a wider denial over an approval, and a Deny that asks and is cancelled.
> - A saved Keep removing or Stop removing whose answer cannot be read says so, and names no list.

Testing, in place of the table and the sentence below it:

> | Command | Result |
> |---|---|
> | `npx vitest run` in `apps/web`: `components/software`, `src/lib`, `src/locales`, `ConfirmDialog`, and every test that reads source from disk | 574 of 3392 web test files, 10387 passed, 1 todo, on the final commit |
> | `cd apps/api && npx vitest run contract` (`docsIndex.json` changed) | 296 files, 9716 passed, 3 skipped |
> | The four API tests that read `docsIndex.json` | 4 files, 65 passed |
> | `pnpm pre-pr` (lint, script contracts, type checks of api, web, shared and docs) | 65 passed, 0 failed, on the final commit |
> | `npx tsc --noEmit -p .` in `e2e-tests` | 0 errors in the new spec; 3 in files this branch does not touch |
> | `software-approve-and-deny.spec.ts` on a local stack, joined with newer web work | 3 tests, twice each, 6 of 6 passed. Two checks were added afterwards: the assignment after the first Deny, and no request after Cancel |
>
> Tests seen red first: 250 of 615 for the names and texts, 11 of 383 for unlisted software, 3 of 38 after the first review, 73 of 499 after the second.

Not verified, in place of its first two points:

> - The new texts were not looked at in a browser, and not at 390 px.
> - Two checks of the end-to-end spec were added after its last run: the assignment after the first Deny, and no request after Cancel.

### Corrected sentences of the release note

For technicians, in place of the sentence about Keep removing:

> - **Keep removing** also works where the Default Allowlist decides the devices. If the Default Blocklist decides some devices and the Default Allowlist others, it covers only those of the Default Blocklist. It is refused when it would also install or uninstall anything else.

For technicians, added:

> - If a wider rule still denies an application that you approve, the message says so and names the rule.
