# Hand-off: remote sound (#12354)

**Pull request:** #15198, https://github.com/LanternOps/breeze/pull/15198 (open, not a draft, base `main`, tip `f5927b7fa6`). Not merged, issue not closed.

**Premise:** held. The offer had no audio section, the viewer set its track handler after `setRemoteDescription`, and the agent dropped the fraction when it converted 44.1 kHz.

## Answers the brief asks for

### What the third section does to the offer

Chromium 159, local relays, offer after gathering:

| ICE servers | 2 sections | 3 sections | 3 sections, `max-bundle` | Candidates for each section |
|---|---|---|---|---|
| none | 5,636 characters | 6,678 | 6,474 | 1 |
| 1 relay (UDP and TCP) | 6,130 | 7,419 | 6,721 | 3 |
| 3 relays | 6,624 | 8,157 | 6,967 | 5 |
| 1 relay and a STUN server that never answers | 6,132 | 7,413 | 6,722 | 3 |

- The limit of the API is 65,536 characters.
- With the default policy the browser gathers a full set for each section: three sets instead of two. With `max-bundle` it gathers one.
- The last candidate came at the same time with two and with three sections. Chromium never reported "gathering complete" in this test setup, with any policy, so the time to "complete" is **not measured**. The viewer waits at most 3 seconds for it.
- In the size table the TCP relay was not reached, because Chromium could not open it in this setup. The relay test below did reach it.

### What it costs on the relay

The shipped relay configuration allows 4 allocations for one user name. Each viewer connection has its own user name. One relay over UDP and TCP needs 2 for each section: 4 before, 6 now, 2 with `max-bundle`.

Test with a limit of 4, relay only, 16 runs each:

| Offer | Relay addresses of the video section |
|---|---|
| 2 sections | UDP and TCP in 16 of 16 |
| 3 sections | UDP and TCP in 9 of 16, only UDP in 7 of 16, never none |
| 3 sections, `max-bundle` | UDP and TCP in 16 of 16 |

After the answer everything runs over the video section, so in those 7 runs the spare TCP path was missing.

### Is `max-bundle` safe?

Not for every viewer, so **the policy is unchanged**. Chromium was connected to an answering peer built with each pion version that a release of the agent had (v3.3.6 and v4.2.9 to v4.2.29, 17 versions), with and without an audio track. Checked: connected, video packets, audio packets, control channel.

| Offer | Result |
|---|---|
| default | works with all 17 |
| `max-bundle` as Chromium writes it | works with all 17 |
| `max-bundle` with `a=bundle-only` and port 0 | the control channel never opens with 4.2.9, 4.2.11, 4.2.12, 4.2.13 and 4.2.15 (agents v0.10.1 to v0.87); works with the other 12 |

The last form was made by editing Chromium's offer. Whether WebKitGTK or WKWebView writes it was not tested.

### Real order of events (Chromium against the agent's peer connection, not in the repo)

A page with the package's `connectWebRTC` and `RemoteAudio`; the agent side was the desktop package itself with a 1000 Hz tone at 44.1 kHz.

1. `setRemoteDescription` called, video track, audio element handed over, `setRemoteDescription` returned.
2. `connectWebRTC` resolved while the control channel was still connecting. Remembered sound was switched on at that point and the agent got the message when the channel opened.
3. 50 packets a second, 1000 Hz heard. After switching off, 0 packets.
4. No playback device: the button went off, one notice. An agent that cannot capture: no audio track event, no entry.

### Where the catalog is translated

`strings/en.ts` is translated nowhere today, so the new text is only there.

## Checks

| Check | Result |
|---|---|
| `go test -race ./internal/remote/desktop/...` | ok, 2 packages |
| `go vet ./...` linux, darwin; `check-windows-vet.sh` | clean; the unsafe pointer baseline matches (15 files) |
| `golangci-lint` v2.12.2 with Go 1.26.12, as in CI | 0 issues |
| `packages/remote-desktop-ui`, full suite | 1,945 passed, 88 files |
| `apps/viewer`, full suite | 140 passed, 11 files |
| `apps/web`, `vitest run remote` | 1,512 passed, 78 files |
| Type checks of the three | clean |
| `apps/api`, `vitest run contract` | 9,480 passed, 3 skipped, 285 files |
| `pnpm pre-pr` | 59 passed, 2 failed, see below |
| After the last merge of `main` (it touched no file of this change) | vet, Windows build and the sound tests with `-race`: ok. The full suites were not run again |

`pre-pr` failures: the API type check ran out of memory and is left to CI (no API file is changed). The Go linter needs `pcap.h`, which is not installed here; the same command with `CGO_ENABLED=0`, as in CI, gives 0 issues.

Left to CI: the whole API unit suite, the whole web suite, the integration tests, the API type check.

### Seen red

- The encoder tests, before the encoder existed (a compile error, not a failed assertion).
- `TestLinearToMulaw_KnownValues`: its expected values for +4 and -4 were wrong. It had only been built for Windows, where CI does not run it. Corrected to the G.711 values.
- `TestAnswerWithoutCaptureOffersNoSound`: pion answers `sendonly` even without a track. That is why the agent now stops such a section before it answers.
- **The viewer tests were written after the viewer code.** They were then run against the viewer code of `main`: 16 failed, each for the missing behaviour.
- The two tests added after the review (failed reads in a row; two tracks before adoption) were seen red by breaking their line. The monitor switch test was not seen red: nothing in that path changed.

### Lines broken one at a time

Agent (`agent/internal/remote/desktop`):

| Broken | Test that failed |
|---|---|
| encoder: the rest of the rate is dropped | `TestPCMUEncoderKeepsThePitchAndTheRate`, `TestPCMUEncoderSilenceShiftsNothing` |
| encoder: no clamp | `TestPCMUEncoderClampsAndIgnoresNaN` |
| encoder: the count is not reset | `TestPCMUEncoderSilenceShiftsNothing` |
| encoder: silence writes nothing | `TestPCMUEncoderSilenceShiftsNothing`, `TestPCMUEncoderClampsAndIgnoresNaN` |
| encoder: no guard for not-a-number | **none**: converting it gives 0 on this processor anyway; kept for others |
| one lost-device code removed | `TestAudioCaptureLost` |
| no limit for failed reads in a row | `TestCaptureErrorsInARowEndTheCapture` |
| `audioCaptureSupported` true on Linux | `TestAudioTrackOnlyWhereSoundIsCaptured` |
| audio section without a track not stopped (2 places) | `TestAnswerWithoutCaptureOffersNoSound` |
| audio section with a track stopped | `TestAnswerCarriesAudioWhenOffered`, `TestAudioReachesTheViewerWhileItIsOn` |
| capturer not released after a failed start | `TestAudioThatFailsToStart` |
| capturer kept when the session ended meanwhile (2 places) | `TestAudioOfASessionThatEndsWhileTheCaptureStarts`, `TestAudioLifetimeIsRaceFree` |
| frames sent while the sound is off | `TestAudioReachesTheViewerWhileItIsOn` |
| no answer to a switch-on without sound | `TestAudioThatFailsToStart`, `TestAudioWithoutACapturer`, `TestAudioThatEndsLater` |
| no message when the capture ends | `TestAudioSwitchedOnWhileTheCaptureStarts`, `TestAudioReachesTheViewerWhileItIsOn` |
| the end of the capture not recorded | `TestAudioThatEndsLater`, `TestAudioThatFailsToStart`, `TestAudioWithoutACapturer` |
| no message once the session has stopped | **none**: the condition was not needed and was removed |

Viewer (`packages/remote-desktop-ui`), first failing test:

| Broken | Test that failed |
|---|---|
| audio transceiver not added | offers a receive-only audio section after the video one |
| hook not called | delivers a track that comes while the answer is being applied, once |
| no check for the same track; element not muted (2) | makes one muted element for one track, also when its event comes twice |
| nothing sent when the channel opens | remembered sound is told to the agent when a channel that is still opening opens |
| old element not stopped | sound that was on is on again on the next connection, without a click |
| old channel still listened to | the old channel is not listened to any more |
| a remembered choice undoes a click | what was remembered does not undo a click |
| refusal of a replaced element counted | a play() that ends because its connection was replaced is no refusal |
| refusal still remembered as on | a refused play() turns the button off, is not remembered and stops the agent |
| the device's "no sound" not kept, not cleared by a click, agent state not reset (3) | a device without sound: the button goes off with a notice, the choice stays, a click asks again |
| message sent every time | starts off: the entry is there, nothing is heard and the agent sends nothing |
| element not unmuted | a click switches the element, the agent and the remembered choice, on and off |
| early sound not attached on adoption | sound that arrived before the attempt was adopted gives the entry, switched off |
| stale attempt's sound not stopped (2 places) | a stale attempt shows no entry, stops its sound and leaves that of the newer one alone |
| failed attempt's sound not stopped (2 places) | an attempt that throws stops its sound; an attempt that returns null stops its sound |
| first of two early tracks not stopped | of two tracks that arrive before the attempt is adopted, the first is stopped (added because this one survived at first) |
| sound not detached with the picture | a failed attempt of a reconnect stops its sound, and the entry is gone |
| no notice | stays remembered on a device that has no sound output |
| choice kept for another device; for a session without a device id (2) | a session on another device does not take the sound over; nor does one without a device id |
| remembered choice not restored | is told to the agent once a control channel that is still opening opens |
| sound not stopped on unmount | an unmount stops the sound |

## Review

One in-session reviewer subagent, which read the code and ran nothing. No blocking finding, six small ones: five fixed, one left (a hook for tests in the session's audio state). Details are in the pull request comment.

## Refused calls

None. All writes went through REST. The comment `@strix-security review` was posted after the last push. Its result was not waited for, and neither was CI.

## Not verified

- **No real device.** The Windows capture code is compiled and vetted, never run here. That includes the notice when a capture ends, and a Windows Server without a playback device.
- No WebView2, WKWebView or WebKitGTK. Only headless Chromium.
- No relay over the internet, and the `turns:` (TLS) relay was not part of any test.
- The full suites were not run again after the last merge of `main`.

## Lab table

Before: play a 1000 Hz tone on the device. Have a tuner app or a spectrum view at the technician's side. "Viewers" means the Windows viewer, the macOS viewer and the browser page; do each row with all three.

| Device | Do | Must be seen and heard |
|---|---|---|
| Windows at 44.1 kHz | Connect. Open "More options", switch on "Remote audio" | The entry is there and off. After the click the tone is heard at 1000 Hz (not 1087) |
| same | Switch off, then on again | Silence, then the tone |
| same | With the sound on, cut the network until the viewer reconnects | The tone comes back without a click, the entry is on |
| same | With the sound on, switch the monitor, then the user session | The tone goes on, or comes back without a click |
| same | With the sound on, switch to VNC or WebSocket and back | No entry and no sound there. Back on WebRTC the tone returns |
| same | With the sound on, end the session and connect again | The entry is on by itself. In the browser see decision 5 |
| same | With the sound off, end the session and connect again | The entry is off, silence |
| Windows at 48 kHz | Connect, switch on | The tone at 1000 Hz |
| same | With the sound on, disable or unplug the playback device | The entry goes off with "This device has no sound output that can be heard here." The picture stays |
| Windows Server without a playback device | Connect, switch on | The entry goes off with the same notice. The picture stays |
| macOS | Connect | Picture and input work. No "Remote audio" entry |
| Linux | Connect | Picture and input work. No "Remote audio" entry |
| Windows, agent of the previous release | Connect, switch on | The entry is there and the tone is heard, up to 8.8 % too high at 44.1 kHz. No notice when there is no playback device |
| macOS and Linux, agent of the previous release | Connect, switch on | The entry may be there but nothing is heard. The picture stays |
| Any, new agent with the viewer of the previous release | Connect | As before: picture and input, no entry |

## Decisions for the owner

1. **Relay limit.** Taken: leave it. A third section can cost the video section its spare TCP relay address (see above). Options: raise `user-quota` from 4 to 6 (to 9 with a TLS relay), or `max-bundle` only in Chromium-based viewers. I recommend the higher quota.
2. **Sound that ends does not come back in the same session.** Taken: the technician reconnects; the docs say so. An agent that starts the capture again on the next click would be a later change.
3. **A change of the default output on the device is not followed** while the old output still exists. This is as before.
4. **The remembered choice stays on for a device that has no sound output**, as the brief asks. So the notice comes on each connection to that device, and there it cannot be switched off for good.
5. **A browser may refuse sound without a click.** Then a refused start is not remembered, as today, so on the browser page remembered sound can be lost on a connection that starts without a click on the page.
6. **The agent captures for every viewer**, also for one that offers no audio section. This is as before.
7. **Two more Windows errors end the capture** (audio service stopped, resources invalidated), and so do about two seconds of failed reads in a row.
