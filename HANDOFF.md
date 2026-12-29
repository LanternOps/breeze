# Handoff: remote desktop reads the connect state of a Windows session

## Round 2

PR head: `457edbcb84`. Still a draft. Where this section and the rest differ, this section is right.

| Point | What was done | Red test |
|---|---|---|
| 1. No stand-in for a chosen session | `findActiveHelperWithPreference` asks `isWinSessionDisconnected(targetSession)` before the substitution and returns no helper | `TestChosenDisconnectedSessionMissingFromTheListIsNotSubstituted`: "session 1 stands in for the chosen session 3" |
| 2. The viewer keeps its connection | `ViewerToolbar.tsx` disables a disconnected session, except the one shown now. The mark is the existing text "{name} - disconnected", so no new string was needed. `handleSwitchSession` returns before it closes anything. A session without a state stays selectable | "marks a disconnected session and does not let it be chosen"; "keeps the current connection" (a second connection had been opened) |
| 3. Refusal before lease and consent | `handleStartDesktop` refuses a disconnected session named in the payload right after the fence, with `releaseFailedDesktopStart`. A chosen console is refused too. An untargeted on-demand start gets its console only later, so its exemption stays | `TestHandleStartDesktopRefusesChosenDisconnectedSessionFirst`, 8 cases: got `consent_denied`, a lease, or a helper lookup. `TestHandleStartDesktopOnDemandUntargetedKeepsTheConsoleHelper` guards the exemption and was green before |
| 4. The memory does not decide a start | Only screenshots and computer control use it (`findOrSpawnToolHelper`). Every remote desktop start waits its 3 s | `TestDesktopStartWaitsAgainAfterARecentFallback`: "took the disconnected session at once" |

**How old a state in the viewer's list can be:** the viewer asks on connect and then every 30 s, and the device reads Windows afresh for each answer. So about 30 s, plus the way there and back. It gets older while the connection is down, or when the browser slows timers in a background tab. Two effects:

- A session that disconnected since the last answer can still be chosen. The device refuses it and the current connection is lost, as before this round. Asking for the list when it is opened would narrow this; not done, as it was not asked for.
- A session whose user has just reconnected stays disabled until the next answer.

**Not changed, as told:** `LastSeen` in `betterSession`; the 3 s.

**Checks:** `origin/main` had not moved, so there was nothing to merge.

| Check | Result |
|---|---|
| `go test -race` on both packages | `sessionbroker` passes. `heartbeat`: 2 failures, `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent` and `TestPrincipalClaimFromInstalledReceipt`; both also fail 3 of 3 on unmodified `origin/main` in the same setup |
| Windows vet and `GOOS=windows go build ./...` | pass |
| `packages/remote-desktop-ui`: `vitest run`, `tsc --noEmit` | 1928 passed in 86 files; no type errors |
| `pnpm pre-pr` | 62 of 63 checks passed. `typecheck @breeze/api` ran out of memory and is left to CI; no API file is changed |

No reviewer subagent was run on this round. Not verified: real Windows, and the viewer against a real device (the switch was tested with a stubbed connection).

One private note for the orchestrator: `agent/internal/heartbeat/handlers_desktop_helper.go`.

PR: #15766, https://github.com/LanternOps/breeze/pull/15766 (draft, `Refs #2160`). Branch `fix/2160-disconnected-session-read`. **It must stay a draft until the lab run below has passed.**

## Answers

- **The read:** `IsSessionDisconnected` queries `wtsInfoConnectState` (8). The extra constant and its comment are gone, and the pin test changed with it.
- **What is picked, before and now:** the table is in the PR body.
- **Untargeted start, only a disconnected session has a helper:** the old outcome is kept. The correct read alone would have given no picture, because the existing last resort could not find a helper outside the console session. It now can, after 3 s rather than 10 s (the viewer stops waiting after 15 s). For the next minute, screenshots and computer control do not wait again.
- **No endless spawns:** one spawn request per lookup, at most two attempts per start, as before. With no helper at all, the start ends after 10 s with the existing reason.
- **Chosen session disconnected:** fails at once, always-on and on-demand, before any lease or consent question. The text travels as the start command's `error`; the API stores it as `remote_sessions.errorMessage` (`agentWs.ts`, start failure branch) and the viewer shows it (`answerPoll.ts`). Read in code, not seen on a screen. No protocol change.
- **macOS and Linux:** no change.

## Review summary

Review run: in-session reviewer subagent. Five findings:

1. **Fixed.** The elevation (UAC) flow uses `FindCapableSession` too, and would have lost its helper in a disconnected session. The old code comment that named remote desktop the only user was wrong. The connect state no longer applies there; test added, seen red.
2. **Fixed in round 2** (point 3).
3. **Fixed.** Every screenshot or computer-control action would have waited 3 s when only a disconnected session has a helper. Test added, seen red.
4. **Fixed.** The reason text no longer says "chosen", as an untargeted on-demand start can get it as well.
5. **Partly fixed.** A wrong test comment was corrected. The selection tests still call the host's real session list through `activeRemoteHelperOverSignInConsole`, because that file was outside this brief.

## Checks

| Check | Result |
|---|---|
| `go test -race` sessionbroker | pass |
| `go test -race` heartbeat | 2 failures: `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent`, `TestPrincipalClaimFromInstalledReceipt`. Both also fail 3 of 3 on unmodified `origin/main` on the same machine. All others pass |
| `GOOS=windows GOARCH=amd64 go vet` on both packages | pass |
| `GOOS=windows go build ./...` | pass |
| `GOOS=windows go test -c ./internal/sessionbroker` | compiles |
| `GOOS=darwin CGO_ENABLED=0 go vet` on both packages | pass |
| `pnpm pre-pr` | 58 of 59 checks passed; the failing one was Go lint (4 style findings in the new tests). They are fixed and that lint command now reports 0 issues; the full run was not repeated |

New tests: 9 in `heartbeat` (one is a 12-row table), 2 in `sessionbroker`, 1 Windows-only.

**Seen red** with the correct read injected into the old selection: three table rows (disconnected session as the only helper; the same with a console helper that cannot capture; chosen session gone), the fallback before the full wait, and the chosen disconnected session on always-on (it hung in the wait) and on-demand. Red against the first version of this change: the elevation lookup and the repeated wait. The "connected before disconnected" test was seen red with the disconnected session read as connected.

## Not verified

- Real Windows: nothing was opened, disconnected or captured.
- The Windows-only read test has only been compiled here. It runs in the CI job `test-agent-windows`.
- API, web and integration suites: left to CI.
- The CI result of the PR.

Refused calls: none

## Decisions for the owner

1. **Consent mode and a chosen disconnected session:** decided and done in round 2.
2. **The 3 s wait.** It gives the console's helper time to start after an RDP disconnect. Shorter shows the disconnected session more often, longer eats into the viewer's 15 s.
3. **Chosen disconnected session.** The old agent did start there, and some hosts may have shown a picture. The brief asks for a refusal, so it is refused.
4. **On-demand host whose console reads as disconnected:** a helper that is still connected there is used as before; without one the start fails at once instead of after 95 s.
5. **One file outside the brief:** `heartbeat.go` got one struct field for the one-minute memory.

## Release note

Remote desktop on Windows now recognizes disconnected sessions correctly: it prefers a connected session, works with session number 4, and says so at once when the session you chose is disconnected. The viewer no longer offers a disconnected session to switch to.

## Lab run

You need: a Windows 11 Pro machine and a Windows Server with two RDP users (**A** and **B**), each with the old agent first and then the new one. In the web app, "untargeted" means Connect Desktop without choosing a session; "chosen" means picking a session in the session picker or the viewer's session switcher.

On the device, `query session` shows the session numbers and states. Note them before each step. Read the agent log after each step.

**Log lines that prove which session was picked** (`winSession` is the number)

| Line | Meaning |
|---|---|
| `findActiveHelper: picked console session directly` (info) | the console, at once |
| `findActiveHelper: console is at the sign-in screen; picked the active RDP session` | an active RDP session instead of the sign-in screen |
| `findActiveHelper: picked console alternative` | the console, after another first pick |
| `findActiveHelper: picked non-disconnected alternative (no live console helper)` | a connected session; its `alternatives` field shows `disc=true/false` per session |
| `helper is in a disconnected Windows session, will try spawning new helper first` | the wait for a better session has started |
| `using helper in disconnected Windows session as fallback` | last resort: a disconnected session (also `findActiveHelper: falling through to first-pick session`) |
| `refusing start_desktop: the chosen Windows session is disconnected` | chosen session refused (new agent only) |
| `the chosen Windows session is disconnected, not waiting for a helper` | the same, when it disconnected after the first check (new agent only) |
| `on-demand desktop start: the target Windows session is disconnected` | on-demand mode: the console of a start without a target has no helper, or the session disconnected after the first check (new agent only) |
| `WTSQuerySessionInfo failed for disconnect check, assuming active` | the state could not be read |

The info line needs `desktop_debug: true` in `agent.yaml` to be shipped to the server; it is in the local log only if the log level is info.

### Steps

1. **Windows 11, person at the console, untargeted.** Old and new: the person's desktop, `picked console session directly`.
2. **Windows 11, signed out, untargeted.** Old and new: the sign-in screen, `picked console session directly`.
3. **Windows 11, connect by RDP, close the RDP window without signing out, wait 30 s, untargeted.** Old and new: the console at its sign-in screen. Repeat within 2 s of closing the RDP window. Old: may show the disconnected session (black or frozen). New: the console sign-in screen after at most about 3 s of waiting, or, if its helper takes longer, the same picture as the old agent with `using helper in disconnected Windows session as fallback`.
4. **Server, set to always-on mode, A connected by RDP, untargeted.** Old and new: A's desktop, `console is at the sign-in screen; picked the active RDP session`. If A's session number is 4, the old agent shows the sign-in screen instead.
5. **Server, always-on, A disconnected and B connected, untargeted.** Old and new: B's desktop. New: any `alternatives` field in the log shows `disc=true` for A. Old: it shows `disc=false` for A.
6. **Server, always-on, choose A's session right after A disconnected (within 10 minutes, while its helper still runs).** Old: a start that shows a black or frozen picture. New: fails at once, and the viewer shows `cannot show Windows session N: it is disconnected and has no screen; ...`. Log: `refusing start_desktop: the chosen Windows session is disconnected`.
7. **Session number 4 connected.** Sign users in and out over RDP until `query session` shows an active session 4, then choose it. Old: fails after about 10 s with `no capable helper available after spawn attempt`. New: its desktop.
8. **Only a disconnected session has a helper, untargeted.** Server, always-on, A connected, nobody at the console. Suspend the console session's SYSTEM helper process so it drops out (the agent log says when), then disconnect A and start at once. Old: A's session at once. New: the same picture after about 3 s, with `using helper in disconnected Windows session as fallback`. A second start within a minute waits the 3 s again. A screenshot within that minute does not wait. If the console helper returns first, the console sign-in screen is the right result. Resume or end the suspended process afterwards.
9. **Server in on-demand mode, choose A's disconnected session.** Old: fails after about 95 s with `helper did not become ready in time`; the viewer has given up by then. New: fails at once with the text of step 6.
10. **UAC interception on, always-on: a UAC prompt raised in a session that is then disconnected.** Old and new: the request is handled the same way.

11. **Viewer list, new agent, new viewer.** Server with A and B connected; watch A. Disconnect B, wait 35 s, open the session list. Expected: B is marked "disconnected" and cannot be chosen; A's picture goes on. Reconnect B, wait 35 s: B can be chosen again and the switch works.
12. **The same with the released viewer and the new agent.** B is marked "disconnected" but can be chosen. Expected: the viewer closes A's connection, the device refuses B with the text of step 6, and the way back to A may be refused as well, so the session ends. Connect again from the web app. This is the reason to release the viewer with or before the agent. With the old agent, B opens with a black or frozen picture instead.
13. **Consent mode, choose a disconnected session.** Set the policy to ask for consent, disconnect A, choose A from the released viewer's list or right after the disconnect in the web app (its picker disables sessions it knows are disconnected). Old: the consent step answers first, for example with a denial. New: fails at once with the text of step 6, nobody is asked, and the session history shows a failed start, not a denied one. Log: `refusing start_desktop: the chosen Windows session is disconnected`.
14. **Reconnect after a fallback.** Right after step 8, connect A again and start without a target within a minute. Expected: A's live desktop or the console, not a frozen picture. If A's helper needs longer than 3 s, the console's or the old picture can still appear; note it.

**Least number of steps that would show a regression: five, namely 2, 3, 6, 8 and 11.** Step 2 covers the sign-in screen, step 3 the most common disconnected case, step 6 the refusal and its text, step 8 the last resort that would have been lost, step 11 the switch in the viewer. Add step 7 to prove the original fault is gone.
