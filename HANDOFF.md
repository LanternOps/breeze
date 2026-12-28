# Handoff: software deployments and the deployment form

PR: #15658, https://github.com/LanternOps/breeze/pull/15658 (branch `fix/software-deployment-pages-say-more`, `Refs #14968, #14905`)

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/software` | F20 (B, M): the numbers above the deployments do not open what they count | fixed | Five links. Number and list are built by one function, `deploymentListQuery`. |
| 2 | `/software` | F22 (B, L): adding a package and the four-step deployment are dialogs | left, except "ask before it is lost" | The move is above the 500-line limit; proposal below. A begun deployment now asks before it closes. "Add package" already kept its typed values: Escape and a click beside it do nothing once a field is changed. |
| 3 | `/software` | F23 (C, M): the wizard has a device list of its own | fixed | `DeviceListView` in the targets step. The request is unchanged; `DeploymentWizard.deviceList.test.tsx` checks the exact body. |
| 4 | `/software` | F27 (B, S): the "policy" mark does not open the policy | left: other work | `ComplianceDashboard.tsx` has no address for one policy: it reads only `#coverage`, `#policyStatus` and `?prefill`. A link could open the page, not the policy. The name part was fixed already in #15238 (`NameLink` in `DeploymentList.tsx`). |

## Round 2

"DW" is `DeploymentWizard`. Tests are in `DeploymentWizard.deviceList.test.tsx` unless another file is named.

| # | point | result | where | test |
|---|---|---|---|---|
| 1 | A late "all matching" adds devices nobody wants any more | fixed | `DeploymentDevicePicker.tsx`: the answer counts only for the filter in the address, the selection and the chosen devices it was asked for | "does not add all matching devices when the filter / the selection / the chosen devices changed before the answer" |
| 2 | A removed device comes back in Advanced | fixed | `DeploymentWizard.tsx`: one set of device ids; Advanced keeps only its kind of target, groups and filter | "sends the same devices from Advanced: one that was removed does not come back" |
| 3 | A quarantined device can reach Create | fixed | `DeploymentWizard.tsx`: every chosen id is checked, also in Advanced; Create waits for that read; the line about left-out devices is on the last step too | "leaves out a device that was quarantined after the list was read", "offers Create only once every chosen device was checked"; `DW.review.test.tsx`: "leaves out those that are gone" |
| 4 | Back works during Create | fixed | `DeploymentWizard.tsx`: Back is disabled until the answer | "Back waits for the answer" |
| 5 | Removed devices can be ticked | fixed | `DeploymentDevicePicker.tsx`: the locked filter is "Not quarantined or removed"; the status filter "Removed" finds nothing | "lists the agent devices of the organization that can receive a deployment" |
| 6 | The numbers can open another list | fixed: no numbers there | `DeploymentSummaryCards.tsx` | `DeploymentSummaryCards.test.tsx`: "are not shown above the requests to several organizations", "are shown at once for one organization" |
| 7 | Failed today, created two weeks ago is not counted | holds; the label said it already | The three finished numbers read "Created in the last 7 days" since round 1. The list has no filter by completion: see "Needs the API" | `DeploymentSummaryCards.test.tsx`: "finished deployments are those created in the last 7 days" (from round 1) |
| 8 | "Installation will fail" too early | fixed | `DeploymentWizard.tsx`: a device whose operating system is not read yet is not judged | `DW.manager.test.tsx`: "says nothing about a device whose operating system is still being read" |
| 9 | Conflict with #15610 in `DeviceListView.tsx` | avoided | #15610 was not merged yet. The import moved to a line of its own; a trial merge with its head `7f42e89566` has no conflict | none |

Missing tests that were asked for:

| Test | Result |
|---|---|
| Number on the last step against the ids sent, with exclusions and duplicates | added; it passed on the former code too: no fault there |
| Change of organization during Create | added for a success and a refusal; both failed first. The new form stays, and a toast tells what became of the request |
| Double click on Create with a slow answer | added; it failed first, with two requests |

Seen red: all new tests except the one marked above and "are shown at once for one organization", which was written after its fix. That fault was first caught by a failing test in `SoftwareCatalog.test.tsx`.

Limits that stay:

- A device that is quarantined after it was read, while the form is open, is not read again before Create.
- If the chosen devices cannot be read, Create is not offered. The last step has Retry.

## Answers asked for

- **Does the wizard send the same?** Yes. The shape of the request did not change; in round 2 the device ids of Advanced come from the same set as those of the device list. The new test compares the whole body, and the expected bodies of the older request tests were not edited.
- **Shared parts:** nothing in `components/shared/**` changed. `components/devices/list/DeviceListView.tsx` has one new optional property, `onSelectionChange`, with its own test.
- **Tab names and addresses** did not change, so `lib/palettePages.ts` did not either.

## Review of round 1

In-session reviewer subagent: 1 important finding, 7 minor. All were checked in the code and fixed; the one about missing tests was answered with tests.

- Important: closing while the deployment was being created said it had not been created, although it would be. The window now stays open until the answer.
- Minor: the marked number went stale; the wizard's list filter stayed in the address; a request that made nothing closed without asking; "all matching" could add nothing silently; a wrong count in "not added"; the Spanish row button read "delete"; untested branches.

Two more faults were found by other checks:

- A repository guard test: a click on a number would have changed the address and not the list.
- The browser: the "not added" message was out of view, and on a phone the selection bar covered Next.

## Checks

After the last code change, unless it says otherwise:

| Check | Result |
|---|---|
| `vitest run src/components/software/` | 98 files, 1345 tests passed |
| `vitest run src/components/devices/list src/components/devices/pageFilterFieldLabels.test.tsx` | 34 files, 976 passed; before the last commit, which changes only the deployment numbers |
| `vitest run src/lib/__tests__ src/lib/i18n src/locales` | 107 files, 1859 passed, 1 todo; started before the last commit |
| `pnpm pre-pr` (contracts, lint, `astro check`) | 61 passed, 0 failed, 0 skipped |
| `vitest run src/components/shared` | round 1 only; nothing it covers changed since |

Seen red first in round 1:

- The numbers: 9 of 10 tests on the former cards. The click test before the click handling was added.
- The wizard: 10 of 11 tests on the former wizard.
- The review fixes: on the code before them, 13 tests failed in three files. Six belong to the fixes in the device list suite and the cards suite, and one is the changed fleet test. The other six fleet tests look like follow-ons from that one (its queued answers were left over); this was not checked further. They pass with the fixes.

Refused calls: none.

## Not verified

- `main` got one more commit (#15599) while the last `pnpm pre-pr` ran. It merges without a conflict; the checks were not run with it.
- Nothing was run against a real API, database or agent.
- The browser look used made-up data, English and the light theme, and was done in round 1, before the review fixes. Nothing of round 2 was looked at in a browser.
- Playwright specs were not run. None uses a control that changed.
- Whole web suite, API suites and integration suites: left to CI.
- Translations were not read by native speakers.

## Decisions for the owner

1. **"Scheduled" became "Pending", and the 7 days count from creation, not completion.** The summary endpoint counts groups that no filter of the list can show. The numbers now read the list's own totals: five small reads instead of one.
2. **Devices are added in two steps** (select, then "Add to deployment"), because the shared list drops its selection when its filter changes. Next says so when selected devices were not added.
3. **"Hierarchy" is now called "Device list"** in the targets step.
4. **The window cannot be closed while the deployment is being created.**
5. **"Export CSV" and the row menu of the device list also appear in the wizard.** They come with the shared list.
6. **No numbers above the requests to several organizations.** The other way is to count requests there.
7. **Devices that are gone are taken out by themselves**, with a line that says how many. Before, the person had to remove them.

## Needs the API

- `GET /software/deployments` needs a filter by completion time. Until then a deployment that was created two weeks ago and failed today is in none of the 7-day numbers.
- It needs a filter for deployments that were not sent yet, to bring back "Scheduled".

## Proposal for F22: the deployment on a page of its own

- Address `/software/deploy`, with the package and devices in the hash as `#deploy=` holds them today. `/software#deploy=…` sends the reader there, so old links keep working.
- `DeploymentWizard` moves as it is into a page with `PageHeader`. The step goes into the hash, so Back goes one step back. `useUnsavedGuard` already asks before the page is left.
- The question about "all matching" devices and the refusal text move from `SoftwareCatalog.tsx` to the new page. This is the larger part, together with the tests in `SoftwareCatalog.test.tsx` that open the dialog.
- "Add package" next, in a PR of its own, and the open package last: it has tabs and needs an address of its own.

## Release note

Software: the numbers above the deployments open the deployments they count, and the deployment wizard now picks devices with the same list, filters and columns as the Devices page.

## Pages to look at in a browser

| Page | State that shows the change |
|---|---|
| `/software#deployments` | Click each number: the list is filtered and the number is marked. Then change the status filter: the mark goes. |
| `/software`, Bulk Deploy, step 2 | Search, select two devices, press Next (message), Add to deployment, search again: the devices stay. Also at 390 px. |
| Same, close with X or Escape | The question. While it is being created, X is disabled. |
| Same, status filter "Removed" | The list is empty. |
| Same, choose devices, then Advanced | The same devices are chosen. |
| `/software#deployments`, all organizations, as a partner administrator | No numbers above the list of requests. |
| Same, more devices than one page | "Select all matching", then Add to deployment. |
