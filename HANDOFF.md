# Handoff: docs/true-ai-start
## State
Finished

Branch: `docs/true-ai-start`, from `origin/fix/shared-parts-joined-22` at `99a0e6ac1e`. Only documentation pages of this brief and the generated `apps/api/src/data/docsIndex.json` changed.

## Pages

Three subagents checked the pages marked with a plain number. I checked each of their proposals against the code before I wrote it. The numbers with "about" are estimates: I read those pages in full and checked their statements, but did not tally them one by one. "Corrected" counts edits; one edit can hold several statements.

| page | statements checked | corrected | left, why |
|---|---|---|---|
| features/ai | about 630 (499 of them tool tiers, compared by script) | 21, and 5 sentences put in the present tense | The prose in the long tool rows, the attribution and retention details and the billing of failed model attempts were checked only in part. one private note for the orchestrator |
| features/ai-agents | 148 | 19 | Version numbers. one private note for the orchestrator |
| features/ai-analysis-runs | 54 | 6 | Limits that the sandbox provider enforces |
| features/ai-for-office | 64 | 13 | Microsoft 365 steps. one private note for the orchestrator |
| features/ai-impact | 62 | 11 | none |
| features/ai-tasks | 41 | 7 | The text that a person sees for a refused service |
| features/ai-tools | 168 | 10 | What suppliers answer. one private note for the orchestrator |
| features/ai-usage-chargeback | 44 | 5 | The hour at which the nightly run ends |
| features/breeze-ai | 88 | 8 | How many verified outcomes make a proven fix |
| features/breeze-assist-for-end-users | 78 | 9 | How each desktop draws the icon and the notice |
| features/bring-your-own-llm-key | 98 | 24 | Error texts of other model servers |
| features/wisp | 112 | 24 | Default limits of an investigation (8 continuations, 12 runs, $6.00): constants not found |
| features/tool-sources | 66 | 8 | one private note for the orchestrator |
| features/mcp-server | about 420 | 35, and 2 notes put in the present tense | Steps in other companies' clients; 168 registered tools have no row (the page names `tools/list` as the catalogue). one private note for the orchestrator |
| features/approval-security | 74 | 8 | The date set on hosted Breeze. one private note for the orchestrator |
| features/mobile | 138 | 37 | Push delivery on a real phone, the store listing. one private note for the orchestrator |
| features/setup-wizard | about 45 | 13 | none |
| features/identity-console | 74 | 19 | Version numbers. one private note for the orchestrator |
| features/identity-integrations | 96 | 25 | Steps in the Microsoft and Google consoles. one private note for the orchestrator |
| features/plugins | about 85 | 5 | The product has no screen for plugins, only the deprecated API; the page says so |
| features/extensions | about 30 | 3 | none |
| features/community-ecosystem | about 10 | 0 | Facts about the listed project are outside this repository |
| getting-started/introduction | about 45 | 4 | none |
| getting-started/prerequisites | about 20 | 1 | none |
| getting-started/quickstart | about 70 | 9 | Not run on a fresh server |
| getting-started/architecture | about 40 | 8 | none |
| migration/overview | about 60 | 3 | none |
| migration/toolkit | about 90 | 2 | Scripts were read, not run |
| migration/datto-rmm | about 50 | 2 | Steps in the other RMM |
| migration/scripts-from-datto | about 45 | 5 | Steps in the other RMM |
| migration/ninjaone | about 30 | 3 | Steps in the other RMM |
| migration/syncro | about 20 | 1 | Steps in the other RMM |
| migration/connectwise-automate | about 25 | 1 | Steps in the other RMM |
| migration/n-central | about 20 | 1 | Steps in the other RMM |
| migration/atera | about 20 | 0 | Steps in the other RMM |
| migration/kaseya-vsa | about 20 | 0 | Steps in the other RMM |
| migration/other-rmms | about 15 | 0 | none |
| migration/mass-deployment | about 50 | 1 | Steps in Intune, JAMF and Group Policy |

No page is about something that the product does not have. One section was: "Fix with AI" in identity-console. It now describes **Ask AI about reliability**, the one place that opens an AI session on a device.

## The 30 most important corrections

| # | page | what it says | proof |
|---|---|---|---|
| 1 | quickstart | The manual path sets `BREEZE_BOOTSTRAP_ADMIN_EMAIL` and `_PASSWORD`; without them the first start stops | `apps/api/src/db/seed.ts:65`, `:96` |
| 2 | quickstart | The first device starts at **Devices & Assets → Add → Install agent…** | `apps/web/src/components/devices/DevicesPage.tsx:217` |
| 3 | setup-wizard | Who sees the wizard, and that only completing or skipping it ends it | `apps/api/src/routes/auth/helpers.ts:2104` |
| 4 | setup-wizard | The last button is **Continue to Dashboard** | `apps/web/src/components/setup/EnrollDeviceStep.tsx:584` |
| 5 | architecture | The heartbeat is an HTTPS request, not a WebSocket message | `agent/internal/heartbeat/heartbeat.go:6548` |
| 6 | scripts-from-datto | An automation started by an alert runs on the device that raised it | `apps/web/src/locales/en/flows.json:969` |
| 7 | ninjaone, syncro | Scripts read a custom field with a parameter source and write it with a marker | `apps/web/src/locales/en/scripts.json:1128`, `:1137` |
| 8 | plugins | Reading needs `organizations:read`; changing needs `organizations:write` and MFA | `apps/api/src/routes/plugins.ts:14`, `:288` |
| 9 | mobile | The app has four tabs; alerts are on **Systems** | `apps/mobile/src/navigation/MainNavigator.tsx:324-354` |
| 10 | mobile | Which second factors work in the app, and what to do with only a passkey | `apps/mobile/src/screens/auth/MfaChallengeScreen.tsx:115`, `:223` |
| 11 | mobile | Alerts are resolved in the web dashboard; the app has **Acknowledge** and **Reboot now** | `apps/mobile/src/screens/alerts/AlertDetailScreen.tsx:307`, `:326` |
| 12 | wisp | Nudges are set in the mobile app, not in the web app | `apps/mobile/src/screens/chat/components/SettingsSheet.tsx:508` |
| 13 | wisp | How a grant starts: **Start Wisp**, scope, confirmation | `apps/web/src/locales/en/ai.json:774`, `:1003` |
| 14 | ai-agents | Where sweeps are set up: **Edit** on the Alert triage agent, **Add schedule** | `apps/web/src/components/settings/AiAgentForm.tsx:523` |
| 15 | ai-agents, breeze-ai | Fleet Design and Fix memory have no menu entry; they open from **AI → Agents** and **AI → Runs** | `apps/web/src/components/settings/AiAgentsPage.tsx:144-146` |
| 16 | ai-agents | How to take a pre-authorization back: **Revoke** | `apps/api/src/routes/aiAgents.ts:1122` |
| 17 | ai-analysis-runs | The sandbox must be selected on the agent, and which permissions are needed | `apps/api/src/services/wisp/specialistPolicy.ts:99` |
| 18 | ai-tasks | The three recipes, where each starts and which switches show them | `apps/api/src/services/aiOperator/recipeReadiness.ts:67`, `apps/api/src/routes/config.ts:34` |
| 19 | ai-impact | Time weights are minutes, up to 1,440 | `apps/web/src/components/aiAgents/ImpactWeightsDrawer.tsx:23` |
| 20 | ai-usage-chargeback | AI usage is billed with **New invoice → Assemble from work** | `apps/web/src/components/billing/InvoicesPage.tsx:710`, `apps/api/src/services/invoiceService.ts:1651` |
| 21 | ai-for-office | The page, its tabs and each step of the set-up wizard | `apps/web/src/components/layout/Sidebar.tsx:468` |
| 22 | identity-console, identity-integrations | The connectors are two entries under **Cloud tenants** and show **Active** or **Inactive** | `apps/web/src/components/integrations/IntegrationsPage.tsx:73`, `apps/web/src/components/integrations/M365Integration.tsx:329` |
| 23 | identity-integrations | Tenant sync is off until `M365_TENANT_SYNC_ENABLED` is set | `.env.example:221`, `apps/api/src/services/m365Sync/lifecycle.ts:55` |
| 24 | identity-integrations | **Approve new permissions** keeps reads working; **Re-consent** stops them | `apps/api/src/services/m365ControlPlane/connectionService.ts:745` |
| 25 | bring-your-own-llm-key | A chat may use another model only when **Users may choose** is on; the refusal code is `not_permitted` | `apps/api/src/services/aiModels/resolveModel.ts:543` |
| 26 | bring-your-own-llm-key | What **Platform default** does | `apps/api/src/services/aiModels/registryBootstrap.ts:138` |
| 27 | tool-sources | A new tool stays off until its tier is set; what happens when a tool disappears | `apps/api/src/services/toolSources/service.ts:444`, `discovery.ts:383` |
| 28 | mcp-server | Production needs `OAUTH_AUTH_EPOCH_ENFORCE_AFTER` when OAuth is on | `apps/api/src/config/validate.ts:355-362` |
| 29 | mcp-server | The order of the checks of a tool call, and the answer `MCP_APPROVAL_REQUIRED` | `apps/api/src/routes/mcpServer.ts:2707-2793` |
| 30 | ai-tools | `restore_as_vm` needs `engine: "rebuild"`; `decline` needs a method and a reference | `apps/api/src/services/aiToolsBackupVm.ts:146`, `apps/api/src/services/aiToolsQuotes.ts:114` |

## The refutation round

One subagent took ten corrected statements at random and tried to refute each from the code. Six held. Four were partly wrong; I checked each finding and made the sentence exact:

- wisp, paused grant: losing the permission to use AI also pauses it, and it does not resume after the grant has expired (`apps/api/src/services/wisp/grantAuthority.ts:585-613`).
- ai-agents, ticket diagnosis: one result note follows when every card is decided, not one for each change (`apps/api/src/services/aiAgents/ticketWorkNotes.ts:321`).
- breeze-ai, research: a second request joins a running one only for the same depth (`apps/api/src/services/fixMemory/research.ts:97-106`).
- ai-tasks: `BREEZE_AI_AGENTS_ENABLED` stops the runs but does not hide the buttons (`apps/api/src/routes/config.ts:34`).

## The second review (two pages)

| point | state |
|---|---|
| quickstart: the first admin account is missing from the manual steps | Corrected before the review arrived: step 3 sets both variables with the same commands as `deploy/production.mdx` and prints the password (`apps/api/src/db/seed.ts:80-96`) |
| quickstart: no word on which account to sign in with | Corrected before: step 7 **Sign in** uses the address and password from step 3 |
| setup-wizard: `admin@breeze.local` and the unchanged password | Corrected before: the account from `BREEZE_BOOTSTRAP_ADMIN_EMAIL`; `admin@breeze.local` only on a development server; changing the password does not end the wizard (`apps/api/src/routes/auth/helpers.ts:2104-2123`) |
| setup-wizard: **Continue to Dashboard** | Corrected before (`apps/web/src/components/setup/EnrollDeviceStep.tsx:584`) |
| setup-wizard: hosted companies do not see it | Added now: sign-up creates the organization and site and marks setup as complete (`apps/api/src/services/partnerCreate.ts:228`) |
| quickstart: **Add → Install agent…** | Corrected before (`apps/web/src/components/devices/DevicesPage.tsx:217`) |
| mobile: keep the changes small, move no section | No section moved, and nothing was changed after the review. The page had 37 corrections by then, each of one sentence or list; one heading is now "Sign-in stops at MFA". Expect small conflicts where the six app changes touch the same sentences; take theirs for their own subject |

`agents/self-host-migration.mdx:53` still says "Devices & Assets → Add Device". It is not a page of this brief.

## Faults of the product (usability)

- Tool sources: after a source is added its page says that no tools were discovered and does not refresh — `apps/web/src/components/toolSources/ToolSourceDetail.tsx`.
- Tool sources: a new tool cannot be confirmed at the tier that is shown; a person must pick another tier and then the first one again — `apps/web/src/components/toolSources/DiscoveredToolsTable.tsx`.
- Tool sources: **Test** is shown for a tool that is off and then always fails — same file.
- Tool sources: one removed tool that was on puts the whole source in **Error** until the next discovery — `apps/api/src/services/toolSources/discovery.ts:383`.
- AI for Office: a wizard text shows an internal note ("Plan-4 decision 1"), and the texts speak of Excel only — `apps/web/src/locales/en/ai.json` (`orgsTab.wizard`, `policyEditor`).
- AI agents: the create wizard has a step **What it does**, the edit drawer has no such heading — `apps/web/src/components/settings/AiAgentForm.tsx:479-491`.
- AI agents: the section with weekly reports, fleet designs and patch plans is always titled **Scheduled sweeps** — `AiAgentForm.tsx:523`.
- AI tasks: with the recipe for people on and service recovery off, no part of AI Tasks is shown — `apps/api/src/routes/config.ts:34`.
- AI tasks: one recipe has two names, "Service recovery" and "Restore a stopped service" — `apps/web/src/locales/en/aiOperator.json`.
- Several messages say "Settings → AI Agents"; the menu is **AI → Agents** — `apps/web/src/locales/en/ai.json` (`wisp.home.disabledBody`), `apps/api/src/services/aiOperator/serviceRecoveryLaunch.ts:112`.
- AI models: the hint under **Platform default** says that the choice waits for a later version, but it already works — `apps/web/src/locales/en/admin.json` (`aiModels.drawer.defaultHint`).
- AI models: a toast says "Use Refresh"; the button is **Refresh models**, inside the connection's drawer — `apps/web/src/locales/en/settings.json` (`createdDiscoveryNotQueued`).
- Wisp: nudge settings exist only in the mobile app, and no screen sets the quiet hours themselves — `apps/web/src/components/wisp/wispHome.ts:57`.
- Mobile: **Reboot** and **Shutdown** on a device run at one tap, without a question — `apps/mobile/src/screens/devices/DeviceDetailScreen.tsx:231-246`.
- Mobile: the device list stops at 100 devices and does not say so — `apps/mobile/src/services/api.ts:1089`.
- Breeze Assist: **Add a screenshot** does not take GIF and BMP files that paste and drop take — `apps/helper/src/requests/ScreenshotPicker.tsx:24`.
- Microsoft 365: after **Cancel, wrong tenant** the button says "Re-consent" although nothing was consented — `apps/web/src/components/integrations/M365CustomerGraphReadCard.tsx:1030`.
- Google Workspace: one note and two placeholders are not translated — `apps/web/src/components/integrations/GoogleWorkspaceIntegration.tsx:329`, `:449`.
- MCP: with OAuth off, **Connected Apps** shows neither the address nor a reason — `apps/web/src/components/shared/McpUrlCard.tsx`.
- Script import: the text lists `.bat` but not `.cmd`, which is accepted — `apps/web/src/locales/en/scripts.json:1388`.

## Checks

Round 1, on `abe0d984f8`. The results after the merge are in [Round 2](#round-2).

| check | result |
|---|---|
| Links and anchors within the documentation (own script; `apps/docs/package.json` has no link check) | 220 pages, 0 broken |
| `pnpm --filter @breeze/docs build` | passed, 220 pages |
| `astro check` of `apps/docs` (run by `pnpm pre-pr`) | passed |
| `apps/docs/scripts/check-structured-data.mjs` | passed |
| `pnpm test:docs-automation` | 6 passed |
| `scripts/security/check-customer-pii.sh` | passed |
| `npx vitest run src/services/aiToolsDocs.test.ts` in `apps/api` | 44 passed |
| `npx tsx scripts/build-docs-index.ts` | 204 of 218 pages indexed; a second run changes nothing |
| `pnpm pre-pr` | 69 passed, 0 failed, 0 skipped |

## Decisions for the owner

1. `.env.example` pins `BREEZE_VERSION=0.105.1` (line 2020), but the signed image digests that the manual path needs start at 0.112.0. The quickstart now tells people to set 0.112.0 or later. Recommendation: raise the pin.
2. The plugin API may be removed since 22 December 2026 (`apps/api/src/upgrade/breaking-changes.json:192`). Recommendation: remove `features/plugins.mdx` in the change that removes the API.
3. `features/community-ecosystem.mdx` names the extension SDK as a public way to connect, while `features/extensions.mdx` says that there is no mechanism for third parties. I left it. Recommendation: take the SDK out of the listing criteria.
4. The size of the agent is given as about 40 MB, from the published binaries of v0.135.0 (36–44 MB). Recommendation: keep it, or name no size.
5. 168 registered MCP tools have no row in `features/mcp-server.mdx`. Recommendation: generate the table from the registry.
6. Remarks such as "since v0.112.0" stay where they help an operator. Recommendation: sweep them once for version 1.0.
7. `reconcile.sh` in `migration/toolkit.mdx` asks for 1,000 devices, the most that one page holds. Recommendation: add paging for larger organizations.

## Notes

- `features/tool-sources.mdx`: one private note for the orchestrator
- `features/identity-console.mdx`: one private note for the orchestrator
- `features/identity-integrations.mdx`: one private note for the orchestrator
- `features/ai-agents.mdx`: one private note for the orchestrator
- `features/ai-for-office.mdx`: one private note for the orchestrator
- `features/approval-security.mdx`: one private note for the orchestrator
- `features/ai.mdx`: one private note for the orchestrator
- `features/ai-tools.mdx`: one private note for the orchestrator
- `features/mcp-server.mdx`: one private note for the orchestrator
- `features/mobile.mdx`: one private note for the orchestrator

## Release note

none

## Pull request text

Title: `docs: AI, accounts and the first steps say what the product does`

```markdown
The pages about AI, accounts, the mobile app, the first steps and migration follow the product as it is. Names of pages, tabs and buttons, the steps and their order, permissions, limits and defaults were compared with the code and corrected.

Refs #14905

## What changes for a reader

- **Approval security:** set in **Settings → Partner → Security**; an organization only shows the rule.
- **Quickstart:** the manual path sets the first admin account. Without it the first start stops.
- **Setup wizard:** who sees it, what each step asks and how it ends.
- **AI pages:** where agents, schedules, AI tasks, fix memory, Fleet Design, budgets and model defaults are set, with the names on the screen.
- **Microsoft 365 and Google Workspace:** the entries under **Cloud tenants**, their statuses and when to use **Approve new permissions**.
- **Mobile app:** four tabs, which second factors work, and what is done in the web dashboard instead.
- **MCP server:** protocol versions, order of checks, required variables and the answer for actions that need approval.
- **Migration:** alert-driven scripts run on the device that raised the alert; custom fields are read and written from scripts.

Only documentation and the generated `docsIndex.json` change.

## Evidence

- Each corrected statement was compared with the page, its English text, the route or the agent code. A separate reader then tried to refute ten of them: six held, four were made exact.
- Links and anchors: 220 pages, 0 broken.
- `pnpm --filter @breeze/docs build` and `astro check`: passed.
- `aiToolsDocs.test.ts`: 44 passed.
- `pnpm pre-pr`: 71 passed, 0 failed.
- `check-customer-pii.sh` fails on a misspelled test address in `apps/web/src/components/audit/AuditFilters.test.tsx`, which comes with the base and is not touched here.

## Not verified

- Steps in other companies' products (other RMMs, Microsoft, Google, MCP clients).
- The quickstart and the migration scripts were read against the code, not run on a fresh server.
- "Since v0.x" remarks were not compared with the release history.
- In `ai.mdx`, the prose of the long tool rows, attribution, retention and failover billing were checked in part.
- No page was compared with a running instance or a real phone.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```

## Round 2

`origin/fix/shared-parts-joined-28` (`4c257a0d72`) is merged into `docs/true-ai-start`. Besides the merge, only pages of this brief and the docs index changed.

### Conflicts

| file | how it was solved |
|---|---|
| `features/approval-security.mdx`, where the policy is set | The newer code counts: **Settings → Partner → Security**, card **Approval Security**; the organization's settings only show the rule. Kept from my side: who may change it (users write permission, access to all organizations, MFA). Added: seeing the card needs the users read permission (`apps/web/src/components/settings/PartnerApprovalSecurityCard.tsx`, `apps/api/src/routes/authenticator.ts:869`, `:895-908`) |
| `features/approval-security.mdx`, step 3 | The name of the control from my side (**Require an enrolled approver device**), "the card shows" from the other side |
| `apps/api/src/data/docsIndex.json` | Built again with `scripts/build-docs-index.ts` |

### Pages that the merge changed without a conflict

I read the new sentences against the code. They are right and stay as they are:

- `features/ai-impact.mdx`: the **Tickets triaged** figure of each organization opens its runs (`apps/web/src/components/aiAgents/ImpactEstimateBand.tsx`).
- `features/ai.mdx`: `bulk_update` skips a ticket that has the status or priority already, and one failure does not undo the others (`apps/api/src/services/aiToolsTicketBulk.ts`).
- `features/approval-security.mdx`: the other sentences that say "card" and "setting". I also changed "the tab lists it as L4" to "the card".

### Statements changed because of the newer code

| page | what it says | proof |
|---|---|---|
| ai-agents | The limit is **Daily budget ($)** | `apps/web/src/components/settings/aiAgents/steps/SafetyStep.tsx` |
| ai-agents | While agents are switched off for the whole server, the notice on **AI → Agents** gives the skip reasons in words | `apps/web/src/components/settings/AiAgentsPage.tsx:398-425` |
| breeze-ai | The research budgets are typed in dollars | `apps/web/src/components/settings/aiAgents/ResearchAgentFields.tsx` |
| ai-tasks | The two recipes for people also need `organizations:write`; without it their cards in the **Library** have no start button; a person limited to certain sites cannot start them | `apps/web/src/components/aiOperator/StartRecipeForm.tsx:91-94`, `apps/api/src/routes/aiOperatorTasks.ts:370-383` |
| wisp | The rail becomes a strip while the side panel is open with Breeze AI, Help or Ticket reply | `apps/web/src/components/wisp/WispCompanionShell.tsx` |
| mcp-server | `bulk_update` skips a ticket that already has that status or priority | `apps/api/src/services/aiToolsTicketBulk.ts` |

I compared the changed components, routes and English texts with the subjects of the other pages and found no further statement that they make wrong. `features/mobile.mdx` is unchanged in this round.

### Faults met in this round (usability)

- On a ticket and a contact, **Offboard a person** and **Onboard a person** are also offered to someone without `organizations:write`; the server refuses the start. The **Library** hides the button — `apps/web/src/components/aiOperator/OffboardPersonLauncher.tsx`, `OnboardPersonLauncher.tsx`.
- In the list above, one point is solved in part by the newer code: the "spec" notes in AI for Office are gone, "Plan-4 decision 1" is still shown — `apps/web/src/locales/en/ai.json:321`.

### Checks after the merge

| check | result |
|---|---|
| Links and anchors | 220 pages, 0 broken |
| `pnpm --filter @breeze/docs build` | passed, 220 pages |
| `check-structured-data.mjs` | passed |
| `pnpm test:docs-automation` | passed |
| `aiToolsDocs.test.ts` | 44 passed |
| `pnpm pre-pr` | 71 passed, 0 failed, 0 skipped |
| `scripts/security/check-customer-pii.sh` | **failed**: a misspelled address domain in `apps/web/src/components/audit/AuditFilters.test.tsx:253` and `:257`. It is in `-28` itself, and the file is not mine, so I left it |

### Decision for the owner

Correct the domain in that test to `example.com` on the joined branch. Until then this guard fails for every branch built on `-28`. I recommend to correct the test, not to allow the domain.
