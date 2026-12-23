# Handoff, round 2: software lists are complete, or say what they show

- Pull request: #15137, https://github.com/LanternOps/breeze/pull/15137
- Branch: `fix/software-lists-complete`, base `main`. Reviewed at `0355bef7eb`; new head `27c2cf58a9`.
- Round 1 is in `HANDOFF.md` on `handoff/cloud-software-lists-complete` and still holds where this file says nothing else.

## Points

1. **Removed devices in the drawer: done.** `devices/useRemovedDeviceSkip.tsx` holds the skip question; the Devices page (all its gated bulk actions) and the drawer both use it. Hint, question and request have the same number. "All matching" is as it was.
2. **The newest press opens the policy: done.** The pressed name or pencil shows that it is loading. A late answer opens, replaces or closes nothing, also the late answer to a save, a deactivation or a switch-on. A read of the policies no longer takes an open form away.
3. **"Not known" on the device page: done,** through `devices/scriptOutcomeToast.ts`, which `useScriptRun` uses too. Callers below.
4. **"Setup needed" with more pages: done.** At zero it says "No device on this page is missing its package manager. The other pages are not counted." It is silent when the server has no failed device, or when the page holds everything of the chosen status.
5. **Policies past the first 200: done.** "Name not loaded" is a button that reads the policy by its id. A 404 then says "This policy cannot be shown."; a failure is an error and opens no form; a policy that a configuration policy manages is named and not opened.
6. **Pagers: done.** They stay with the last total of the same filter, `aria-disabled` instead of `disabled`, so the pressed button keeps the focus, also on the last page. After a failure Previous works. `ListPager` does this only when it is given `busy`; its other users are unchanged.
7. **Tests: done,** see "Seen red".
8. **Message for a new package: done.** Adding a package already had a message on two of its ways, one of them in English only. All ways now say, in 8 languages, what was added and that the library shows the search for it, also when the dialog is closed before the version is stored.

## Callers of `executeScript` in `apps/web`

| Caller | After no answer |
|---|---|
| `devices/useScriptRun.tsx` (Devices page, devices of an application) | "not known", with the link to the runs |
| `devices/DeviceDetailPage.tsx` | the same, since this round |

There are no other callers. These send the same request on their own way and were not changed; after no answer they show their general failure text:
`devices/DeviceGroupsPage.tsx`, `scripts/ScriptTestRunner.tsx`, and through `lib/scriptExecute.ts` `scripts/ScriptsPage.tsx`, `scripts/ScriptExecutionsPage.tsx` and `devices/DeviceScriptHistory.tsx`.

## Requests

No request of an existing button changed. New: `GET /software-policies/:id` when a policy without a loaded name is pressed. No API code changed in this round, only tests.

## Review

Review run: in-session reviewer subagent, on the new commits only. Five findings and one missing test, all handled:

1. A late answer to a save or a deactivation closed a form that was opened since.
2. When the active policies could not be read, theirs were said to be ones that cannot be shown.
3. A policy read by its id kept its old name after an edit.
4. The text for a name could be shown while the policies were being read.
5. The skip question outlived the permission to run scripts. Starting without it now says so.
6. The test that a policy pressed later wins over "Switch on" was missing.

## Checks

After the last code change. `main` was merged before these runs and once more after them; the second merge brought agent, command reconcile and end-to-end test files only, and no suite was run again after it.

| Check | Result |
|---|---|
| API unit: `routes/software`, `softwareDeployment*`, `aiToolsSoftware*`, `fleetDeployment*` | 39 files, 1107 passed |
| API integration, real database: `integration/software*` | 47 files, 450 passed (before the web fixes of the review; no API file changed after it) |
| API contract tests | 285 files, 9480 passed, 3 skipped |
| Web: `src/components/software`, `DevicesPage`, `DeviceDetailPage`, `DeviceGroupsPage`, `useScriptRun` | 127 files, 1766 passed |
| Web: `devices/list`, `shared/list`, `src/lib`, `src/locales`, `src/services` | 365 files, 6435 passed, 1 todo |
| `astro check` | passed, 0 errors (as part of `pnpm pre-pr`) |
| `pnpm pre-pr` | 58 passed, 1 failed: the complete API typecheck ran out of memory, so it is left to CI. The API test added in the second round, with all it imports, typechecks without an error. |

**Seen red before the fix:** 17 web tests, and 4 for the review's findings. The other new tests hold what was already right, so each was run with its rule taken out:

| Rule taken out | Result |
|---|---|
| The id as the last key: deployments, library, fleet requests | each test failed |
| The route passes `scheduleType` | failed |
| The categories are read with the organization | failed |
| An open picker closes with the organization, site or application | 3 failed |
| `parameters` for several devices | failed |
| The page's check of the devices, and the permission, before sending | each failed |
| The number is no link after a failed read, or with another number of devices | failed |
| No open button for a managed policy | failed |
| The page's "busy" flag in the hook | did not fail: the dialog's own button is disabled as well, so nothing is sent without the flag |

Two fixtures of the Devices page now grant `scripts:execute`: they run scripts, and the hook now checks it.

**Refused calls:** none

## Not verified

- Nothing was seen in a browser; the focus of the pagers was checked in jsdom only.
- The complete API typecheck (left to CI, see above).
- The whole API unit suite, the whole web suite and the other integration suites are left to CI.
- Translations were not read by native speakers.

## Decisions for the owner

- "The permission or state of the action changed before sending" was read as: the permission to run scripts is lost, or the page no longer has the devices or runs another action. In each case nothing is sent.
- Should the five other places that run a script also say "not known" after no answer?

One private note for the orchestrator: `apps/api/src/routes/softwarePolicies.ts` (unchanged from round 1).

## Release note

- Software deployments: the filters for status, schedule and dates now look at every deployment, and the number found is the real total.
- Deployment results can be paged and filtered by status beyond 200 devices.
- The software library searches, filters and pages through the whole library.
- Recent violations can load up to 500 entries and name the policy and the applications.
- Run script is available on the devices of an application in the software inventory; removed devices are skipped after a question.
- When the server does not answer, the device page says that it is not known whether a script was queued, and links to its runs.
