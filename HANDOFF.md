# Handoff: wave 10 of #15666, end to end test of scheduling a script (#15676)

PR: #15813, https://github.com/LanternOps/breeze/pull/15813 (ready, to `main`).
Comes after #15803, #15781 and #15795, whose branches are merged into it.

**No product fault was found.**

## What the plan asked, and where it stands

- `schedule-script.spec.ts`, weekly from the Devices list: done.
- Reload and Back keep the choice: done; also Forward, and the devices that are saved after it.
- One from Device groups, one from the Scripts page with a parameter: done.
- `FlowEditorPage.ts`, `cron()` and `trigger()`: done. Specs that use this page object: `flows-editor.spec.ts` and the new one.
- Both specs on a local stack, then the stack taken down: done.
- Walks of waves 6 to 9 in one session, then S8: done, at `eab7326f94`.
- No product code: kept.

## Deviations

- `timezone()` and `pickFirstScript()` of the page object were out of date too, and are repaired.
- `flows-editor.spec.ts` is changed, beyond the plan. A second Save without a change expects "Nothing changed" (the product does this on purpose since #15423), and the test that enables a flow deletes it afterwards.
- Four places use an element inside a test id (checkbox of a group card, parameter fields, rows of the script picker), because the product has no test id there.
- The new spec has a limit of 90 s for each test instead of 30 s, because each loads several full pages.
- The walks were scripted in a browser, not done by hand. The step as a technician was a second session with another account.

## Look at in a browser (Flows on)

1. Devices, tick two devices, **Run script**, **Schedule…**: the editor shows the script and both devices.
2. Choose every Sunday, reload, go Back (both still ticked, no dialog open), then Forward (the time is still there).
3. **Save and enable**: the flow's page says "Weekly on Sunday". Disable it afterwards.
4. Device Groups, tick a group for all organizations, **Run script**, **Schedule…** with a partner-wide script: "All organizations".
5. As a Partner Technician: **Schedule…** is off, and the reason is under it.

## Release note

None.

## Review

One in-session reviewer subagent: ten findings, none blocking; eight fixed, two kept with reasons. The table is in the PR comment.

## Checks

| Check | Result |
|---|---|
| `flows-editor.spec.ts` before the change | 2 failed, 3 passed |
| both specs, repeated three times, before the later merges and review fixes | 27 passed |
| both specs at `eab7326f94` | 9 passed |
| both specs, repeated twice, at `eab7326f94` | 18 passed |
| ten walk steps and the technician step at `eab7326f94` | passed |
| `pnpm pre-pr` | 62 passed, 1 failed: the API typecheck ran out of memory (tried twice). It has not passed here. |

Seen red: a group handed over as devices; parameters dropped; ticks not read back; only the first device handed over; edits not kept over a reload; a run and a command put into the database (both tests tried went red, and the cleanup left nothing).

Once, `legacy /automations URLs…` of `flows-editor.spec.ts` failed: a scratch script ran against the same stack beside the specs, and token refreshes collided. The cause was not established. It passed in every run without that script.

Refused calls: none.

## Not verified

- A scheduled flow that reaches its time and runs on a real device.
- An older API, other browsers than Chromium, phone width, other languages.
- The API typecheck, the whole API and web suites, the integration shards: left to CI.
- After `eab7326f94` came the S8 line and one commit of `main` that changes only unit tests of the web app. The specs were not run again after those.

## Decisions for the owner

- `schedule-script.spec.ts` is in no CI job's list of specs, and neither is `flows-editor.spec.ts`; that is how the page object could go out of date. Recommended: add both to a job that has Flows on.
- Test ids for the four places above, in a later product change.
- Nobody follows the PR's CI after this handoff.
