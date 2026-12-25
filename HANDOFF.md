# Hand-off, round 3: remote sound, the agent half (#12354)

**Pull request:** #15198, https://github.com/LanternOps/breeze/pull/15198 (open, base `main`, tip `f99619f5d2`). Not merged, issue not closed. The hand-offs of rounds 1 and 2 are on `handoff/cloud-12354-remote-sound` and `handoff/cloud-12354-remote-sound-r2`; the lab table of round 2 still holds, with sound allowed. The rows below come on top.

Nothing under `apps/api`, `apps/web` or `packages/shared` was changed. The contract is unchanged and works.

**One private note for the orchestrator:** look at `agent/internal/heartbeat/handlers_desktop_helper.go`.

## Switching sound on in a lab without the other half

The `start_desktop` payload needs this block, beside `clipboard`, at the top level:

```json
{
  "clipboard": { "hostToViewer": true, "viewerToHost": true },
  "audio": { "hostToViewer": true }
}
```

`true` has to be a JSON boolean. Everything else in the payload stays as it is. In a lab server that means one more property in the object that builds the payload of `start_desktop`. A server without it gives no sound.

## A. Policy

- `SessionPolicy.AudioHostToViewer` is false in the zero value and in `DefaultSessionPolicy()`. One table, `TestSoundPolicyInBothDecoders`, drives both decoders with true, false, missing, null, a string, a number, an object and a list, and the start payload also with a missing block and a block of a wrong type.
- A helper request in which the value is not a boolean cannot be decoded as a whole, so the helper refuses that start. The service always writes a boolean, so this does not happen between our own programs.
- Not allowed: the audio section of the answer is refused (port 0), no capture starts, `toggle_audio` gets `{"type":"audio_status","available":false}`. The viewer shows no entry, as for macOS and Linux.

**Paths that start or restart a session, and how the policy gets there**

| Path | Policy |
|---|---|
| First start, reconnect and "Retry" of the viewer, change of the user session, change back to WebRTC | Each is a new `start_desktop` with its own payload, decoded by `parseDesktopSessionPolicy` |
| Helper mode | `handlers_desktop_helper.go` builds one `DesktopStartRequest`; the helper decodes it with `ResolveSessionPolicyFromIPC` |
| Helper mode, second try after the first helper was lost | The same request |
| On-demand helper (RDS) | The same request |
| Linux desktop helper | The same request (no capture on Linux) |
| Direct mode, Quick Support | `parseDesktopSessionPolicy`, straight into `StartSession` |
| Monitor switch, resolution change, secure desktop | The same Session object, so the same policy, track and capture |
| WebSocket fallback, VNC | No sound at all |

## B. Notice

- Installed agent: "... is connected and can hear this computer". Quick Support: "... is viewing your screen and can hear this computer". The Quick Support console says when it starts and when it stops, also when the viewing ends with the sound on.
- There are two pills on an installed agent: the plain banner (`banner_show`) and the one that can be clicked (`remote.session`). Both follow the sound, both are relabelled in place, and the clock goes on.
- The text follows the fact, not the event: the session has the sound on **and** a capture runs. Frames are sent only while that is true.
- A banner that could not be relabelled is tried again after 2, 5, 15, 30, 60 and 120 seconds and then by the sweep every 30 seconds. The clickable pill is replayed by the prompt host when its program connects again.
- A long name is shortened by its width on the screen, not only by bytes. The limit is 78 columns, a CJK character counts as two. The Windows pill may now be 90% of the screen wide (60% before), which only a long text uses. **The widths are estimates; see the lab row.**
- `banner_show` and `banner_hide` are now carried out in order in the native helper.

## C. Reports

- Id and result are as in the contract. The service counts `n`; the helper only says on, off and "ended".
- The first change goes out at once. Changes within one second after a report wait and become the last state. An on that was not reported yet is always sent, as on and off if it is over by then.
- At most 60 for a segment. If the 59th is an on, the next offs and ons are not reported; the off at the end is the 60th.
- An off is also sent when the helper's connection closes, and when the same session starts again in the same helper.

**What an older server does with it** (read in `apps/api/src/routes/agentWs.ts`): results with an id that starts with `desk-` are checked against a strict schema. An unknown `event` fails it. The server writes a warning to its log and returns: no error to the agent, no acknowledgement, nothing in the database.

**No retry loop:** ids that are not UUIDs are never kept for an acknowledgement. Without a connection the report waits in memory like the clipboard summary. One whose write failed goes to the outbox on disk and leaves it as soon as it is queued again. So an older server sees each report once, or twice after a broken write. Such a late report can arrive after a newer one; `n` gives the order. When the queue in memory is full, a report is lost with a line in the log, also as for the clipboard summary.

## D. Docs

- `remote-access.mdx`, "Audio Streaming": off unless the server allows it, and the person at the device sees it in the notice. No settings page is described.
- `apps/api/src/data/docsIndex.json` is built from the docs but lies under `apps/api`. The two new sentences are not in it. No test asks for it. The other half can run `npx tsx scripts/build-docs-index.ts`. The merge of `main` had a conflict in this file; there it was built again from the merged docs.

## Checks

| Check | Result |
|---|---|
| `go test -race`: `remote/desktop`, `agentapp`, `userhelper`, `sessionbroker`, `ipc`, `promptkinds`, `noticetext`, `prompthost`, `promptcatalog` | ok. Two TLS tests of `agentapp` pass only after a setting of the test machine was taken away |
| `go test -race`: `heartbeat` | two tests fail, see below; all others pass |
| `go vet ./...` linux, darwin; `check-windows-vet.sh` | clean |
| `golangci-lint` v2.12.2 with Go 1.26.12, as in CI | 0 issues |
| `packages/remote-desktop-ui`, full suite | 1,974 passed, 88 files |
| `apps/viewer`, full suite | 140 passed, 11 files |
| `pnpm pre-pr` | 61 passed, 1 failed: the API type check, killed for lack of memory |

- The two `heartbeat` tests are `TestPrincipalClaimFromInstalledReceipt` and `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent`. Both fail the same way on plain `main` here, each time. The first passes when it does not run as root. The second stops the stream with `capture_target_ambiguous`; I think that is because the test machine has no desktop session, but did not prove it.
- After the full race run of `heartbeat` only tests changed (one new test, linter fixes) and `main` was merged again, which brought docs pages only. The sound, banner and indicator tests ran again after that.
- `packages/remote-desktop-ui` and `apps/viewer` have no changes from this round.

**The sentence to replace in the pull request text** ("a decision on settings around remote sound") was not in it. The new sentence is in the summary.

**Review:** one in-session reviewer subagent, which read the code and ran nothing. Seven findings. Fixed, each with a test: messages of the banner carried out in any order; a start that could wait for the retries of another notice; a relabel that could go to another helper than the one with the pill; tests that did not notice missing wiring. Fixed without a test, because it is Windows drawing: the width of the pill. Left: a report is lost when the queue is full (the brief wants the behaviour of the clipboard summary), and a failed update of the clickable pill is made good by its replay, not by a retry.

**Seen red.** The code was written before most of the tests. So each test was shown to fail by breaking the line it is for:

| Line | Test that failed |
|---|---|
| `session_webrtc.go`: `policy.AudioHostToViewer && canCaptureAudio()` | `TestNoSoundWithoutThePolicy` |
| `session_audio.go`: `if s.audioTrack == nil \|\| ac == nil {` | `TestNoCaptureWithoutATrack` |
| `session_audio.go`: `a.running && !a.gone` | `TestSoundIsReportedWhileItCanBeHeard` |
| `session_audio.go`: `&& !a.stopped` | `TestSoundOnAtTheEndIsReportedOff` |
| `session_audio.go`: `if !s.audio.sounding.Load() {` | `TestAudioReachesTheViewerWhileItIsOn` |
| `session_audio.go`: `s.audio.stopped = true s.updateSounding()` | `TestSoundOnAtTheEndIsReportedOff` |
| `session_audio.go`: `tell := s.audioEnabled.Swap(false) s.updateSounding()` | `TestSoundIsReportedWhileItCanBeHeard` |
| `session_audio.go`: `on && n >= 2 {` | `TestASlowReceiverOfSoundReports` |
| `session.go`: `s.reportAudioEnded()` | `TestSoundIsReportedWhileItCanBeHeard` |
| `session_policy.go`: `if r.AudioHostToViewer != nil { p.AudioHostToViewer = *r.AudioHostToViewer }` | `TestSoundPolicyInBothDecoders` |
| `handlers_desktop.go`: `policy.AudioHostToViewer = v` | `TestSoundPolicyInBothDecoders` |
| `desktop_session_audio.go`: `if seg.unreported {` | `TestSoundChangesWithinASecondArePutTogether` |
| `desktop_session_audio.go`: `if wait := time.Until(seg.lastSent.Add(soundReportSpacing)); wait > 0 {` | `TestSoundChangesWithinASecondArePutTogether` |
| `desktop_session_audio.go`: `if seg != nil && seg.id != in.SegmentID {` | `TestSoundEndsWithItsSegmentOrItsHelper` |
| `desktop_session_audio.go`: `if key.helperID == helperID {` | `TestSoundEndsWithItsSegmentOrItsHelper` |
| `desktop_session_audio.go`: `if !h.desktopOwnerMatches(notice.SessionID, session.SessionID) {` | `TestSoundStateIsTakenOnlyFromTheOwningHelper` |
| `desktop_session_audio.go`: `\|\| !clipboardSegmentIDPattern().MatchString(notice.Audio.SegmentID)` | `TestSoundStateIsTakenOnlyFromTheOwningHelper` |
| `desktop_session_audio.go`: `if session.IsClosed() {` | `TestAClosedHelperSendsNoSound` |
| `sound_notice.go`: `slices.SortFunc(ids, func(x, y string) int { return b.shown[x].order - b.shown[y].order })` | `TestEveryBannerNamesTheSoundOfAnySession` |
| `sound_notice.go`: `StartedAtUnixMs: rec.startedAtMs}` | `TestBannerSaysThatTheComputerCanBeHeard` |
| `sound_notice.go`: `for _, d := range delays {` | `TestAFailedSoundNoticeIsTriedAgain` |
| `banner_reliability.go`: `h.relabelNotices()` | `TestAFailedSoundNoticeIsTriedAgain` |
| `remote_prompts.go`: `Hearing: h.sound.anyOn,` | `TestSessionIndicatorSaysThatTheComputerCanBeHeard` |
| `remote_prompts.go`: `h.indicators.add(p)` | `TestSessionIndicatorSaysThatTheComputerCanBeHeard` |
| `handlers_support_viewing.go`: `previousAudio(sessionID, audio)` | `TestSupportViewingObserverIsPokedBySound` |
| `consent_gate.go`: `if hearing { sentence` | `TestBannerLabel` |
| `display_text.go`: `noticetext.Shorten(name, noticetext.MaxColumns-noticetext.Columns(sentence))` | `TestBannerSentence` |
| `remote_sound.go`: `noticetext.Columns(title) <= noticetext.MaxColumns \|\|` | `TestSessionTitleSaysThatTheComputerCanBeHeard` |
| `support_indicator.go`: `} else if hearing && !i.heard {` | `TestSupportIndicatorSaysThatTheComputerCanBeHeard` |
| `support_indicator.go`: `if i.heard {` | `TestSupportIndicatorSaysThatTheComputerCanBeHeard` |
| `broker.go`: `ipc.TypeDesktopClipboardSummary, ipc.TypeDesktopSessionAudio, ipc.TypeDesktopLeaseRenew,` | `TestShouldForwardUnsolicitedHelperMessage` |
| `linux_desktop_inbound.go`: `case ipc.TypeDesktopSessionAudio:` | `TestLinuxDesktopInbound_SessionAudioIsQuiet` |
| `heartbeat.go`: `SetSessionClosedHandler(h.helperConnectionClosed)` | `TestTheBrokerEndsTheSoundOfAHelperItDropped` |
| `desktop_session_audio.go`: `h.endHelperSound(session) h.handleHelperSessionClosed(session)` | `TestAClosedHelperSendsNoSound` |
| `desktop_session_audio.go`: `(final \|\| seg.n < maxSoundReports-1)` | `TestSoundReportsAreLimitedAndTheLastStateGetsOut` |
| `handlers_desktop_helper.go`: `audioHostToViewer := policy.AudioHostToViewer` | `TestStartDesktopViaHelperPassesTheSoundPolicy` |
| `remote_prompts.go`: `go h.refreshSoundNotice()` | `TestShowingAnIndicatorDoesNotWaitForAFailedNotice` |
| `sound_notice.go`: `if session == nil \|\| session.IsClosed() {` | `TestSoundNoticeGoesToTheHelperThatDrawsThePill` |
| `client.go`: `c.banners.do("banner_show",` | `TestBannerMessagesAreCarriedOutInOrder` |
| `client.go`: `c.wireDesktopAudioReports(c.conn.SendTyped)` | `TestRunTearsDownPerRunGoroutinesWhenTheConnectionDrops` |
| `support_indicator.go`: `hearing: hb.SupportSoundOn,` | `TestSupportIndicatorReadsItsFactsFromTheHeartbeat` |

41 lines. Five survived at first. One of them was not needed and is gone; the other four got a test. One of the four had looked caught, but the test that failed is one that also fails on `main` here.

## Not verified

- **No real device.** The Windows pill, Breeze Assist and the capture were not run.
- No start with the other half; there is no server yet that sends the block.
- The result of the security review comment and of CI was not waited for.
- Left to CI: the API type check (it runs out of memory here), the whole API unit suite, the whole web suite, the integration tests.

## Lab rows to add

Play a tone on the device. "Pill" is the notice at the top of the screen.

| Device | Do | Must be seen and heard |
|---|---|---|
| Windows, `hostToViewer: false` | Connect | No "Remote audio" entry. Picture and input work. The pill says "... is connected" and nothing more. No `session_audio` result |
| Windows, no `audio` block (older server) | Connect | The same |
| Windows, `hostToViewer: true`, installed agent without Breeze Assist | Switch the sound on, then off | The pill gets "and can hear this computer" within a second and loses it again. It does not blink or move to a new place, and the clock goes on |
| the same with Breeze Assist | Switch on and off | The same. With a name of 40 characters or more the sentence is whole |
| the same with the prompt kind `remote.session` on | Switch on and off, open the pill, press "End session" and then "Keep session" | The title follows the sound. The question works as before |
| the same, Windows language German or Turkish | Switch on | The clickable pill has the sentence in that language |
| Windows, scaling 200% and a screen of 1920 pixels, a long name | Switch on | The name is cut with "...", the sentence is whole, also with the clock beside it |
| Windows, policy without the indicator | Switch on | No pill at any time. The reports are sent |
| Quick Support on Windows | Switch on, off, on, then end the session | The pill "... is viewing your screen and can hear this computer" and the console lines. At the end the console says that the technician can no longer hear the computer and no longer views the screen |
| Windows Server with two user sessions, two viewers | One viewer switches the sound on, then the second one too, then the first off, then the second off | Both pills name the sound from the first on to the last off |
| Windows, sound on | The user signs out | The pill of that user goes. An off for the old segment. When the viewer comes back on the sign-in screen, a new segment starts with `n` 1 |
| Windows, sound on | Switch to another user session in the viewer | An off for the old segment, an on for the new one. The pill in the new session names the sound |
| Windows, sound on | Unplug the playback device | The entry goes off, the pill loses the sentence, one off |
| Windows, sound on | End the helper process in the task manager | One off. The pill of the next start is right |
| Windows, sound on | Cut the agent's connection to the server for a short time, switch off meanwhile, connect again | The off arrives after the reconnect |
| any server of the previous release | Switch cannot be allowed there | No entry, no pill sentence, no errors |

## Decisions for the owner

1. **The notice is about the device, not about one session.** With two viewers in two user sessions, both pills name the sound when one of them has it on. That is how the brief reads. On a terminal server the second user then reads it about a technician who does not hear anything.
2. **The limit of 60 counts for a segment**, not for the whole server session: a reconnect starts at 1 again, as the id needs it.
3. **At the limit the sound counts as on until the end of the segment.** The reports then say on for too long, never too short.
4. **The sentence of the clickable pill is in the agent** (`promptkinds/remote_sound.go`, eight languages) and not in the prompt catalog, because the catalog has to be the same file as the one in `packages/shared`. It can move there later. The translations were not checked by native speakers.
5. **When a technician reconnects, the pill shows the new session's start time**, as before.
6. **Nothing is reported when the agent service itself is stopped with the sound on in a helper.** The clipboard summary behaves the same.
