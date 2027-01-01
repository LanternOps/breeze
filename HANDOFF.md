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
| 4g | alert delivery | channels and their test, escalation policies, the rule for everything else | fixed | an escalation policy opens to read, see "Round 2" |
| 4h | alert delivery | ordinary routing rules | left: the server allows it | for the person's own sites; the form now asks for at least one site |
| 4i | custom fields | definitions, and the step of the import that creates them | fixed | the values can still be imported, see "Round 2" |
| 4j | AI for Office | policy, organization mapping, templates | fixed | a template opens to read, see "Round 2" |
| 4k | PAM | signer groups, default verdict | fixed | rules and requests unchanged |
| 5 | all of point 4 | one table test | fixed | `src/lib/__tests__/siteLimitPages.test.tsx` |
| 6 | alert delivery | "Everything else" read "Inbox only" for a limited person, who is not sent that rule | fixed | found by the reviewer; the row now says that it is not shown to them |

None of the points was fixed on `origin/main` already.

## Where it stands

- Branch `fix/site-limit-known-first`, from `origin/fix/shared-parts-joined-9`. Pushed. **No pull request was opened**, as asked. `origin/main` was not merged.
- Hook, three ways become one, one notice, the page groups, the table test, 8 languages, one sentence in the documentation: done.
- `docsIndex.json` was not touched: it has to be rebuilt.
- Nothing under `apps/api` or `packages/` changed.
- Review run: in-session reviewer subagent. The findings that were fixed (row 6 and these):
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
4. Alert delivery, one channel, one escalation policy, one rule for A's site, a rule for everything else with a channel. A: channels without buttons; an escalation policy has "View", which opens its form with every field locked and "Close", also from a link; the rule of the site can be edited; "Everything else" says who sees where these alerts go. A new rule without a site cannot be saved and says why.
5. Custom fields, one field. A: notice, no create, edit or delete. "Import" opens; its first step is locked and says why, and the values of a field that exists can be imported for a device of A's site. A column for a field that does not exist is marked "No such field" in the preview.
6. AI for Office, one mapped organization, one template. A: no unmap, no change to templates; a template opens to read from its name, from "View" in the row and from `#templates&template=<id>`; the policy is locked, without Save, with the notice; "Back" and the test sample work.
7. PAM, one signer group and one rule. A: signer groups read only; the default verdict is locked with the notice beside it; rules as before.
8. Sign out as A and sign in as B in the same tab: no notice remains.
9. Block `/users/me` in the browser's tools and load a page as A: everything as today, no notice.
10. One page in German and one in Turkish at 390 px: the notice wraps.

## For the next waves

- `useSiteLimit()` is cached for the session. A test that needs another answer calls `runLogoutHooks()` first. A test that mocks `stores/auth` needs `useAuthStore` in the mock.
- `unknown` must never hide or lock anything; compare with `=== 'limited'`.
- `configurationPolicies/page/useSiteLimit.ts` can use the shared hook.
- Limited persons see what read-only persons see today. For channels and custom fields, details that only the edit form shows are therefore not visible to them.
- No shared part was missing anything.

## Release note

People whose access is limited to some sites now see on each page which settings they can only view because they hold for the whole organization, instead of finding out from an error after they saved. This covers peripheral policies, detection rule sets, DNS security, alert channels and escalation policies, custom field definitions, the AI for Office policy, organization mapping and prompt templates, and the signer groups and default verdict of PAM. Escalation policies and prompt templates open in a form that they can read, and the values of custom fields can still be imported for the devices of their sites.

## Decisions for the owner

1. Decided, and done in round 2: a limited person opens a template and an escalation policy to read. A channel and a custom field have no such view.
2. Decided: the server does not send the rule for everything else to a limited person; the row says that it is not shown.

## Checks of round 1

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

- One hook, `lib/siteLimit.ts`: `useSiteLimit()` answers `unknown`, `none` or `limited`. One read for all components and for the session; it is about one sign-in, also of the same person. Only sessions of an organization ask. `unknown` hides and locks nothing.
- The reads in AI agents, flow runs and software titles use it.
- One notice, `components/shared/SiteLimitNotice.tsx`, in whole sentences in all 8 languages.
- Peripherals, detection rules, DNS security, alert delivery, custom field definitions, AI for Office (policy, organization mapping, prompt templates) and PAM (signer groups, default verdict) show the notice once, do not offer what the server refuses for this reason, and open linked forms read only. Reading, searching, exporting, testing a rule file, "Sync now" and the routing rules of the person's own sites stay.
- Custom fields: the import from another tool stays. Its step that creates fields is locked and says why; the values of fields that exist can be imported for the devices of the person's sites.
- An escalation policy and a prompt template open to read, from the row and from a link: the same form, every field locked, "Close" in place of "Save". The open template is in the address now, for everybody: `#templates&template=<id>`.
- When the answer arrives after a form or a question was opened, what the server would refuse closes, together with its typed text and a waiting question, and does not open again by itself. An open template or escalation policy goes back to what is saved.
- `useDiscardGuard`: its question closes when there is nothing left to lose.
- Alert delivery: a routing rule of a limited person needs at least one site, and the form says so. "Everything else" says when its channels are not shown to the person, and "Unknown" while the limit is not known and no such rule was sent.
- Documentation: "Users and roles" names the settings that this is about.

## Evidence

| what | result |
|---|---|
| `components/alerts`, `clientAi`, `pam`, `peripherals`, `dnsSecurity`, `security` | 220 of 220 files, 3664 tests passed |
| `components/devices`, `software` | 549 of 549 files, 9360 tests passed |
| `components/settings` | 287 of 287 files, 5039 tests passed |
| `components/shared`, all of `src/lib`, `src/locales` | 484 of 484 files, 8130 tests passed, 1 todo |
| `components/aiAgents`, `flows` | 70 of 70 files, 1765 tests passed |
| tests in other folders beside windows that use `useDiscardGuard` | 69 of 69 files, 1561 tests passed |
| web tests that read the source from disk | 204 of 204 files, 4625 tests passed, 1 todo |
| eslint on the changed files | passed |
| `pnpm pre-pr`, after the last code change, with `astro check` | 66 passed, 0 failed, 0 skipped |

- New tests were seen failing without the change. The table test `siteLimitPages.test.tsx` runs 18 pages with a limited person, a person without the limit, and an unknown answer, and opens 31 forms and questions before the answer comes, with the real hook and a mocked `/users/me`.
- Review run: in-session reviewer subagent on the first round, then an independent review whose points the second round fixes.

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

## Round 2

The base commit of this round is the tip of round 1. Same branch, no other branch merged, no pull request.

| point | what changed | seen red | where |
|---|---|---|---|
| 1 | "Import" is there for everybody with `devices:write`, which the value route asks for. In the wizard the step that creates fields is locked for a limited person and says why in one new sentence; "continue to values" leads on, and the source can still be chosen. A field that does not exist is marked "No such field" in the preview, as before. The wizard is the same one on the devices page, so the step is locked there too. | the table: import not offered; the wizard: the definitions step was drawn | `settings/CustomFieldsPage.tsx`, `devices/RmmCustomFieldImport.tsx` |
| 2 | A limited person opens a template ("View" in the row, its name, `#templates&template=<id>`) and an escalation policy ("View" in the row, `#escalation=<id>`, the link in a routing rule). Same form, title "View template" and "View escalation policy", every field locked, no Save, "Close". A recipient whose name is not in the answer is shown as "Unknown" or "Deleted channel", not left out. | the table: nothing to open; no "View" in the row; the recipient without a name was missing | `clientAi/TemplatesTab.tsx`, `alerts/delivery/EscalationPolicy*.tsx` |
| 3 | `useCloseWhenSiteLimited` in `lib/siteLimit.ts` closes what would be refused and clears what it was opened for. Every form and question is listed below. | 31 of 31 cases: 4 were still open after the answer (rule form, new rule, partner default, signer group), 27 came back when the answer was taken away again; software titles: 3 of 3 were still open. The case of "Allow…" first failed for a wrong reason and then passed without the fix; the test was given time for a form that reads first, and was seen red with the line it guards taken out | the pages below |
| 4 | The form of "everything else" is closed and no longer counts as the open one; the custom field form goes with its typed text. A waiting question closes with both. | the question stayed; leaving the page still asked | `RoutingSection.tsx`, `CustomFieldsPage.tsx`, `settings/useDiscardGuard.tsx` |
| 5 | Unknown limit and no rule sent: "Send to: Unknown". With "none": "Inbox only", as before. | the row said "Inbox only" | `DeliveryPage.tsx`, `RoutingSection.tsx` |
| 6 | `sessionGeneration` is part of what an answer is about. | the old answer stayed after a second sign-in | `lib/siteLimit.ts` |
| 7 | The sentence names the settings one by one, and says that values can be imported. It follows the page's spelling, "organisation mapping". | text only, no test | `users-and-roles.mdx` |

### Every form and question when the limit becomes known

"Closes" means: closed, its state cleared, and seen staying closed in the table test.

| page | form or question | then |
|---|---|---|
| peripherals: policies | new policy | closes |
| peripherals: policies | the question before switching a policy on or off | closes |
| peripherals: policies | a policy opened from the list or a link | becomes the view that only reads, as in round 1 |
| peripherals: activity | "Allow…" and its choice of policy | closes |
| detection rules | new rule set | closes |
| a rule set | name and description | closes |
| a rule set | new rule, form of a rule | closes |
| a rule set | deletion of a rule, deletion of the set | closes |
| a rule set | import tab | gives way to the rules, its typed text is gone |
| a rule set | sweep, test of a file | stay: the server allows them |
| DNS: integrations | new, stored data, deletion | closes |
| DNS: policies | new, removal of a domain | closes |
| DNS: policies | typed domains and the message about them | cleared |
| DNS: events | rule for a domain | closes |
| alert delivery | new channel, form of a channel, deletion of a channel | closes; the address no longer names the channel |
| alert delivery | form of "everything else", the question about the partner default | closes |
| alert delivery | form and deletion of an ordinary rule | stay: the server allows them |
| alert delivery | new escalation policy, deletion | closes |
| alert delivery | form of an escalation policy | becomes the form that only reads, with the saved text |
| custom fields | new, edit, deletion | closes |
| custom fields, devices | import: creating fields | locked; the chosen file is gone |
| custom fields, devices | import: values | stays: the server allows it |
| AI for Office: organizations | the question before unmapping | closes |
| AI for Office: organizations | the steps of an organization | start again as the ones that only read, as in round 1 |
| AI for Office: policy | typed values | go back to the saved ones, as in round 1 |
| AI for Office: policy | the question about leaving with edits | closes |
| AI for Office: templates | new, deletion | closes |
| AI for Office: templates | form of a template | becomes the form that only reads, with the saved text |
| PAM: signer groups | new, edit, deletion | closes |
| PAM: rules | default verdict | a select that saves at once: it is locked, nothing waits |
| PAM: rules | form and deletion of a rule | stay: the server allows them |
| software titles | confirm of ticked titles, confirm of all matching, the server's question after "Deny" | closes; a list of titles still being resolved asks nothing any more |
| software titles | "Create policy" | leads to another page, nothing waits |

### Deviations of round 2

1. `components/settings/useDiscardGuard.tsx` is outside the list of files of this branch. It got one effect: its question closes when nothing is left to lose. Without it a waiting question could not be cleared from the page. All windows that use it get this; the tests beside them were run.
2. `software/titles/policyListActions.tsx` changed, as point 3 asks; `createPolicyAction.ts` and `SoftwareInventory.tsx` needed nothing.
3. The address of a template opens its form for everybody who may open it: for a person without the limit it is the form to edit. A link to a template that cannot be opened says so, in one new sentence.
4. A person who is limited and has no permission to change templates gets "View" as well: the list that they already read holds the text.

### Checks of round 2

| what | result |
|---|---|
| `components/alerts`, `clientAi`, `pam`, `peripherals`, `dnsSecurity`, `security` | 220 of 220 files, 3664 tests passed |
| `components/devices`, `software` | 549 of 549 files, 9360 tests passed |
| `components/settings` | 287 of 287 files, 5039 tests passed |
| `components/shared`, all of `src/lib`, `src/locales` | 484 of 484 files, 8130 tests passed, 1 todo |
| `components/aiAgents`, `flows` | 70 of 70 files, 1765 tests passed |
| tests in other folders beside windows that use `useDiscardGuard` | 69 of 69 files, 1561 tests passed |
| web tests that read the source from disk | 204 of 204 files, 4625 tests passed, 1 todo |
| eslint on the changed files | passed |
| `pnpm pre-pr`, after the last code change, with `astro check` | 66 passed, 0 failed, 0 skipped |

After these runs only the table test changed; it ran again alone: 117 of 117 tests passed.

Not verified: nothing was looked at in a browser; no Playwright spec was run. `e2e-tests/pages/RmmCustomFieldImportPage.ts` uses the import button and the wizard; for a person without the limit both are unchanged, so it was not touched. The new sentences were not read by a native speaker. `docsIndex.json` needs a rebuild.
