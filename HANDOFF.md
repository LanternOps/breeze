# Handoff: #15666 wave 6, device record and device lists

**PR:** #15793, https://github.com/LanternOps/breeze/pull/15793 (ready, base `main`, `Closes #15672`, `Refs #15666`).
It comes after #15735 (wave 4) and #15767 (wave 5). Both were merged into the branch without conflicts, and so was `main`.

## For the other waves, read first

No name, type or text of the contract was changed.

- **Wave 4 (`useScheduleScript.ts`), two small things. Not changed here.**
  1. Between the start of `navigateTo` and the new page the dialog is still open. Cancel in that moment does not stop the editor from opening, and after Cancel and a new opening a second press is accepted, so two choices can be stored. The owner and the devices are right in both. Read in the code, not seen in a browser. Possible fix: refuse a press until `navigateTo` settles.
  2. If the header's organization changes during the read, the press ends without a message. The Devices page and the application drawer close their dialog then; the device record, a device menu, the partner list and the report lists keep it open with no text. A second press works. Possible fix: `stay(t('checkFailed'))` when the press is still current.
- **Wave 9:** `useScriptRun` takes `leaving?: { selection(): unknown; keepKey(key: string): void }`. `selection` is called on the press, before the organization is read. If it throws, the ticks are lost and the editor still opens. The dialog closes when the page is left, so Back shows none.
- **Waves 7 and 8:** a suite that replaces the whole auth store with a mock needs `useAuthStore` in it once its page uses the hook.

## What the plan asked for

| Asked | State |
|---|---|
| `ScriptTarget` has an optional `siteId`, filled by both `toScriptTarget` helpers | done |
| `leaving`, passed through as `listSelection` and `keepKey` | done; nobody passes it yet |
| `schedule` given to the picker in both hooks; closes when the page is left, else stays with the message | done |
| The eight named tests | done, plus the cases under "Tests" |
| `DevicesPage.tsx`, `DeviceListView`, `ScriptPickerModal.tsx` not touched | kept |
| 150 devices, 100 never shown, one of another organization | tests and browser |

## Deviations

1. **A device that no page showed is always read on the press**, also when the list is of one organization. The lists give such a device the organization of the list and its id as its name. The read confirms the organization and gives the real name. It costs one request for each 100 such devices.
2. `ScriptTarget` also has an optional `displayName`, so the application drawer hands over the name that people see. The run does not use it.
3. New test files beyond the plan: `useScriptRun.schedule.test.tsx` (the existing file stays as it was), `useListDeviceActions.test.tsx`, `DevicesPage.schedule.test.tsx` (a new file, so it does not collide with open pull requests).
4. 21 existing suites got one line in their auth-store mock (`useAuthStore`), no assertion changed: 17 `DeviceDetailPage.*` and 4 `DevicesPage*`. The PR lists them. The 4 `DevicesPage*` files can meet a conflict with other open pull requests; keep both sides.

## Checks

| Check | Result |
|---|---|
| Suites of the plan, merged with `main` | 20 files, 479 passed; 66 files, 1,386 passed |
| 12 other suites with a replaced auth store, merged with `main` | 242 passed |
| `astro check`, merged with `main` | 0 errors, 0 warnings, 495 hints |
| Every web suite that imports one of the hooks, before the last merge of `main` | 291 files, 6,243 passed |
| `src/lib/__tests__ src/lib/i18n`, before the last merge | 78 files, 1,243 passed, 1 todo |
| `pnpm pre-pr`, before the last merge | 62 passed, **1 failed**: the API typecheck was killed for lack of memory. It did not pass here; CI decides. No API file is changed |
| ESLint on the two hooks after the merge | clean |

**Seen red:** 29 of the first 32 tests, because there was no button and no site; the other 3 pin what stays. Then seven rules were broken one at a time: six made at least one test fail. The seventh (the scope check in the reference to the open dialog) failed none, because an existing effect closes the picker in the same step.

**Review:** in-session reviewer subagent, four low findings. The selection that throws and the test gaps are fixed; the other two are the wave 4 points above.

**Refused calls:** none.

## What a person should look at in a browser

1. Devices, tick three devices, **Run script**, **Schedule…** on a script: the editor says "Filled in from the run dialog" and names the three. Choose every Sunday, **Save and enable**, see the next start.
2. Browser Back, and the link at the top of the editor: the Devices page, no open dialog.
3. A device record on its Scripts tab, with another organization in the header: the flow belongs to the device's organization, and Back returns to the Scripts tab.
4. Tick devices of two organizations: **Schedule…** is off with the reason, running is possible.
5. "Select all matching" over several pages, **Schedule…**: "Reading the organization of the devices…", then the editor.
6. As a person without the right to change automations: the reason is readable.
7. Software, an application's devices, and the menu of a device on a ticket: the same button.

Walked here with a mocked API: 1 to 4 and 6 without saving, and 5 for the case with one device elsewhere. At 390 px: the list, the record and the missing right.

## Not verified

- A real API, and Save and enable from this path.
- In a browser: the application drawer, the report lists, a device menu on a ticket, and "all matching" where every device fits (tests cover it).
- Dark theme, other browsers.
- The full web and API suites, and the API typecheck: left to CI. Its result was not waited for.

## Decisions for the owner

- Deviation 1: read unseen devices also in a list of one organization? Taken: yes, the careful choice.
- Whether wave 4 takes its two small points before the release.

## Release note

Schedule a script from the dialog that runs it: **Schedule…** opens the flow editor with the script and the devices filled in.
