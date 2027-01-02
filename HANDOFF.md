# The words of a failure: handoff

Branch: `fix/the-words-of-a-failure`, from `origin/fix/shared-parts-joined-66` (03bcaa633d). One commit for each point. No pull request was opened.

| Point | State | Note |
|---|---|---|
| 1. Technical text is shown | **fixed now** | `friendlyFetchError`, `useListData` and the reads of about 35 files; a guard test with a list that can only get shorter |
| 2. English in German | **fixed now** for the files that are free | my look found 15 sentences, not 17; 10 are repaired, lines for 5 in files of others are below |
| 3. "API unavailable" | **fixed now** | key `common:layout.sidebar.apiUnavailable`, 8 languages |
| 4. The server's sentence after a 403 | **fixed now** | in `useListData`, so `ObjectList.tsx` and `ListStates.tsx` need no change |
| 5. Parts that load for ever | **fixed now** | the three files, with `withRequestLimit` |

Fixed already, nothing changed: the e-mail preferences (`W/settings/EmailNotificationSettings.tsx` keeps a flag and makes the sentence when it draws) and `W/settings/OrgEventLogSettings.tsx` (has a filter of its own).

## What a page does now

The state holds the error itself. The sentence is made when it is drawn: `friendlyFetchError(failure, t('…the sentence of this page'))`. The second argument is new and optional: the page's own sentence, for a failure that nothing better is known about. A time limit, a lost connection, an answer that is not JSON, an ended session, a 403 and a 429 have a sentence each in all languages.

## Deviations

1. `friendlyFetchError(new HttpError(404, 'Not Found'))` said "404 Not Found". It says the page's sentence now, or "An unexpected error occurred." One row of `utils.test.ts` was changed for that.
2. Point 4 is solved one step earlier than the brief says. A list gets the server's sentence from `loadErrorFromStatus` through `useListData`; there it is left out, and the sentence of `errors:<code>` is taken if there is one. This needed one added field, `code`, on `LoadError` (`W/shared/states/loadError.ts`, only for a 403). `W/admin/MonitorConversionAdmin.tsx` passed a sentence of its own in such an error and was adapted (found by the reviewer).
3. Point 2: `W/shared/Toast.tsx` has one added optional field, `messageNow`: a function that makes the message again at each drawing. Four toasts of reads use it.
4. The Flows list says the general words of a list ("The list could not be loaded", "The list took too long to load") and not "Could not load flows.": a sentence given by a source keeps its language. Two tests were adapted.
5. `W/settings/ApiKeyList.tsx` and `W/admin/PatchAdvisoriesAdmin.tsx` do the same. The key `settings:apiKeysPage.failedToFetchAPIKeys` is not used any more; it was left in the files.
6. The list of the guard has a number for each file, not only the path, so an old file cannot take a second place either.

## Left, and why

- **Presses** in the changed files (they still show `err.message`) are in the guard's list: the brief asks for reads only.
- **The limit of about 40 files**: eight files of `W/topology/` (`TopologyDiagnosticsPanel`, `TopologyConfiguration`, `RecentChangesPanel`, `ImpactPanel`, `LinkHealthPanel`, `TopologyInspector`, `MonitoringPolicyPanel`, `InterfaceTelemetrySettings`) and the other files in the list.
- **Read helpers that put the server's sentence, or a text such as "Request failed (500)", into an error**: `W/automations/conversion/conversionApi.ts`, `L/lib/api/serviceDeliverables.ts`, `W/topology/topologyApi.ts`, `W/configurationPolicies/appliesTo/appliesToApi.ts`, `W/monitoring/conversion/conversionApi.ts`, and `body.error` in `W/devices/deployKeys/DeployKeysPanel.tsx`, `W/discovery/DiscoveryPage.tsx`, `W/admin/{OrgConnectedAppsPage,UserDevicesPage}.tsx`, `W/settings/ConnectedAppsList.tsx`. Presses use the same helpers and need the text, so this is larger than the point. The guard cannot see it.
- `W/admin/ThirdPartyCatalog.tsx` stores its sentence translated; three tests ask for exactly that sentence.

## Checks

- **Web tests of every changed folder, with `src/lib`, `src/locales` and `src/hooks`**: 2,345 of 3,877 test files, in 8 parts. 2,341 files were green at once. The other four:
  - `keyUsage.test.ts`: a real fault of this work, repaired.
  - `topologyErrors.test.ts`: the test rejected with a bare string, which now counts as a sentence of the app. It rejects with an object now.
  - `controls-have-names.test.ts`: over its 20 seconds in the full run; green alone, in a run of 7 files.
  - `MonitorsListPage.filterBar.test.tsx`, "on the phone cards: focus goes to the next card": failed once in the full run, then green in 10 of 10 runs, 6 of them two at a time. I take it for the load of the machine; I did not prove that.
- **Web tests elsewhere that read the source from disk**: 69 of 69 files, 1,131 tests, green.
- **`npx astro check`**: 0 errors, 0 warnings in 7,447 files, before the review round; after it the type check of `@breeze/web` in `pnpm pre-pr` was green.
- **`pnpm pre-pr`**: 80 passed, 1 failed. The failure is `golangci-lint`: the header `pcap.h` is not installed on this machine. No Go file was changed.
- API, contract and integration tests: not run, nothing in the API was changed.
- **Review**: one reviewer, one round. Repaired: a lost sentence in `MonitorConversionAdmin`, the English text of `ListFetchError`, and three sentences that were stored translated. The rest is under "Left, and why".

### Measured in the browser

Built app, German, 68 pages, every read of a page fails at once; then the same without the page's own record.

| Failure | Before | After |
|---|---|---|
| 200 with `<!doctype html>` | `Unexpected token '<'` on 14 pages | on 4: `/devices/groups`, `/integrations#webhooks`, `/settings/users`, `/profile` (all held by others) |
| 500 | English sentences on 13 pages | on 5: `/devices/groups`, `/integrations#webhooks`, `/software-inventory`, `/backup`, `/settings/users` (all held by others) |
| 403 | the server's English sentence on Flows, Scripts, API keys and Catalog, among others | gone from those four |

After a 403 the server's sentence is still on `/profile`, `/settings/custom-fields`, `/settings/variables` and three tabs of the organization record (Overview, Service, Activity). They do not use the list; the brief does not name them.

The software tab of a device (held by others) still says "Failed to fetch software inventory".

"A read never answers" was **not** measured in the browser; point 5 rests on tests with a false clock.

### Seen red on the old code

Nine test files, 27 tests, run against the old sources: `utils`, `useListData`, `loadError`, `Toast`, `RolesPage`, `Sidebar.apiUnavailable`, `DeviceGroupsCard`, `StorageHealthSection`, `DeviceTimeSection`. The new rows of `DeviceHardwareInventory.loadError.test.tsx` and the two `ListFetchError` rows were not run against the old code. For the other pages the browser table is the evidence.

## To look at in a browser

1. Settings → Roles, in German, `GET /roles` answers 500 at once: "Rollen konnten nicht abgerufen werden". Same with 200 and `<!doctype html>`: the sentence about an invalid answer.
2. A device → Overview, Details and Hardware, with `/devices/:id/time-status`, `/groups` and `/hardware-health` never answering: after 30 seconds each part shows its failure with a button to try again. Where does the focus go after that button? The time and storage parts are not inside a `StateRegion`; this was left as it is.
3. Invoices, in German, `GET /orgs/organizations` answers 500 at once: the toast is German, also when it came up before the language.
4. Any list, as a person whose role may not read it: "Access denied" with the app's sentence. With `{"code":"MFA_REQUIRED"}` in the 403: the app's sentence on multi-factor sign-in.
5. The side bar at the bottom, in all 8 languages, with `/system/version` failing: does the longer text fit beside the version?

## Decisions for the owner

1. **Read helpers that put the server's sentence into an error** (see "Left"). Recommendation: a follow-up in which these helpers throw `HttpError` for reads and keep the text for presses.
2. **The server's sentence under a 500** is still shown by `ErrorState` on many pages ("Internal server error"). Recommendation: the same rule as for a 403, the app's sentence first and the server's only for a translated code.
3. **403 outside lists**: custom fields, tenant variables and the three organization tabs. Recommendation: draw `LoadErrorState`, which already leaves the server's sentence out.

## Lines for files of others

`W/` is `apps/web/src/components/`. After a change in a file of the list, lower its number in `apps/web/src/lib/__tests__/baselines/no-raw-error-text.txt` (at 0: take the line out); the test says which.

**`W/devices/DeviceGroupsPage.tsx`** (294, 366, 374, 401)
```tsx
const [failure, setError] = useState<unknown>();
const error = failure === undefined ? undefined : friendlyFetchError(failure, t("deviceGroupsPage.failedToFetchDeviceGroups"));
// 366
throwIfNotOk(response);
// 374
if (read > groupsShown.current) setError(err);
// 401: an error without a text gets the sentence of the page
if (!(await reloadGroupsQuietly())) setError(new Error());
```

**`W/webhooks/WebhooksPage.tsx`** (97, 129, 138)
```tsx
const [failure, setError] = useState<unknown>();
const error = failure === undefined ? undefined : friendlyFetchError(failure, t('longTail.webhooks.WebhooksPage.errors.fetchWebhooks'));
// 129
throwIfNotOk(response);
// 138
setError(err);
```

**`W/settings/UsersPage.tsx`** (75, 131, 141)
```tsx
const [failure, setError] = useState<unknown>();
const error = failure === undefined ? undefined : friendlyFetchError(failure, t('usersPage.errors.fetchUsers'));
// 131
throw new HttpError(response.status, response.statusText);
// 141
if (read === readRef.current && !quiet) setError(err);
```

**`W/backup/BackupDashboard.tsx`** (220, 333)
```tsx
const [failure, setError] = useState<unknown>();
const error = failure === undefined ? undefined : friendlyFetchError(failure, t('backupDashboard.overviewFailed'));
// 333
setError(err);
```

Other places in these four files that call `setError('…')` with a sentence may stay: a string is shown as it is. Imports: `friendlyFetchError` from `@/lib/utils`, `HttpError` and `throwIfNotOk` from `@/lib/httpError`.

**`W/software/titles/source.ts`** (each `message: failedToLoad()`)
```ts
message: ''   // the list says its own words, in the language of the moment
```

**`W/shared/list/ObjectList.tsx`** about 819: no line is needed (deviation 2).

**`docs/agents/ui-coherence.md`**, section 7, after the entry of `no-local-missing-value.test.ts` (about 471):
```
- no new place that shows a person the text of a caught error
  (`err instanceof Error ? err.message : …`): use `friendlyFetchError`; enforced by
  `no-raw-error-text.test.ts`, whose list holds a number for each file;
```

`apps/docs`: no page names one of the changed sentences.

## Release note

When something cannot be loaded, Breeze now says why in plain words and in your language: no answer in time, no connection, or an answer it could not read. Three parts of a device page (device groups, storage health, time sync) no longer load for ever when the server does not answer. A list you may not open says so in your language.

## Pull request text

**fix(web): a failure is said in words for a person, in their language**

Refs #14905

A failed read could show technical text ("Unexpected token '<'", "Request timed out after 30s") or stay in English on a German page, because the page stored a finished sentence at the moment of the failure.

- **Reads keep the error and make the sentence when they draw it.** `friendlyFetchError(err, failed?)` has a sentence for a time limit, a lost connection, an answer that is not JSON, an ended session, a 403 and a 429; otherwise it says the page's own sentence. About 35 files use it this way now.
- **Toasts** of a failed read can make their message again when the language arrives (`messageNow`).
- **Lists** no longer pass on the text of an error. After a 403 they show the app's sentence; the server's reason appears only when the app has a sentence for its code.
- **Device groups, storage health and time sync** end after 30 seconds when a read never answers, and offer to try again.
- **The side bar** says "API unavailable" in the person's language.
- **A guard test** counts the places that still show the text of an error, for each file. The numbers may only get smaller.

Tests: the web tests of every changed folder, every web test that reads the source, `astro check`, and a run over 68 pages of the built app in German with every read failing (500, 403, not JSON), before and after.

No migration, no change of the API, no new setting.
