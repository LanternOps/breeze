# Integration cards: a failed read is not "not connected", a move asks first

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | Integrations, Huntress | T1 a move asks first | fixed | Also the Unmap button. |
| 2 | Integrations, SentinelOne | T1 a move asks first | fixed | |
| 3 | Integrations, Pax8 | T1 a move asks first | fixed | Also an accepted suggestion, when the company was mapped meanwhile. |
| 4 | Integrations, Backup | T1 asks before it unmaps | was fixed already | `BackupProviderCustomerMapping.tsx`, `onSelect` and the dialog `backup-remap-confirm`; texts `backupProviders.remapConfirm.*`. |
| 5 | Software, Huntress package | T3 the count of mapped organizations | fixed | Counts different `mappedOrgId` of `GET /huntress/organizations`. |
| 6 | Integrations, Huntress | T4 failed read is not "no connection" | fixed | |
| 7 | Integrations, SentinelOne | T4 the same | fixed | |
| 8 | Integrations, Pax8 | T4 the same | fixed | |
| 9 | Integrations, accounting (QuickBooks, Xero) | T4 the same | fixed | |
| 10 | Integrations, UniFi | T4 the same | fixed | Retry mounts the panel again; see "Lines in files that were not mine". |
| 11 | Integrations, EDR providers | T4 Retry is missing | fixed | The Add button waits for a successful read. |
| 12 | Integrations, Backup providers | T4 Retry is missing | left | `BackupProvidersIntegration.tsx` was not mine; lines below. |
| 13 | Integrations, the five cards of T4 | T4 one name, "Not connected" | fixed | Key `connectionCard.notConnected`. |
| 14 | Integrations, Google Workspace, M365 and the Backup connection card | T4 one name, "Not connected" | left | Not mine; they still say `common:states.inactive`. |
| 15 | Integrations, Huntress | T8a numbers for all organizations, and said so | fixed | |
| 16 | Integrations, Huntress, SentinelOne and Pax8 | T8b a read never empties typed fields | fixed | In Pax8 the name was overwritten after a sync. |
| 17 | Integrations, Huntress | T8c the card does not ask for what the scope cannot have | fixed | |
| 18 | Software, Huntress package | T11 the link opens the Huntress tab | fixed | `/integrations#huntress`, in `useEdrReadiness.ts` and `BuiltinPackageDetail.tsx`. |
| 19 | Webhooks | T19 the name is a button | fixed | The row may still be clicked. |

## Each point

- **T1** closed: Huntress, SentinelOne and Pax8 ask, and Backup already did.
- **T3** closed.
- **T4** open: `BackupProvidersIntegration.tsx` has no Retry and still offers Add after a failed read, and Google Workspace, M365 and the Backup connection card still say "Inactive".
- **T8** closed.
- **T11** open: only the Huntress link belonged to this package.
- **T19** open: only the name in the webhook list belonged to this package.

## Pull request

None opened, as asked. Branch `fix/integration-cards-true`, pushed. It starts at commit `2735144796` of `fix/shared-parts-joined-16`. That branch has one newer commit since; it merges without a conflict and touches none of these components. It was not merged in.

## What was asked and where it stands

All points of the brief inside "Yours" are done, test first. Left are the files that were not mine.

## Deviations

- **New file** `components/integrations/useMappingMove.tsx`: one hook for the question, used by all three cards. It was not in "Yours", but it is new.
- **An expected organization cannot be sent.** The three routes that change one mapping take none. The cards therefore read the list again right before they send, as `EdrTenantMapping` does. A change in the moment between this read and the request is still not seen.
- **`handleSave` and `handleSync` in `HuntressIntegration.tsx` do not use `runAction`.** They did not before, and changes in this file were to stay small because of the open contribution. Mapping and disconnecting do use it.
- **SentinelOne link** in `useEdrReadiness.ts` stays `/integrations`, because the brief named only Huntress.
- **Docs:** two pages said that the connection fields show only with "All orgs" selected. Partner users see them whatever is selected, so those sentences were corrected too.

## Lines in files that were not mine

`components/integrations/BackupProvidersIntegration.tsx`, for T4:

```tsx
// around the Add button
{canManage && !loading && !loadError && ( /* button backup-providers-add */ )}

// in place of the box backup-providers-error, inside a <StateRegion label={t("backupProviders.title")}>
{loadError && (connections.length > 0
  ? <ReadFailed variant="warning" message={loadError} onRetry={load} testId="backup-providers-error" />
  : <ErrorState title={loadError} onRetry={() => { setLoading(true); void load(); }} testId="backup-providers-error" />)}
```

Check the names of the permission flag and of the title key there; the lines were not compiled.

`components/integrations/unifi/useUnifiIntegration.ts`: add `load,` to the returned object. Then Retry in `UnifiIntegration.tsx` can call `load()`, and need not mount the panel again.

`GoogleWorkspaceIntegration.tsx:273`, `M365Integration.tsx:322`, `BackupProviderConnectionCard.tsx:57`: `t("connectionCard.notConnected")` in place of `t("common:states.inactive")`. In the Backup card check first whether it means a connection that was switched off; then "Inactive" is right.

API, for T1: an optional `expectedOrgId` on `POST /huntress/organizations/map`, `POST /s1/organizations/map` and `POST /pax8/companies/map`, answered with 409 when the mapping is another one. The bulk route of Pax8 already has it.

## Check in the browser

1. Partner user, Huntress connected, one organization mapped. Open `/integrations#huntress` and choose another organization in its row. The question names both, and the field keeps the old one until you confirm.
2. The same row: click **Unmap**. It asks. Cancel, and nothing changed.
3. A row without a mapping: choose an organization. It saves at once, with a toast.
4. Repeat 1 and 3 in SentinelOne (a site) and Pax8 (a company).
5. Two browsers: open the question in one, move the same row in the other, then confirm in the first. It asks again with the present organization.
6. Block `GET /huntress/integration` in the browser's developer tools and reload. An error with **Retry**, no form, no "Not connected". Unblock and press Retry. Repeat for SentinelOne, Pax8, QuickBooks, UniFi and EDR providers.
7. Huntress: type into the API key field and choose another organization in the header. The key stays, and the Coverage card says "Numbers for all organizations".
8. Organization user without the right to read devices: open the Huntress card. No error about numbers.
9. Software, Huntress package, with the account key missing: the link opens the Huntress tab.
10. Webhooks: reach a name with the Tab key and open it with Enter.
11. Steps 1 and 6 at 390, 1024 and 1280 px.

## What next waves must know

- Use `useMappingMove` for any further "vendor thing to Breeze organization" field. It needs `read`, which reads the list again and returns it, and `send`.
- `connectionCard.*` holds the texts that all cards share.
- A mock that answers `/huntress/integration` for the software page must also answer `/huntress/organizations`.
- `tsc --noEmit` on `apps/web` ran out of memory with a 6 GB heap. `astro check` passed with 12 GB.

## Decisions for the owner

1. **Expected organization in the API.** Recommendation: add it to the three routes. Until then a small gap stays between the read and the change.
2. **Huntress save and sync through `runAction`.** Recommendation: yes, after the open contribution to this file has landed.

## Release note

Changing or removing the organization of a Huntress organization, a SentinelOne site or a Pax8 company now asks first and says what happens to its data. When an integration cannot be read, its card says so and offers Retry, or says that you have no access, and no longer looks as if nothing were connected.

## Pull request text

Title: `fix(web): integration cards ask before a mapping moves and tell a failed read from no connection`

~~~markdown
## Summary

- Huntress, SentinelOne and Pax8: changing or removing an existing mapping asks first. The question names the organizations and says what happens to the data. The list is read again before anything is sent.
- Huntress, SentinelOne, Pax8, accounting, UniFi and EDR providers: a failed read shows an error with Retry, and nothing to connect. A refused read (403) shows "no access" without Retry; UniFi still shows its error with Retry there. A connection that is not there is called "Not connected" on the five connection cards.
- Huntress: the partner card counts all organizations and says so, recent incidents name their organization, and later reads keep what was typed. A saved account key leaves its field. The software page counts mapped organizations and links to the Huntress tab.
- Accounting: the list of providers can be read again with Retry.
- Pax8 and EDR providers: the connection test is off while typed credentials are not saved, and says why.
- Webhooks: the name in the list is a button.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the integration cards

## Type of Change

- [x] Bug fix
- [ ] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling
- [ ] Other

## Testing

- [x] Existing tests pass (scoped; counts below)
- [x] Added new tests
- [ ] Manual testing

Evidence:

- `npx vitest run` over 547 of 3,483 web test files (the changed component folders, `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, and every test that reads source from disk): 545 files and 9,905 tests passed, 2 files with 1 failing test each. Both were caused by this change and are fixed.
- After the last code change: 279 files (`src/components/integrations`, `src/lib/i18n`, `src/locales`, and every test that reads source from disk), 6,127 tests passed, 1 todo, 0 failed.
- `pnpm pre-pr`, after the last code change: 68 passed, 0 failed, 0 skipped. It holds eslint and the typechecks of api, docs, web (`astro check`) and shared.

**Not verified:** no browser was used, so layout at 390, 1024 and 1280 px and focus were not checked by eye. No Playwright spec was run. No real vendor account was used. The translations were not read by native speakers.

**Left to CI:** the rest of the web suite, the API and integration suites.

## UI coherence

- **Page type:** settings cards on the Integrations page, and the webhook list. No page, table, filter or tab strip is added.
- **Shared parts:** `StateRegion`, `LoadErrorState`, `ErrorState`, `ReadFailed`, `ConfirmDialog`.
- **Hand-written tables, overlays, tab strips, search boxes and formatters added:** 0.
- **Nouns:** "Huntress organization", "SentinelOne site", "Pax8 company" and "organization", as before.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] UI coherence statement: see above

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mhz3XKmTAL8YLZeEDB
~~~

## Review

Review run: in-session reviewer subagent. It reported ten findings. Nine were fixed or already corrected:

1. A mapping changed by a colleague could be overwritten: the list is now read again before sending.
2. UniFi still said "Connected" after a disconnect whose read failed.
3. A typed Pax8 name was overwritten after a sync.
4. "Nothing has been sent" could be untrue: the sentence was removed.
5. Pax8 said nothing when the organizations to choose from could not be read.
6. Organization users saw "couldn't verify setup" for Huntress.
7. Older numbers could replace newer ones in Huntress and SentinelOne.
8. SentinelOne numbers that could not be read were only logged.
10. Tests for a failed read after a disconnect and for a late answer were missing.

Number 9, Huntress save and sync without `runAction`, was left; see "Deviations". The fixes after the review were not reviewed a second time.

## Checks

- `npx vitest run` over 547 of 3,483 web test files (the changed component folders, `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, and every test that reads source from disk): 545 files and 9,905 tests passed, 2 files with 1 failing test each. Both were caused by this change and are fixed.
- After that fix: `src/locales`, `src/lib/i18n` and the new card tests, 57 files and 1,211 tests, all passed. `src/components/integrations`: 63 files and 1,278 tests, all passed.
- `pnpm pre-pr`, after the last code change: 68 passed, 0 failed, 0 skipped. It holds eslint and the typechecks of api, docs, web (`astro check`) and shared.
- Docs: `edr-integrations.mdx` and `distributor-integrations.mdx` were searched and changed.

## Seen red

- Huntress count and link, webhook name button: 7 tests failed before the change.
- Cards: 46 of the first 50 tests in `integrationCards.test.tsx` failed before the change. For example: no question was asked, no Retry was there, and the form to connect was offered. Four passed before too: a first mapping without a question (SentinelOne, Pax8), a failed Pax8 company list, and incidents for an organization user.
- After the review: 15 more tests failed first. Among them: the mapping was overwritten, and the typed Pax8 name was lost.

## Refused calls

None.

## Not verified

- No browser was used: layout at 390, 1024 and 1280 px, focus and the look of the question are not checked by eye.
- No Playwright spec was run. None uses these controls; the folder `e2e-tests` was searched for the three vendors.
- No real Huntress, SentinelOne, Pax8, QuickBooks, Xero or UniFi account was used. What a move does to existing data was read in the API code.
- Translations were written here and not read by native speakers.

## Round 2

The pull request text and the release note above are already the corrected ones.

| point | page | what changed |
|---|---|---|
| 1 | Integrations, Huntress | Numbers that could not be read are said with `ReadFailed` and Retry. With nothing shown yet, the text is "The numbers and incidents of Huntress could not be loaded."; the text about data "below" comes only when some is shown. A refused read of the numbers shows no error. |
| 2 | Integrations, Huntress | Each recent incident names its organization with `RowOrganization`, for partner users with more than one organization. |
| 3 | Integrations, Huntress | The account key leaves its field after a successful save. After a refused save it stays. |
| 4 | Integrations, Pax8 | A successful save clears `loadError`. A read that started before the save can no longer set it again with a failed answer. |
| 5 | Integrations, Huntress | Disconnecting ends the watch for a running sync, also when a colleague had already disconnected (404). |
| 6 | Integrations, accounting | The failed list of providers has Retry, in a `StateRegion` with a loading line. The text no longer says to refresh the page. |
| 7 | Integrations, Pax8 and EDR providers | "Test" is off while a client ID, client secret, EDR credential or access URL is typed and not saved. The reason stands beside it. A typed Pax8 webhook secret does not switch it off, because the test does not use it. |

All seven points: **closed**.

**Also changed**

- EDR providers showed Retry for a refused read. It now shows "no access" like the other cards, so that the sentence is true there.
- UniFi still shows Retry for a refused read. `unifi/useUnifiIntegration.ts` was not mine, and it gives the card only a text. Line to add in its `fetchStatus`: `throw Object.assign(new HttpError(res.status, res.statusText), { body: json })`. `loadError` then needs a part for the read, apart from the messages of the actions.
- The list of accounting providers shows Retry for a refused read too. `fetchAccountingProviders()` in `lib/accountingProviders.ts` answers only `null`, whatever the status. A person without `accounting:read` does not get that far: the page shows "no access" before.
- Docs: `distributor-integrations.mdx` and `edr-provider-framework.mdx` say when the test is off.

**Files outside the first list:** `IntegrationsPage.tsx` (point 6), `EdrProviderConnectionCard.tsx` (point 7), and the two docs pages.

**Seen red:** 15 new tests failed before their fix.

- 1: three (no Retry the first time, none with some numbers shown, an error for refused numbers).
- 2: one (no organization in the rows).
- 3: one (the key stayed in the field).
- 4: one (the notice stayed after the save).
- 5: two (the card still spoke of the sync, disconnected here and by a colleague).
- 6: two (no Retry after the first failure and after a second one).
- 7: four (the test stayed on: Pax8 client ID and secret, EDR credential and address).
- Refused read, EDR providers: one (Retry instead of "no access").

One older test was adapted: `HuntressIntegration.test.tsx` expected the text about data "below" on a first failure.

**Checks**

- After the last code change: 279 files (`src/components/integrations`, `src/lib/i18n`, `src/locales`, and every test that reads source from disk), 6,127 tests passed, 1 todo, 0 failed.
- `pnpm pre-pr`, after the last code change: 68 passed, 0 failed, 0 skipped. It holds eslint and the typechecks of api, docs, web (`astro check`) and shared.
- No browser was used and no second review was run.

**Corrected sentences for the pull request text**

- Huntress, SentinelOne, Pax8, accounting, UniFi and EDR providers: a failed read shows an error with Retry, and nothing to connect. A refused read (403) shows "no access" without Retry; UniFi still shows its error with Retry there. A connection that is not there is called "Not connected" on the five connection cards.
- Huntress: the partner card counts all organizations and says so, recent incidents name their organization, and later reads keep what was typed. A saved account key leaves its field. The software page counts mapped organizations and links to the Huntress tab.
- Accounting: the list of providers can be read again with Retry.
- Pax8 and EDR providers: the connection test is off while typed credentials are not saved, and says why.

The list "Not shipped: …" is gone, with "Shipped: …" before it.

**Corrected release note**

Changing or removing the organization of a Huntress organization, a SentinelOne site or a Pax8 company now asks first and says what happens to its data. When an integration cannot be read, its card says so and offers Retry, or says that you have no access, and no longer looks as if nothing were connected.

**The sentence about users of an organization** ("Organization users see whether Huntress is ready") was not in the pull request text or the release note. It stands in the message of commit `43cd04e9b5` on the work branch, which is pushed and was not rewritten. Leave it out of the squash message.
