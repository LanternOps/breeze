# Handoff: names that are taken, settings and approvals details

- PR: #15247, https://github.com/LanternOps/breeze/pull/15247
- Branch: `fix/settings-and-approvals-details`, target `main`
- Release note: Creating or renaming something to a name that is taken now says so instead of failing with a server error. Settings pages ask before typed changes are lost and show what is not set, and the approvals page shows a request's parameters.

## Points

| # | Result |
|---|---|
| 1 | Done. All four seen cases and the others in the list below. |
| 2 | Done; `ticketImport/runStore.ts`, `ticketImport/sourceStore.ts` and `flows/conversion/service.ts` were already right (not true any more), `pax8SyncService.ts` is repaired. Contract test extended. |
| 3 | Done in `lib/runAction.ts` with the rule in `lib/userFacingSentence.ts`. It applies to every `runAction` caller, but only for a 409 with the code `CONFLICT`. All API texts sent with that code were read; none holds internal text. `AccessReviewPage`, `FileManager` and `partnerGroups` look the code up themselves and keep the general text. |
| 4 | Done. |
| 5 | Done for the named pages. The guard is not changed. Not covered: the other tabs of `/settings/ticketing` (statuses, categories, routing, forms, templates, canned responses, business hours), the passkey and MFA windows of the profile, closing the Rates drawer, and `OrgAiDataPolicyCard` (saves on blur). |
| 6 | Done. `null` unsets date format, time format, language, `security.requireMfa` and `security.ipAllowlist`. What is not sent stays. Blocks the route replaces as a whole (address, notifications, event logs, defaults, branding, AI budgets, AI approvals, remote access providers, network proxy) are sent whole when something in them changed. |
| 7 | Done, all three. |
| 8 | Done. See the list below. |
| 9 | Done. Also: a person whose role is not in the role list no longer gets the first role on Save. |
| 10 | Done, at least 4.72:1 measured, with one shared chip in `statusChip.ts`. |
| 11 | Done. Settings home links and the command palette follow the permission of each page's API. Left: `/settings/connected-apps` also needs full partner access; the catalog has no gate for that and a test forbids one. |
| 12 | Done, also for texts that an earlier sync stored. Bell messages and e-mails already sent keep the old text. The sentences are English, as the feature shows stored API text. |
| 13 | Done. The answer does not carry who decided, so the page does not name the person. A row closed by a colleague's decision and one that expired get the same answer from the API, so the text covers both. |
| 14 | Done, except the 431 tool descriptions on `/ai-risk` (`tierConfig.ts`), which stay in English; the tier texts and category names are translated. |

### Point 8: `getJwtClaims()` while drawing

- Changed to `useJwtClaims()`: `useDefaultOwnerScope`, `SettingsCatalog`, `CatalogSettingsPage`, `BusinessHoursCard`, `TemplatesPage`, `CommandPalette`, `PartnerSettingsPage`, the Microsoft 365 cards, the EDR, backup, Pax8, Security, Huntress, UniFi and accounting integrations, `IntegrationsPage`, `ScriptForm`, `ScriptEditPage`, `ScriptBundleImport`, `TicketRoutingTab`, `CatalogItemsTab`, `CatalogItemEditorDrawer`, `WispMemoryPage`, `AccessReviewPage`, `AutomationEditPage`, `partnerGroups`.
- Read and left (in a handler, after data, or keyed on the token): `auditResourceLink`, `CustomFieldsPage`, `InvoiceSendComposer`, `QuoteActions`, `CreateTicketPage`, `PatchApprovalModal`, `AdminSessionManager`, `Sidebar`, `navVisibility`, `autopayVisibility`, `wispSession`.
- SSO, not touched: `components/settings/SsoProvidersPage.tsx` needs the same change.

## Point 2: every find

"Isolated" means that the statement has a savepoint or a transaction of its own and the catch is outside it.

### Repaired

| File | Route | Decision |
|---|---|---|
| `services/tenantVariables.ts` create | `POST /tenant-variables` | savepoint |
| `services/workTypeService.ts` create, update | `/billing-profiles/work-types` | savepoint |
| `services/businessCalendars/service.ts` create, update, default, holiday | `/business-calendars` | savepoint around the whole write |
| `services/ticketChecklistTemplateService.ts` update, item add, item update | `/ticket-checklist-templates` | savepoint |
| `services/pax8SyncService.ts` link | `POST /pax8/subscriptions/link`, AI tool | savepoint; only a race reached it |
| `services/ticketConfigService.ts` updateTicketStatus | `PATCH /ticket-config/statuses/:id` | savepoint; race |
| `services/aiAgents/agentService.ts` create, `routes/aiAgents.ts` enable | `POST /ai/agents`, `POST /ai/agents/:id/enable` | savepoint; race |
| `routes/orgContacts.ts` update | `PATCH /orgs/contacts/:id` | savepoint around the whole update, so a refusal keeps the primary contact |
| `routes/tickets/serviceCatalog.ts` | `PUT /service-catalog`, `POST`/`PATCH` items | savepoint |
| `services/aiModels/platformModels.ts` | `PATCH` admin model | isolated system context; race |

### Already right

| File | Why |
|---|---|
| `services/ticketImport/runStore.ts`, `sourceStore.ts` | the routes hold no context; the error crosses the end of the transaction |
| `services/flows/conversion/service.ts`, `services/flows/runLease.ts` | the error leaves the transaction, the catch that answers is outside |
| `routes/agents/changes.ts`, `services/ticketDraftInsert`, `services/serviceDeliverableService.ts`, `services/quoteService.ts` reviseQuote, `services/ticketImport/importWriter`, `services/unifi` key service, `services/ticketLinkService.ts`, `services/aiToolsSoftwareCatalog.ts` import, topology operations | own savepoint |
| `routes/auth/verifyEmail.ts`, `routes/backup/providers.ts` create, `routes/edr` connections create, `services/edrProviders/actions.ts`, `routes/orgs.ts` create, `routes/partnerApi/provisioning.ts`, `services/fleetDeploymentRequests.ts`, `services/wisp/grants.ts`, `services/m365ControlPlane/connectionService.ts`, `services/aiBudgetReservations.ts` | own top-level transaction |
| `services/accounting/*` (connection, mapping, invoice push, payment pull, tenant selection) | short contexts of their own, no request context |
| `services/aiModels/connections`, `services/catalogService.ts`, contract adoption, contact import, custom field value import, flow webhook ingest, Stripe, portal domain verification, script fleet dispatch, alert verdicts, topology monitoring scheduler, backup checkpoint cleanup, trust page keys | isolated, or a worker or command line path |

### Left

| File | Why |
|---|---|
| `services/configurationPolicy.ts` deleteConfigPolicy (`DELETE /configuration-policies/:id`) | do not touch. A read before the delete answers the normal case; a child added between the two still ends in a 500. Needs `withDbTransactionIfHeld` around the delete, then remove its entry in the contract test. |
| `routes/configurationPolicies/featureLinks.ts`, `routes/monitorDefinitions.ts`, `services/aiToolsMonitors.ts` | the check comes from a deferred trigger at commit, which a savepoint does not catch; a read before answers |
| `services/assetPlacement` reconcilePlacementOnLink, `services/actionIntents/intentService` (Wisp race) | the caller must undo everything, by design |
| `routes/userMembers/invite.ts`, `services/contractService.ts`, `services/timeEntryService.ts` | do not touch; read only |

### Contract test

`src/__tests__/caughtQuerySavepoint.contract.test.ts` existed but passed a catch that only throws another error, which is the shape of these faults. It now sees that shape, a check behind a function of the same file, and writes of a repository module. On the old source it finds 12 places in 6 of the repaired files. It follows no calls into other files, so the agent, contact, service catalog and platform model cases are held by the database suite only. Places left are in its `ALLOWLIST` with a reason.

## Review

Review run: in-session reviewer subagent. Nothing severe; two medium and four low findings. The type check later found that the per-agent runs list did not send `startedAt`: fixed, with a test.

- `deleteConfigPolicy` still has the fault: left, see above (do not touch); its entry says so.
- Other ticketing tabs do not ask: left, not named in the brief.
- A false "unsaved" on three organization cards after typing a space: fixed, with a test on the branding card.
- "Already decided" for a request that expired: text changed in 8 languages.
- A step-up checkbox ticked and unticked stayed unsaved: fixed, with a test.
- One inaccurate reason in the contract test: fixed.

## Checks

| Check | Result |
|---|---|
| New database suite `caughtQueryNameTaken` | 12 passed |
| Database suites of the changed services and routes | 594 passed (57 files), 560 passed (Parts 2 and 3) |
| API unit suites of the changed services and routes | all pass; the runs hold 4,195 (Parts 2 and 3) and 3,996 tests (Part 1) |
| Contract tests (`cd apps/api && npx vitest run contract`) | 9,496 passed, 3 skipped |
| Web: `src/components/settings` | 4,141 tests; 3 failed at first, fixed and run again |
| Web: `approvals`, `ai`, `aiAgents`, `layout`, `src/lib`, `src/locales`, `ai-risk`, `fleet`, `integrations` | 9,229 tests; 2 failed at first, fixed and run again |
| Web: other folders with changed components | 7,875 passed |
| Web, after the merge of `main`: `ai`, `layout`, `billing`, `lib/__tests__`, `locales`, catalog settings | 5,707 tests; 1 failed at first (a new rule from `main`), fixed and run again |
| `node --test .github/scripts/*.test.mjs` | 1,652 passed |
| `pnpm pre-pr` | 59 passed, 2 failed: one lint line and the API type check. Both are repaired and were run again one by one, the next lines |
| Lint of the changed API files | clean |
| Type check: web, docs, shared; API source | 0 errors |
| Type check: API tests | the 26 changed files have 0 errors; the whole test project ran out of memory here and is left to CI |

## Seen red

- New database suite: all 12 cases failed on the old source: a 500 in place of the expected 409 or 400.
- Contract test finder on the old source: 12 places in 6 files.
- API unit tests on the old source: 23 failed of 1,347. Web tests on the old source: 187 failed of 3,131 (some of them because a new part is missing, not one assertion each).

## Refused calls

None.

## Not verified

- Nothing was opened in a browser. The 390 px layout, the focus and the Escape behaviour are checked in jsdom, contrast by calculation.
- The whole API unit suite, the whole web suite and the other database suites: left to CI.
- Translations were not read by native speakers.
- The Back-button repair of the shared guard on `fix/patches-and-policy-page-details` was not run together with this branch.

## Decisions for the owner

1. Conflicts now show the server's specific sentence, which is English in every language. The alternative is a code and a translation for each.
2. Should `PATCH /orgs/partners/me` merge the blocks it replaces? Two administrators who edit the same block at once still overwrite each other.
3. Should the approvals API carry who decided, and tell "decided" from "expired"? Then the page can say both.
4. The redaction of arguments is in the shared answer, so it also applies to the mobile app.
5. Escape on a new API key that was not copied asks first.
6. System/Custom and "MFA required" on Roles are neutral now; only states have a colour.
7. Translate the 431 tool descriptions on `/ai-risk`?
8. Give the other ticketing tabs the same question before typed changes are lost?
9. A new monitor or automation opened directly shows the owner choice but still starts on "organization".
10. `BackupProvidersIntegration` and `ConnectedAppsList` have failed reads without Retry; not in the brief, left.
11. The partner invite window still closes on Escape without asking; not in the brief, left.

## Private notes for the orchestrator

- One private note for the orchestrator: look at `apps/api/src/services/approvals/decideApprovalRequest.ts`.
- One private note for the orchestrator: look at the Outlook add-in bindings routes in `apps/api/src/routes`.
