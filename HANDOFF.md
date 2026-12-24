# Handoff: the target picker counts what the run will reach

PR: #15255, https://github.com/LanternOps/breeze/pull/15255 (branch `fix/target-picker-counts`, open, not merged)

## Release note

The device target picker of automations and flows now shows how many devices a run would reach, for one organization or for all of them ("412 devices in 9 organizations"). It asks before a change of owner drops the devices, groups or sites you picked.

## Callers of the selector and the owner each one passes

| Caller | Owner passed |
|---|---|
| `automations/AutomationForm.tsx` | "All organizations": the partner. Otherwise the organization chosen in the form |
| `flows/editor/TargetSection.tsx` | The same, from the flow editor's owner |
| `reports/ReportDeviceScopeField.tsx` | A report series: all organizations. Otherwise the report's organization. Modes all and groups; not the target of a run |
| `security/sweeps/SweepDialog.tsx` (two uses) | The organization in the header; one use is groups only, the other manual only, so no number is shown |
| `software/DeploymentWizard.tsx`, fleet | The partner, groups only |
| `software/DeploymentWizard.tsx`, advanced | The organization in the header, all modes, quarantined devices left out of "All devices" |

Monitors: no use of the selector was found.

The number is also named in the dialogs before enabling a flow (`FlowEnableDialog.tsx`: the flow's owner) and before running one (`FlowRunDialog.tsx`: the organization the run is for), through `flows/FlowTargetCount.tsx`.

## Review summary

Review run: in-session reviewer subagent. Eight findings: six fixed (four with a test seen red first), two kept with a reason. The table is in a comment on the PR.

## Checks

| Check | Result |
|---|---|
| Web: `src/hooks`, `components/filters`, `flows`, `automations`, `src/lib/i18n` | 2105 passed, 132 files |
| Web: `components/monitors`, `src/lib`, `src/locales`, `components/reports`, `software`, device groups | 8358 passed, 1 failed (translation key style); fixed, and it passes in the row above. Run before the review fixes |
| API: preview route, device options, group judge register, on the tip merged with `main` | 128 passed, 7 files |
| API: all contract tests | 9510 passed, 3 skipped, 1 failed: the register of callers of the group judge. The new caller is now listed and that file passes. The whole set was not run again |
| API integration, real Postgres: new `targetPickerCount` | 1 passed |
| API integration: `advancedFilterIdsScope`, `siteExclusionFilter` | 5 passed |
| `node --test .github/scripts/*.test.mjs` | 1652 passed |
| `pnpm pre-pr` | 60 of 61 passed; the typecheck of `@breeze/api` ran out of memory |
| Typecheck of `@breeze/api` run alone | Out of memory again; left to CI |
| Typecheck of the changed API source files and their two unit suites | No errors |

The web, lint, `pre-pr`, script and integration checks ran before the last merge of `main` (one commit). The test containers were taken down.

## Seen red

- The five faults, in a throwaway probe against the unchanged component: all failed.
- The new picker tests before the code: 20 of 20 failed.
- Preview route with an owner: 16 failed. Device options with an owner: 8 failed.
- The owner question and the flow dialogs: 17 failed.
- Review fixes: 3 web tests and 1 API test failed first.
- The new integration test was written after the code. Its first run failed on its own fixture, so it was not seen red for a fault.

## Refused calls

None in the final steps: the pull request and both comments were accepted at the first try.

## Not verified

- The full API typecheck, which includes the new integration test.
- Nothing was looked at in a browser.
- The whole API, web and integration suites: left to CI, whose result was not awaited.
- The translations were not read by native speakers.

## Decisions for the owner

1. Removed devices are not counted. The run resolves them and records them as targeted, but dispatch refuses each one, so no script reaches them. The run record can therefore show more targeted devices than the picker.
2. Devices of an organization that is not active are not counted for "all organizations", because script dispatch refuses them.
3. A "Device groups" target shows no single total; the dialogs say how many groups are selected. A total needs files this task may not touch.
4. No number for a flow whose document the form cannot show, or for a target that is the device of an event.
5. A manual run of a flow for all organizations is for one organization, so its dialog counts that one.
6. In the flow editor, picks are now dropped (after the question) in both directions of an owner change.
7. The run and enable switches on the automations list, and enabling several flows at once, have no number.
8. The filter number in the software wizard includes quarantined devices, while its "All devices" does not. The wizard was outside this task.
9. The brief named `fix/target-picker-counts`; the session was set up with another branch name. The brief's name was used.

## Private notes

One private note for the orchestrator: `apps/api/src/routes/groups.ts` (the total of a groups target).
