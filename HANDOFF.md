# Handoff: merge round for `fix/sso-settings-and-overlays`

- Merged: exactly `e493b4dfb0f8a3d0cc53ae22c9eff638d14ed36c` (`fix/account-pages-and-settings-lists`), as a merge commit on top of `b966b7ed68`.
- New head: `4f0c8e3b3cecd0f12cc1d53092c809ed3326f555` (merge commit `4a9610ff74`, then one small fix of a text key).
- No comment on the pull request, no pull request, issue or comment was read. `origin/main` was not merged on its own.

## To decide first

**One review point of round 2 is gone with the approval devices section.** Point 1 of the task takes the other branch's `ApproverDevicesSection.tsx` and its test. That version passes no `onUnauthorized` to `runAction` when a device is revoked, so a 401 there is silent again, and the two tests for a failed revoke and for the 401 went with my version. I did not add them back, because the task says to take that version. To restore: import `navigateTo` and add `onUnauthorized: () => void navigateTo('/login', { replace: true })` in `handleRevokeConfirm`, with the two tests from `b966b7ed68`. Recommended, as a small change on either branch.

## Conflicts and how each was solved

Twelve files conflicted.

| file | solution |
|---|---|
| `components/integrations/EdrTenantMapping.tsx` | the other branch's version, with one change: the message has a second text for unmapping (see below) |
| `components/integrations/EdrTenantMapping.test.tsx` | the other branch's version, plus my assertions for the facts in the question, adapted to the new texts |
| `components/settings/ApproverDevicesSection.tsx` | the other branch's version, unchanged |
| `lib/__tests__/baselines/no-fixed-inset-overlay.txt` | `components/settings/SsoProvidersPage.tsx` removed: only one side still had it |
| `integrations.json` in all 8 languages | the other branch's keys `tenantRemap*`; my group `edrProviders.remap` (6 keys) removed; texts below |

Without a conflict, but handled by hand:

| file | what |
|---|---|
| `components/settings/ApproverDevicesSection.test.tsx` | merged by git without a conflict; replaced by the other branch's version, as asked |
| `settings.json` in all 8 languages | both sides had added `approverDevicesSection.unnamedDevice`, and git kept it twice in each file, with the same text. One was removed |
| all lists in `lib/__tests__/baselines` and `humanizedKeyBaseline.json` | compared with both sides: no entry is left that only one side has |

## The texts of the question

The other branch has one text for moving and unmapping. It says that everything is synced again, which is not so after an unmapping. So `tenantRemapConfirm` is for moving, and a new key `tenantUnmapConfirm` next to it is for unmapping. Title, button and "was changed meanwhile" are the other branch's, unchanged.

Checked against the server code (`apps/api/src`):

| half sentence | true? | where |
|---|---|---|
| the synced endpoints are removed from the former customer | yes | `services/edrProviders/mapping.ts`, `remapEdrTenant`: deletes the tenant's `edr_endpoints` |
| its detections stay there as detached history | yes | same function: sets `detachedAt`, leaves `org_id` |
| endpoints and detections are synced again under the new one | **only recent detections** | `routes/edr/tenants.ts` queues both syncs and the cursor is reset, but both adapters then read only their first-sync window of 30 days. The text says "Endpoints and recent detections" |
| unmapping deletes the installer data stored for the tenant | yes, only for unmapping | `routes/edr/tenants.ts` calls `clearTenantInstallerMaterial` when `orgId` is null; moving keeps it, and a test holds that the question for moving does not name it |
| nothing is assigned until it is mapped again | yes | an unmapping is stored as `manual_unmapped`, which automatic mapping skips; the sync stores no endpoints and fetches no detections for a tenant without an organization |
| a new sync brings back only what this provider offers | yes | `capabilities.installer` is `none` for Emsisoft, so there is no installer data to bring back there |

The two extended tests failed before the texts were written, each at the first missing fact.

## Keys

Removed from all 8 files: `edrProviders.remap.moveTitle`, `moveMessage`, `moveConfirm`, `unmapTitle`, `unmapMessage`, `unmapConfirm`. Every other key this branch adds is used (16 of them through a key built from a state, marked as such in the code). All 8 files have the same keys.

## Checks

| check | result |
|---|---|
| `vitest run src/components/settings` | 281 files, 4797 tests passed (run on the merge commit; the fix after it touches only `EdrTenantMapping.tsx`) |
| `vitest run src/components/integrations src/components/shared src/lib/__tests__ src/lib/i18n src/locales` | 264 files, 4451 tests passed, 1 todo. The first run had 1 failure (`keyUsage.test.ts`: my text key was chosen inside `t()`); fixed, then run again completely |
| `pnpm pre-pr` | 62 passed, 0 failed, 0 skipped; contains lint and `astro check` of the web app |

Not verified: nothing was looked at in a browser in this round, nothing ran against a real API, and Playwright specs were not run. Nobody has reviewed the merge. The new texts in the seven other languages were not read by a native speaker.

## Diff of this branch against the merged commit

`git diff --name-status e493b4dfb0 4f0c8e3b3c`. The six files under `docs/superpowers` come from `main`: this branch had merged a newer `main` than the other one.

```
M	apps/docs/src/content/docs/reference/sso.mdx
M	apps/web/src/components/integrations/EdrTenantMapping.test.tsx
M	apps/web/src/components/integrations/EdrTenantMapping.tsx
M	apps/web/src/components/integrations/GoogleWorkspaceIntegration.tsx
M	apps/web/src/components/integrations/HuntressIntegration.tsx
M	apps/web/src/components/integrations/M365Integration.tsx
M	apps/web/src/components/integrations/Pax8Integration.tsx
M	apps/web/src/components/integrations/SecurityIntegration.tsx
A	apps/web/src/components/integrations/integrationTexts.test.tsx
M	apps/web/src/components/integrations/unifi/ControllersCard.tsx
M	apps/web/src/components/integrations/unifi/SyncHistoryCard.tsx
M	apps/web/src/components/integrations/unifi/TelemetryCollectorsCard.tsx
M	apps/web/src/components/settings/CatalogItemEditorDrawer.test.tsx
M	apps/web/src/components/settings/CatalogItemEditorDrawer.tsx
M	apps/web/src/components/settings/SsoCallbackAddressPanel.tsx
A	apps/web/src/components/settings/SsoLockoutDialog.tsx
M	apps/web/src/components/settings/SsoProviderForm.test.tsx
M	apps/web/src/components/settings/SsoProviderForm.tsx
M	apps/web/src/components/settings/SsoProviderList.tsx
A	apps/web/src/components/settings/SsoProvidersPage.review.test.tsx
A	apps/web/src/components/settings/SsoProvidersPage.states.test.tsx
M	apps/web/src/components/settings/SsoProvidersPage.test.tsx
M	apps/web/src/components/settings/SsoProvidersPage.tsx
A	apps/web/src/components/settings/SsoTestResult.tsx
A	apps/web/src/components/settings/settingsPageHeaders.test.ts
A	apps/web/src/components/settings/ssoProviderValues.ts
M	apps/web/src/lib/__tests__/baselines/no-fixed-inset-overlay.txt
M	apps/web/src/lib/__tests__/baselines/no-locale-date-time.txt
A	apps/web/src/lib/ticketResponseTemplatesApi.test.ts
M	apps/web/src/lib/ticketResponseTemplatesApi.ts
M	apps/web/src/locales/de-DE/integrations.json
M	apps/web/src/locales/de-DE/settings.json
M	apps/web/src/locales/en/integrations.json
M	apps/web/src/locales/en/settings.json
M	apps/web/src/locales/es-419/integrations.json
M	apps/web/src/locales/es-419/settings.json
M	apps/web/src/locales/fr-CA/integrations.json
M	apps/web/src/locales/fr-CA/settings.json
M	apps/web/src/locales/fr-FR/integrations.json
M	apps/web/src/locales/fr-FR/settings.json
M	apps/web/src/locales/humanizedKeyBaseline.json
M	apps/web/src/locales/it-IT/integrations.json
M	apps/web/src/locales/it-IT/settings.json
M	apps/web/src/locales/pt-BR/integrations.json
M	apps/web/src/locales/pt-BR/settings.json
M	apps/web/src/locales/tr-TR/integrations.json
M	apps/web/src/locales/tr-TR/settings.json
A	docs/superpowers/plans/2026-12-28-device-questions-on-devices-list-design.md
A	docs/superpowers/plans/2026-12-28-one-network-asset-list-design.md
A	docs/superpowers/plans/2026-12-28-open-threats-in-one-place.md
A	docs/superpowers/specs/2026-12-28-device-questions-on-devices-list-design.md
A	docs/superpowers/specs/2026-12-28-one-network-asset-list-design.md
A	docs/superpowers/specs/2026-12-28-open-threats-in-one-place-design.md
```

## Pull request text

Title: `fix(web): honest single sign-on settings, shared dialogs and headers on settings pages`

```markdown
Refs #15009, #14905

## What changes

**Single sign-on (`/settings/sso`)**
- With all organizations selected the page says that customers' own providers are not listed.
- A partner-wide provider offers no automatic account creation and no default role, and says that people are invited.
- Test Connection keeps the form and what was typed. The result names the saved issuer, says what was not tried, and warns when the document names another issuer.
- An edit sends only changed fields. Saving the default role again, which renews the administrator behind it, is a checkbox of its own.
- Outcomes name their provider; a form whose organization disappears stays readable and cannot be saved.
- The stored default role is always in the list. One that the server refuses is reported with its effect on sign-in.
- Shared `Dialog`, `ConfirmDialog` and `PageHeader`; a changed form asks before it closes; after a switch of the organization, late answers are dropped.

**Other settings pages**
- `/integrations`: the question before an EDR tenant is moved or unmapped names what happens to its endpoints, detections and installer data; load failures and stored states on the cards are translated.
- Flow limits and connected apps use `PageHeader`; a test keeps hand-written titles out of the settings pages.
- Catalog item drawer and canned responses: messages in the reader's language.

One commit per page, plus one for the findings of each review round. The account pages and settings lists branch is merged in; it lands first. The dialog for the EDR tenant and the approval devices section come from there.

Settings rule 9: no setting is added, moved or removed. Home, level and resolver of each stay; places before and after are the same.

## Evidence

| check | result |
|---|---|
| `vitest run src/components/settings` | 281 files, 4797 tests passed |
| `vitest run src/components/integrations src/components/shared src/lib/__tests__ src/lib/i18n src/locales` | 264 files, 4451 tests passed, 1 todo |
| `pnpm pre-pr`, complete, after the last code change | 62 passed, 0 failed, 0 skipped (with ESLint and `astro check` of the web app and the type check of the docs) |
| docs search for renamed controls | no control was renamed that the docs name; `reference/sso.mdx` now says what a partner provider's form does not offer |

Review run: in-session reviewer subagent; six findings, all fixed with a test. An independent review followed; nine points, all fixed. The merge took the other branch's approval devices section, so the one point about that section (a revoke that is answered with 401 leads to the sign-in page) is not part of this branch any more. The merge itself was not reviewed.

## Not verified

- No run against a real API or identity provider. `/settings/sso` was looked at in Chromium with made-up answers at 390, 1024 and 1280 px.
- Playwright specs were not run; none uses a changed control.
- Complete API and web unit suites and the integration suites are left to CI.

## Left

- `RmmCustomFieldImport` keeps its own window: closing it safely needs signals from both import steps.
- Providers of all customers in one list need an API answer.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbusJvV5TU2TSKsDRXgz
```
