# Handoff: the browser tests follow the pages (policies, alerts, settings, AI)

Branch `fix/e2e-specs-policies-and-ai`, from `origin/fix/shared-parts-joined-35`. Only files under `e2e-tests/` changed. No page changed. No pull request opened.

Docker worked. All 29 specs ran in a browser against a seeded local stack. 27 are green as they stand. `byo-openai-compatible` is green with a one-line change in a shared file (given below) and red without it. `wisp-working-set` passes up to its last step, which needs a live model.

## One row for each spec

"Before" is the unchanged spec on this base. "Tour" means: the product tour is switched off through the new helper `helpers/skipProductTour.ts`.

| Spec | Before | Result | What changed | Run | Now |
|---|---|---|---|---|---|
| `alerts-filter` | green | fixed now (tour) | tour | yes | green |
| `monitor-clears-when` | not run | fixed now (tour) | tour | yes, 4.9 min | green |
| `org-subject-alerts` | green | fixed now (tour) | tour | yes | green |
| `config-policy-applies-to` | green | fixed now (tour) | tour | yes | green |
| `config-policy-create` | green | fixed now (tour) | tour | yes | green |
| `config-policy-unsaved-guard` | green | fixed now (tour) | tour | yes | green |
| `partner-settings-save-model` | **red** | fixed now | The agent update badge says "Locks orgs when set" until a policy is saved (58287c43df, #11411). The count buttons are found by test id. Tour | yes | green |
| `partner-sending-domains` | green | fixed now (tour) | tour | yes | green |
| `pam` | **red** | fixed now | The tour covered the "Rules" tab. Waits with the shared `waitForLoginFormReady` | yes | green |
| `i18n-language-switch` | green | fixed now (tour) | tour | yes | green |
| `login` | green | fixed now (tour) | tour | yes | green |
| `auth` | **red** | fixed now | Waited for `form[data-hydrated]`, which no page sets. Waits for hydration now. The consent test needs `MCP_OAUTH_ENABLED=true` (comment added) | yes, with OAuth on | green |
| `tenant-isolation` | green | fixed now (tour) | tour | yes | green |
| `command-palette-phone-keyboard` | **red** | fixed now | Pressed the shortcut before the header was hydrated | yes | green |
| `ai-agents` | green | fixed now (tour) | tour. A type error in a failure message, which also hid the list of requests it should print | yes | green |
| `ai-budget-alerts` | **red** | fixed now | The thresholds editor moved to the organization's settings, AI tab (#6004). A fired rung shows only while a budget is in force (#6948), so the spec saves one first. It uses the organization that has the seeded rung | yes | green |
| `ai-chat-model-picker` | red: no platform model key | was right already (tour added) | tour | yes, placeholder key | green |
| `ai-move-conversation` | **red** | fixed now | One side-panel dock carries `inert` now, not the chat inside it (5fe717bb95). The sign-out test has its own user: signing out ends every session of a user, which signed out the other workers | yes | green |
| `ai-operator-approve-after-browser-close` | not run | fixed now (tour) | tour in both browser sessions | yes | green |
| `ai-providers-models` | red: no platform model key | was right already (tour added) | tour | yes, placeholder key | green |
| `ai-script-proposals` | green | fixed now (tour, seed) | tour. Seed takes an organization of the admin's own partner | yes | green |
| `ai-script-unattended-lane` | **red** | fixed now | The refusal for the organization stands beside its own Save: `script-org-error` (#12776). Seed as above. The policy count covers only the partner of the seeded organization | yes | green |
| `ai-usage-quality` | green | fixed now (tour) | tour | yes | green |
| `byo-openai-compatible` | not run | fixed now (tour); rest left, shared file | tour. Needs line 1 under "Lines for files of others" | yes, with that line on a copy | green with the line, **red without it** |
| `intent-self-approve` | not run | fixed now (seed) | Seed gives it an organization with one approver. Tour | yes | green |
| `operator-recipe-library` | green | fixed now (tour) | tour (1 test is skipped by the spec itself) | yes | green |
| `suggested-fixes` | green | fixed now (seed) | The seed failed as soon as the partner had a second organization: the partner-wide script is written first now | yes | green |
| `wisp-home` | 3 green, 2 skipped | fixed now | The pill's test id has a key now (`wisp-link-chip-<key>`). Looks for the ticket it picked and removes it again. Tour | yes, with Wisp on | green |
| `wisp-working-set` | skipped | fixed now (tour); last step left | tour. The last step asks a real model to read a device | yes, with Wisp on | all steps up to the model turn pass, **last step red** |

**A page that is wrong while the spec is right:** none found. Every red came from a page changed on purpose, a race in the spec, data left by another spec, or a missing setting.

## Deviations

- Five SQL seeds were changed: `seed-ai-move-conversation.sql` (a user for the sign-out test), `seed-script-lane.sql`, `seed-script-proposal.sql`, `seed-sole-operator-intent.sql`, `seed-fix-memory.sql`. Only these specs use them. The other four took "the first organization" and picked another partner's after `tenant-isolation` had run.
- `seed-sole-operator-intent.sql` creates "E2E Sole Operator Org" in the admin's partner. `ai-budget-alerts` leaves a monthly budget of 100 dollars on the default organization.
- The Wisp grant was made with the scripts in `e2e-tests/wisp-eval`. Afterwards I switched the admin's second factor off in the local database so that the specs could sign in with the password.
- `auth`, `ai-chat-model-picker` and `ai-providers-models` ran after the API was started again with OAuth on and a placeholder model key. The Wisp specs ran with `IS_HOSTED=true`.
- Node here was 22.24.0, the pin is 22.23.4. Playwright used the installed Chromium, one revision older than it asks for.

## Checks

| Check | Result |
|---|---|
| Last browser run, 23 specs on one fresh stack, 2 workers | 73 passed, 0 failed, 1 skipped by the spec |
| `auth`, `ai-chat-model-picker`, `ai-providers-models` with a placeholder model key | 13 passed |
| `byo-openai-compatible` with the changed copy of the mock | 7 passed |
| `monitor-clears-when` | 1 passed |
| `wisp-home` with Wisp on, twice in a row on one stack | 10 passed |
| `wisp-working-set` with Wisp on | 1 failed, at the live model step |
| Unit tests in `e2e-tests` | 8 of 8 files, 71 tests |
| API tests that read `e2e-tests` from disk | 3 of 3 files, 21 tests |
| Web tests that read files from disk | 219 of 219 files, 5069 tests |
| `npx astro check` in `apps/web` | 0 errors |
| `pnpm pre-pr` | 72 passed, 1 failed: the kernel stopped the API type check for lack of memory. Run alone with a smaller heap (11.5 GB) it passes |
| Type check of `e2e-tests` | 2 errors, both there before and in files of others: `helpers/topologyWorkerFixture.ts`, line 34, and the import of `@breeze/shared` in `topologyFixtures.ts` |

`monitor-clears-when`, `byo-openai-compatible`, `ai-chat-model-picker` and `ai-providers-models` ran before the last commit, which does not touch them. `pnpm pre-pr`, `astro check` and the web tests also ran before it; it changes only `e2e-tests/`. No API route or service changed, so no integration tests ran.

One reviewer read the difference. Fixed from it: the budget spec could use the wrong organization and could pass without a budget, the Wisp picker could link another ticket, and that spec could not run twice. Left: `AuthPage` (shared, line 2 below).

## Seen red

- Before the change: `partner-settings-save-model`, `pam`, `auth`, `command-palette-phone-keyboard`, `ai-budget-alerts`, `ai-move-conversation`, `ai-script-unattended-lane`, each at the line named in the table.
- With two workers: `config-policy-create` was signed out by the sign-out test of `ai-move-conversation`.
- On a stack that other specs had used: `intent-self-approve` (404, then `not_sole_approver`), `ai-script-unattended-lane` (grant shown off, then 3 rows instead of 2), `suggested-fixes` (export lock error in the seed).
- `wisp-home`: `wisp-link-chip` not found.
- `byo-openai-compatible`: "the subprocess answered without executing the get_weather tool".
- `auth`, consent test: with OAuth off the API answers 404 and the page says the request has expired. With OAuth on it answers 401 and the page redirects.

## To look at in a browser

1. `wisp-working-set`, last step. It failed here without a live model. Data: a stack with Wisp on, an active grant for all organizations, a ticket, a device that is not linked yet, and a live model. Ask Wisp to read the device and see it appear under "Recent".

## Decisions for the owner

1. **Should the placeholder tool reach customers' own models?** The Agent SDK lists a tool `DeferredToolPlaceholder` first, and the model gateway passes it on to OpenAI-compatible endpoints. The mock model called it and the verification of the connection failed. A weak local model could do the same; I did not see a real one do it. Recommendation: drop it in the gateway.
2. **Switch the tour off for every spec?** Recommendation: yes, in `fixtures.ts` (line 3 below). The single calls can then go.

## Lines for files of others

1. `e2e-tests/fixtures/mockLlmServer.mjs`, in `replyFor` (also used by `topology-ai`). Proven on a copy, 7 of 7 green:
   ```js
   // The Agent SDK lists a placeholder first that it never executes.
   const tools = (Array.isArray(body?.tools) ? body.tools : []).filter((t) => t?.function?.name !== 'DeferredToolPlaceholder');
   ```
2. `e2e-tests/pages/AuthPage.ts`, last line of `goto()` (also used by `tickets`, `ticket-merge`): replace the wait for `form[data-hydrated="true"]` by `await waitForLoginFormReady(this.page);` from `./hydration`. `openAuth` in `auth.spec.ts` can then go.
3. `e2e-tests/fixtures.ts`: call `skipProductTour` on the contexts of `authedPage` and `cleanPage`.
4. `apps/api/src/db/seedE2eFixtures.ts`, line 119: `db.select().from(organizations).limit(1)` has no order. After `tenant-isolation` it took the other partner's organization and skipped everything. Add `.orderBy(organizations.createdAt)`.
5. Missing test ids. The specs use the nearest thing that exists:
   - `layout/CommandPalette.tsx`, the search input: `data-testid="palette-input"`; the button of a row: `data-testid="palette-row"`; the dialog: `data-testid="palette-dialog"`
   - `configurationPolicies/featureTabs/FeatureTabShell.tsx`, the Save button in the footer: `data-testid="feature-tab-save"`
   - `configurationPolicies/BreezeDefaultsPage.tsx`, line 173, the link: ``data-testid={`breeze-defaults-create-${f.featureType}`}``
   - `settings/partnerSettings/InheritanceDrilldown.tsx`, line 143, the link: ``data-testid={`partner-settings-drilldown-link-${row.orgId}`}``
   - the script list, head of the "Origin" column
6. Documentation: none.

## Release note

None. Only tests changed.

## Pull request text

**test(e2e): policies, alerts, settings and AI specs follow the pages**

Refs #14905

The browser tests for policies, alerts, settings and AI describe the pages as they are now.

- Specs follow what moved on purpose: the AI budget editor, the one side-panel dock, the organization error beside its own Save button, the agent update badge, the Wisp link pills.
- The product tour no longer covers a page under test (`helpers/skipProductTour.ts`).
- Specs wait for the page to be interactive before they press or type.
- The sign-out test uses its own user, because signing out ends every session of a user.
- Seeds stay inside the admin's own partner, so the specs also pass on a stack that other specs have used.

Tested in a browser against a local stack: 27 of 29 specs green. `byo-openai-compatible` needs a one-line change in the shared mock model. The last step of `wisp-working-set` needs a live model. No page is changed.
