# Handoff: Remote tools ask before a risky action, keep the terminal, and serve the keyboard

Branch: `fix/remote-tools-ask-and-stay`, started from `origin/fix/shared-parts-joined-18`. No PR opened, as the brief asks.

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | Remote tools, Processes | W12 kill without a full question or a word of success | fixed | Names process, PID and device. A process that is gone is not an error. |
| 2 | Remote tools, Services | W12 stop, restart | fixed | Start runs at once. |
| 3 | Remote tools, Scheduled Tasks | W12 run, disable | fixed | Same question from the row and from the panel. Enable runs at once. |
| 4 | Remote tools, Terminal | W5 a change of tab ended the session | fixed | One connection, counted in tests and in a browser. |
| 5 | Processes | W25 sorting and rows by keyboard | fixed | |
| 6 | Services | W25 sorting and rows by keyboard | fixed | |
| 7 | Scheduled Tasks | W25 rows by keyboard, panes at 390 px | fixed | This table had no sorting, and none was added. |
| 8 | Registry | W25 keys by keyboard, sorting, panes at 390 px | fixed | Nested lists with plain buttons. |
| 9 | File Browser folders | W25 folders by keyboard | left | `FileManager.tsx` is being changed by somebody else. |

- **W5: closed.**
- **W12: closed.**
- **W25: open.** The folder rows in `FileManager.tsx` are left to whoever changes that file now.

None of these was already fixed on the base branch.

## What changed

- `useDeviceQuestion.tsx` (new) holds the one question for all five risky actions, on the shared `ConfirmDialog`. It keeps the object it was opened for and stays open until the list has been read again. A refusal shows the device's own reason in the question and in one toast. An outcome that nobody knows closes it, so that one more press cannot do the action twice.
- Just before a process is ended, the page asks the device which process has this PID. If it is gone or has another name, nothing is sent and the page says that it had already ended. If the device cannot answer, nothing is sent either and the question stays. Between that read and the command there stays a short time in which the PID can still change hands.
- Every success gives one toast.
- After an action the focus goes on from the row's name, or from the search if the row is gone.
- An older answer for processes, services or tasks never replaces a newer one.
- The terminal stays mounted (`terminalOpened`, `hidden`), is neither measured nor focused while hidden, and its tab has a dot while a session runs. Another device starts without one. Leaving while it still connects ends the session that was made for it.
- Row actions stay in view below 1280 px.
- The docs page `system-tools.mdx` follows. Unused text keys are gone in all 8 languages.

## Deviations from the brief

- The state behind `terminalOpened` holds the device it was opened for, so that another device does not start a terminal by itself. The name and the `<div hidden=... className=...>` form are as agreed.
- Row actions are sticky up to 1280 px, not only on a phone: at 1024 px the browser check showed them cut off in the registry and, with the panel open, in the tasks.
- Leaving while the terminal connects was not in the brief. It belongs to "leaving the page ends the session".

## Look at it in a browser

State: a Windows device online, a user with remote access and MFA. Address: `/remote/tools?deviceId=<id>&deviceName=<name>&os=windows`.

1. Processes: start Notepad on the device, press the red cross. The question names it with PID and device. Confirm: it closes when the row is gone, with one green toast.
2. Processes: open the question, close Notepad on the device, confirm. The toast says that it had already ended.
3. Services: stop Print Spooler, then start it. Only stop asks. After each, the focus is on the service's name.
4. Services: restart a service that the device refuses to restart. The reason stands in the question.
5. Services: restart the Breeze agent. The text names the device and the short disconnection, then the banner "Agent Restarting" appears.
6. Scheduled Tasks: run and disable a task from its row and from its panel, then enable it.
7. Terminal: start `ping -t localhost`, go to Services and come back. The output went on, typing works at once, and the tab showed a dot.
8. Terminal: leave the page from another tab. Session history shows that the session ended.
9. Registry and the other lists with the keyboard only: Tab to a name, Enter, Tab to a column header, Enter.
10. Registry and Scheduled Tasks at 390 px: one pane below the other, no sideways scrolling of the page.

## What the next waves must know

- `useDeviceQuestion(listRef)` needs `data-row` on the name button of each row, and the same value as `row` in the question.
- The list handlers of `RemoteToolsPage.tsx` now end only after the list was read again. Do not read it a second time in the component.
- `deviceReason` in `RemoteToolsPage.tsx` shows the device's own words only for codes that come from the device. All other codes keep their translated text.

## Checks

| check | result |
|---|---|
| New and changed tests seen red first | 43 of the first 45 (the other 2 already held: no terminal before its tab is opened, leaving the page ends the session). After the review 8 more: 3 on the former code, 5 with the new helper switched off |
| `src/components/remote`, `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and the 206 web test files that read source from disk | 426 of 426 files, 8329 tests passed, 1 todo |
| ESLint on `src/components/remote` and `src/locales` | clean |
| `astro check` | 0 errors |
| `pnpm pre-pr` | complete, after the last code change: 68 passed, 0 failed, 0 skipped |
| Browser, `astro dev` with a stubbed API and socket, 390, 1024 and 1280 px | all tabs without sideways scrolling of the page; row actions in view; terminal: 1 connection, 0 sizes sent while hidden, new size and focus on return, closed on leaving |

A first wide run was discarded because files changed under it. The counts are from the run on the final code.

Review run: in-session reviewer subagent. It reported 5 findings and 1 test gap. Fixed: lost focus after an action, leaving while the terminal connects, two starts that cleared each other's busy state, a terminal that started by itself for another device, and the missing focus tests. Left: the event log, see below.

Refused calls: none.

## Lines wanted in files or parts that are not mine

- `RemoteToolsPage.tsx`, `fetchEventLogs`: the same guard as `taskSeq` in `fetchTasks`, so that a late answer cannot replace a newer list. Those lines are outside this package.

## NOT verified

- No real device, agent or API. Everything ran against stubs.
- Not listened to with a screen reader.
- The translations were not read by native speakers.
- No Playwright spec for these controls was found in `e2e-tests`, and none was run.
- Left to CI: the rest of the web suite, and the API, agent and integration suites.

## Decisions for the owner

1. **Wording after a kill.** It says "was told to end", because on macOS and Linux a process can ignore that. *Recommended: keep.*
2. **Registry as nested lists with plain buttons,** not an ARIA tree with arrow keys. It was the smaller choice. *Recommended: keep.*
3. **Stop on the Breeze agent** stays disabled, and the reason is now in its tooltip instead of in a dialog that could never open. *Recommended: keep.*

## Release note

Remote Tools now asks before it kills a process, stops or restarts a service, or runs or disables a scheduled task, and says when the action is done. A terminal keeps running while you use another tab, and the process, service, task and registry lists can be used with the keyboard.

## Pull request text

Remote tools: ask before a risky action, keep the terminal, and serve the keyboard

```markdown
## Summary

- Killing a process, stopping or restarting a service, and running or disabling a scheduled task ask first. The question names the target and the device, closes once the list was read again, and shows the device's reason if it refuses. Starting a service and enabling a task run at once. Every success says so.
- A terminal stays open while you use another tab, with one connection and a dot on its tab. Leaving the page ends the session.
- Processes, services, tasks and registry work with the keyboard: sortable headers, a button per row, and a focus that stays in the list after an action. The registry and tasks panes stand one below the other on a phone, and row actions stay in view below 1280 px.

## Linked Issues

Refs #14905

Shipped here: W5, W12, and W25 for processes, services, tasks and registry.

## Merge Danger

**Door:** two-way

**Blast radius:** the Remote Tools page

## Type of Change

- [x] Bug fix
- [ ] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling
- [ ] Other

## Testing

- [x] Existing tests pass: 268 web test files, 6020 tests (remote, and every test that reads source from disk); `astro check` 0 errors
- [x] Added new tests: questions, terminal (connections counted), keyboard. Seen red first.
- [x] Manual testing: `astro dev` in Chromium with a stubbed API and socket at 390, 1024 and 1280 px

Not verified: a real device or agent, a screen reader, the translations by native speakers, Playwright E2E.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms (Chromium only)
- [x] No secrets, credentials, or personal data included
- [x] UI coherence: detail page with tabs. Shared parts used: `ConfirmDialog`, `SortableTh`, `runAction`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. Dialogs put together by hand that are gone: 4 (one in processes, three in services).

Review run: in-session reviewer subagent

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mj3ZPYc3tcMeSP8sbx
```

## Round 2

Work branch: `fix/remote-tools-ask-and-stay`, no other branch merged in, no PR opened. This section replaces what the text above says where they differ. The check table above is that of round 1.

| # | point | result |
|---|---|---|
| 1 | A terminal started that nobody opened | fixed: it counts as opened only after the address was read |
| 2 | The name of a process was compared only with the list in the browser | fixed: the page reads this one process from the device just before the command |
| 3 | A question could name "Loading device..." | fixed: processes, services and tasks get the name only once the device was read, else the question says "this device" |
| 4 | Keys could go to a hidden terminal | fixed: it gives the focus away when it is hidden |

**1, tests.** With `initialTab="terminal"`: `#processes` never builds a terminal nor opens a connection; no address and `#terminal` do.

**2, in detail.**
- Gone, or another name: nothing is sent, the toast says that the process had already ended, and the list is read again.
- The read fails, or names no process: nothing is sent, the question stays and says that the process could not be checked. A second try is possible.
- An expired session goes to the sign-in, as before.
- The time between the read and the command stays. Closing it needs the command itself to carry the expected name or start time and the agent to compare it, which is not web work.
- Each kill now costs one more request to the device, so the question stays open a little longer.
- The test "never ends another process that has the same number by now" promised too much. It is replaced by the group "reads the process from the device just before it sends the command".

**3, also visible.** Without a device name the heading of the process list has no name line, and the services line says "on this device". Before, a failed read showed the placeholder there too.

Docs: the sentence about ending a process in `system-tools.mdx` follows.

### Corrected sentences of the pull request text

Both are already corrected in the block "Pull request text" above.

- "The question names the target and the device, closes once the list was read again, and shows the device's reason if it refuses."
- The part that begins with "Not here" is removed. "Linked Issues" now reads: `Refs #14905`, then "Shipped here: W5, W12, and W25 for processes, services, tasks and registry."

W25 itself stays **open**: the folder rows in `FileManager.tsx`.

### Checks of round 2, on the final code

| check | result |
|---|---|
| Seen red first | 16 tests: 8 for the check of a process, 1 for the expired session, 5 for "this device", 1 for the address, 1 for the focus. The cases "no address" and "`#terminal`" already held. |
| `src/components/remote` and the 206 web test files that read source from disk | 268 of 268 files, 6020 tests passed, 1 todo |
| `npx astro check` | 0 errors |
| `pnpm pre-pr` | complete: 68 passed, 0 failed, 0 skipped |
| Browser, `astro dev` with a stubbed API and socket, 390, 1024 and 1280 px | terminal address, Processes, reload: no second session and no second connection. With Back and Forward the terminal has the focus only while it is shown. |

No second review was run. Not verified, as before: a real device or agent, a screen reader, the translations by native speakers, Playwright E2E.
