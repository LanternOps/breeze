# Handoff: wave C1 (#14898), the record shell with the site record on it

- PR: #14999, https://github.com/LanternOps/breeze/pull/14999
- Branch: `feature/14884-shared-ui-parts/wave-14898`, base `main`. Not merged, issue not closed.
- Premise: `apps/web/src/components/shared/states/` was on main. Held.

## The interface where it differs from the plan

All in `apps/web/src/components/shared/record/`, exported from `index.ts`.

**`RecordPage` props added**
- `object`: the kind of record in the singular, translated, for the state sentences ("site").
- `home: { href, label }`: the list the record belongs to, offered in every state that shows no record.
- `copy?: { forbidden?, errorTitle? }`: page words in place of the general ones.
- `className?`.
- `header(record, ctx)` gets the context plus `activeTab`.
- `ctx.openTab(id)` selects a tab as a click does. `ctx.reload({ silent })`, `ctx.setRecord(next)` and `ctx.can` as planned.

**Loading**
- `useRecordSource(id, load)` is exported, for a page that needs the record above the shell. The site uses it, because its Details draft outlives a tab.
- Controlled mode takes `record`, `status`, and optionally `refreshFailed`, `reload`, `setRecord`, `activeTab`, `onTabChange`. Without `reload` there is no Retry.
- `load` may reject with a `RecordLoadError` or with anything `loadErrorFromThrown` reads. Its signal aborts when the read is no longer wanted, and after 30 seconds.
- A silent reload answered 403 or 404 shows that answer. Any other failure keeps the record and shows a notice with Retry.

**Actions (`RecordAction`)**
- `run`, `href`, or both; the type requires at least one.
- `tone: 'default'` takes an action with `confirm: 'destructive'` out of the destructive group (archive).
- `confirmation`: the words of the shell's dialog, or `'own'` when the action opens its own.
- A second click while an action runs does nothing.

**Tabs (`RecordTab`)**
- Every `OverflowTab` field is accepted (group, badge, test id). `permission` is a typed any-of list of `{ resource, action }`.
- On a tab change every `&key=value` stays, and the `/selection` goes with its tab.
- `resolveTab(hash)` may name a tab that is not in the list yet: the hash waits for it. It cannot open a tab without its permission.
- When newer permissions bring a tab after its hash was rewritten to Overview, the hash is put back, unless the viewer chose a tab since.

**Test ids** come from `testId`: `-loading`, `-header`, `-actions`, `-action-<id>`, `-more`, `-confirm`, `-org-link`, `-scope-badge`, `-scope-line`, `-tab-<id>`, `-forbidden`, `-not-found`, `-error`, `-error-action`, `-error-home`, `-refresh-failed`, `-refresh-retry`. An action or a tab can carry its own `testId`.

## What the next waves must know

Each wave removes its own line from `lib/__tests__/baselines/record-pages-use-record-layout.txt`; the guard fails if the line stays.

- **C2a, organization:** `notFoundDetail` holds the loading state until it answers, so "not found" is never drawn first and then changed. With `kind="org"` the header does not link the organization to itself. The assistant is anchored for `org`, `site` and `ticket` only.
- **C2b, flow:** use `resolveTab` for `#step-<id>`. `flow` is not an `EntityKind` yet; add it. Keep `flow-tab-*` ids with the tab's `testId`.
- **C3a, device:** use controlled mode, and `resolveTab` for `#ext:…` (tabs that arrive later) and `#chat`. The assistant is not anchored to a device by the shell.
- **C4b, configuration policy:** use controlled mode with `activeTab` and `onTabChange`; the shell then never touches the hash. It is registered as a variant.

## Routes: 42 with a `[param]`

**Records (19; all but the site are in the baseline):** `settings/sites/[id]`, `organizations/[id]`, `devices/[id]`, `flows/[id]`, `tickets/[id]` (variant), `configuration-policies/[id]` (variant), `devices/network/[id]`, `alerts/[id]`, `ai-script-proposals/[proposalId]`, `flows/runs/[runId]`, `audit-baselines/[id]`, `incidents/[id]`, `billing/invoices/[id]`, `billing/quotes/[id]`, `contracts/[id]`, `admin/account-deletion-requests/[id]`, `ai-agents/runs/[id]`, `operator/tasks/[taskId]`, `settings/tool-sources/[id]`.

**Editors (8):** `agreements/templates/[id]`, `alerts/monitors/[id]`, `flows/[id]/edit`, `jobs/[id]`, `reports/[id]/edit`, `reports/series/[id]`, `scripts/[id]`, `settings/organizations/[id]`.

**Lists (2):** `admin/users/[id]/devices`, `scripts/[id]/executions`.

**Tools (6):** `ai/wisp/thread/[threadId]`, `extensions/[name]/[...path]`, `remote/files/[deviceId]`, `remote/proxy/[tunnelId]`, `remote/terminal/[deviceId]`, `remote/vnc/[tunnelId]`.

**Redirects (5):** `alerts/rules/[id]`, `automations/[id]`, `policies/[id]`, `settings/alert-templates/[id]`, `settings/organizations/[id]/billing`.

**Signed out (2):** `login/[slug]`, `verify/[token]`.

**Not certain:** `scripts/[id]`, `jobs/[id]`, `settings/organizations/[id]`, `agreements/templates/[id]`, `ai/wisp/thread/[threadId]`, `extensions/[name]/[...path]`, `tickets/[id]`, `flows/runs/[runId]`, `ai-agents/runs/[id]`, `operator/tasks/[taskId]`. The PR gives the reason for each.

## Review

Review run: in-session reviewer subagent. No high-severity bug, 10 findings. Nine were fixed, each with a test that was seen red except the two marked:

1. A hash for a tab that arrives later was lost.
2. Permissions kept from the last session could rewrite a valid tab hash for good.
3. A loader that passes the signal on had no time limit.
4. An open confirmation could pass to the next record.
5. A second click ran an action twice.
6. Retry of a failed refresh dropped keyboard focus.
7. A long reason ran off the action menu (styling, no test).
8. An action with neither `run` nor `href` was accepted (type only, no test).
9. An error without Retry offered no way on.

The tenth stays: seven `settings` locale keys of the old site header and states are now unused (`siteRecord.header.scopeLine`, `scopeLineAll`; `siteRecord.states.notFoundTitle`, `notFoundDescription`, `forbiddenDescription`, `errorDescription`; `siteDetailPage.loading`). The brief allows locale changes in one block only.

## Checks

| Check | Result |
|---|---|
| Record, site, states, action menu, bulk bar, breadcrumb and site link tests | 38 files, 360 passed |
| `src/lib/i18n`, `src/locales` | 50 files, 975 passed |
| `src/lib/__tests__` (all web guards) | 48 files, 818 passed, 1 todo |
| `pnpm pre-pr` (contracts, eslint and typecheck of `@breeze/web`) | 57 passed, 0 failed, 0 skipped |
| Site page in Chromium, 375 and 1280 px, API stubbed | no sideways scroll, no page error; unknown tab becomes Overview; Edit opens Details; Back returns |

The vitest runs came before main was merged, and `pre-pr` between two merges. Neither merge touched `apps/web`; the last one brought only files under `docs/`.

## Seen red

- The implementation was written before its tests, so this was not strict test-first. Red was shown afterwards.
- 22 mutations of the shell: 21 red on the first valid run. The last (controlled mode writes the hash) had been run against the wrong test file; against the right one it is red.
- 11 mutations for the review fixes, that one included: all red.
- The new site link tests on main's site files: 3 failed, 16 passed. The 3 are the forbidden tab link, the Devices filter lost on a tab switch, and Send message under More.
- The locale guards failed on the first version (keys without a namespace, duplicates of English). Fixed. The "same as English" allowance for `common.json` went up by one in pt-BR, fr-FR, fr-CA and tr-TR, for the word "site".

## Refused calls

None. The PR and both comments (review summary, `@strix-security review`) were accepted.

## Not verified

- The full web suite and all API suites: left to CI. CI results were not watched.
- `e2e-tests/tests/sites-reachability.spec.ts`: needs a running stack.
- The site page against a real API, and with a screen reader.
- The translations, by a native speaker.
- The wrapping of long reasons in the action menu, in a browser.

## Decisions for the owner

1. **"Back to sites".** The plan replaces the back icon with breadcrumbs, and the unchanged tests need a link with that name. The Sites crumb now has it as its accessible name.
2. **`SiteRecordHeader.test.tsx`** has new imports and a small harness, because the header is no longer a component of its own. Its assertions are unchanged.
3. **The scope line does not offer to switch organization**, as spec section 3.3 describes. A switch reloads the page and would drop an unsaved Details draft.
4. **Edit is the filled button.** Send message is under More, and is the front button only for a viewer who cannot edit.
5. **Destructive actions are confirmed by the shell** unless the action says it has its own dialog. The title is the action, the text names the record.
6. **The unused `settings` locale keys** can go in a clean-up.
7. **The uncertain routes** above: confirm or move them.
