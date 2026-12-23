# Hand-off, round 2: remote sound (#12354)

**Pull request:** #15198, https://github.com/LanternOps/breeze/pull/15198 (open, not a draft, base `main`, tip `5c782e5ab3`). Not merged, issue not closed. The hand-off of round 1 is on `handoff/cloud-12354-remote-sound`; its lab table is replaced by the one below.

## The seven points

### 1. An audio section without PCMU

- **Agent** (`audio_offer.go`): the agent rewrites the audio sections of the offer before pion reads it. The first audio section keeps PCMU only, if it has it. Every other audio section is refused in the answer (port 0), and the session has no audio track then, so nothing can fail later.
- **Tests start a whole session** (`StartSession` with a fake screen and encoder), then wait for a picture packet and an answer on the control channel. 24 offers, among them: only Opus, only G722, no known codec, refused already (port 0), a payload type without a mapping, too large or no number, no codec at all, a broken port, protocol, connection line or header extension, no `mid`, the `mid` of the video section, sendonly, inactive.
- With the old behaviour put back, 12 of the first 19 offers failed. "Only Opus" and "only G722" gave the message from your brief.
- **Audio section first in the bundle** (found by the review): when that one is refused, the next section takes over how to connect. Tested with four offers, each with and without capture.
- **Viewer**: the section is added only when `RTCRtpReceiver.getCapabilities('audio')` lists PCMU. Missing, null or throwing: no section.
- Real Chromium against the agent with an offer cut down to Opus: connected, no entry, no error.

### 2. "On" that could not be switched off

- "No sound" after a click is stored as off. After an automatic restore the choice stays, with one notice for that connection.
- An answer counts for the click for 10 seconds. A capture that ends later (a headset is unplugged) does not take the choice away. See decision 1.

### 3. A refused `play()`

- Refused after a restore: the entry is off, the choice stays, the next click plays. Refused after a click: stored as off. A refusal that comes late, after a newer click, does not count for that click.
- The docs say that a browser may need the click.
- **A real refusal was not seen.** Headless Chromium played the sound without a click, also with its strictest autoplay setting. The rule is tested with a fake element only.

### 4. The clock during a pause

It did grow, but not where the brief expected it: a short pause is the bad one. Chromium against the agent's own encoder and track. A burst every 250 ms, its pitch says when it was made. Milliseconds from the capture to the page:

**Before the change**

| Pause | Pause made by | Before the pause | First 2 s after | 10 s later | Worst |
|---|---|---|---|---|---|
| 1 s | switched off | 72 | 57 | 467 | 886 |
| 1 s | no delivery | 72 | 43 | 464 | 860 |
| 1.5 s | switched off | 70 | 48 | 497 | 945 |
| 1.5 s | no delivery | 68 | 52 | 473 | 880 |
| 2 s | switched off | 72 | 42 | 43 | 59 |
| 2 s | no delivery | 65 | 55 | 54 | 56 |
| 3 s | switched off | 76 | 46 | 46 | 51 |
| 3 s | no delivery | 70 | 57 | 51 | 57 |
| 5 s | switched off | 70 | 44 | 43 | 48 |
| 5 s | no delivery | 71 | 48 | 68 | 73 |
| 30 s | switched off | 70 | 50 | 48 | 58 |
| 30 s | no delivery | 68 | 49 | 49 | 53 |
| 5 min | switched off | 70 | 53 | 53 | 57 |
| 5 min | no delivery | 64 | 62 | 60 | 70 |

After 1 and 1.5 seconds the delay grew for about 20 seconds and was back to normal after about 25. From 2 seconds on Chromium does not take the late frames for jitter.

**With the change (the RTP time goes on)**

| Pause | Pause made by | Before the pause | First 2 s after | 10 s later | Worst |
|---|---|---|---|---|---|
| 1 s | switched off | 72 | 63 | 63 | 68 |
| 1 s | no delivery | 75 | 73 | 73 | 77 |
| 1.5 s | switched off | 73 | 63 | 68 | 70 |
| 1.5 s | no delivery | 72 | 71 | 71 | 74 |
| 2 s | switched off | 75 | 70 | 71 | 77 |
| 2 s | no delivery | 75 | 76 | 72 | 76 |
| 3 s | switched off | 72 | 75 | 73 | 75 |
| 3 s | no delivery | 72 | 74 | 68 | 74 |
| 5 s | switched off | 74 | 68 | 67 | 69 |
| 5 s | no delivery | 70 | 68 | 69 | 74 |
| 30 s | switched off | 73 | 73 | 72 | 77 |
| 30 s | no delivery | 75 | 75 | 75 | 79 |
| 5 min | switched off | 75 | 77 | 74 | 77 |
| 5 min | no delivery | 66 | 68 | 67 | 73 |

Each row is one run. The pauses are real, no fake clock was used.

**`PrevDroppedPackets` or only the time?** Both keep the delay in place (1 s to 30 s: 49 to 73 ms after 10 seconds with `PrevDroppedPackets`). With it the receiver counted 49 lost packets in one of four runs. With only the time it counted 0 in four of four. So only the time moves: an empty `Sample` with a duration does that in pion.

A gap of 100 ms or more counts as a pause.

### 5. COM on Windows

- `audio_capture.go` has no build tag and holds the order: lock the thread, initialise COM, open, report to `Start`, read, close, uninitialise, unlock. All on one goroutine. `Stop` signals and waits.
- `S_OK` and `S_FALSE` owe a `CoUninitialize`. `RPC_E_CHANGED_MODE` is usable and owes none. Other failures end the start.
- A `Start` that fails has released everything before it returns.
- Tests with a fake device: ends by itself (device gone, buffer cannot be given back, too many failed reads), `Stop` in each phase, `Stop` while it gives everything back, both failed starts, the three COM results, `ended` once and never after `Stop`. The fake also fails when a call comes from another goroutine or after the thread was given back.
- `audio_windows.go` now has only the calls themselves. It is compiled and vetted here, **not run**.

### 6. The relay limit

- `user-quota` is 9 in the four places, with a comment that says why. The test wants the same value everywhere, at least 9.
- `docsIndex.json` is generated again. It also picked up changes to other docs pages that were on `main` without it.

Relay test with a limit of 9, relay candidates only, 16 runs each:

| Offer | Relay addresses |
|---|---|
| 2 sections | UDP and TCP for each section in 16 of 16 |
| 3 sections | UDP and TCP for each section in 16 of 16 |
| 3 sections, `max-bundle` | UDP and TCP for the one section in 16 of 16 |

TLS was not part of it, so 6 of the 9 were used at most.

### 7. Small things

- The comment in `remoteAudio.ts` and the docs say that an older agent can show an entry that stays silent.
- The docs say what happens when the default output changes during a session.
- `linearToMulaw(-32768)` gives 0x00, the largest negative value of G.711. The test checks both ends.

## Checks

All on the tip, after the one merge of `main`:

| Check | Result |
|---|---|
| `go test -race ./internal/remote/desktop/...` | ok, 2 packages |
| `go vet ./...` linux, darwin; `check-windows-vet.sh` | clean; the unsafe pointer baseline matches (15 files) |
| `golangci-lint` v2.12.2 with Go 1.26.12, as in CI | 0 issues |
| `packages/remote-desktop-ui`, full suite | 1,955 passed, 88 files |
| `apps/viewer`, full suite | 140 passed, 11 files |
| `apps/web`, `vitest run remote` | 1,512 passed, 78 files |
| Type checks of the three | clean |
| `apps/api`: `src/config` and the docs index test | 82 files. 80 passed at once. `validate.test.ts` and `proxyTrustBootCheckWiring.test.ts` failed first because of a setting of the test machine; without it both pass (941 tests) |
| `apps/api`, `vitest run contract` | 9,480 passed, 3 skipped, 285 files |

`pnpm pre-pr` was not run again as a whole.

**Lines broken once:** 100 (41 in the offer, 26 in the capture, 7 in the pause, 4 in the encoder, 22 in the viewer). In the end a test fails for each. 20 survived at first: 15 got a test, 5 showed code that was not needed, which is gone.

**Review:** one in-session reviewer subagent, which read the code and ran nothing. Nothing critical, six findings. Five fixed, each with a test that failed first or a sharper test: a refused section that leads the bundle, `a=cryptex`, a payload type or port that is not valid, a missing last line end, a fake device that did not check what its comment said. The sixth is decision 2.

## Refused calls

None. All writes went through REST. The comment `@strix-security review` was posted after the last push.

## Not verified

- **No real device**, and no WebView2, WKWebView or WebKitGTK. Only headless Chromium.
- A browser that really refuses `play()`.
- No relay over the internet, no `turns:` (TLS) relay.
- The result of the security review comment and of CI was not waited for.
- Left to CI: the API type check (it runs out of memory here), the whole API unit suite, the whole web suite, the integration tests.

## Lab table

Before: play a 1000 Hz tone on the device. Have a tuner app or a spectrum view at the technician's side. "Viewers" means the Windows viewer, the macOS viewer and the browser page; do each row with all three.

| Device | Do | Must be seen and heard |
|---|---|---|
| Windows at 44.1 kHz | Connect. Open "More options", switch on "Remote audio" | The entry is there and off. After the click the tone is heard at 1000 Hz (not 1087) |
| same | Switch off, then on again | Silence, then the tone |
| same | **Sound off for 5 minutes, then on** | The tone is there at once. How late is it? No later than before the pause |
| same | Pause the tone on the device for 1 second, a few times | The tone does not get later |
| same | With the sound on, cut the network until the viewer reconnects | The tone comes back without a click, the entry is on |
| same | With the sound on, switch the monitor, then the user session | The tone goes on, or comes back without a click |
| same | With the sound on, switch to VNC or WebSocket and back | No entry and no sound there. Back on WebRTC the tone returns |
| same | With the sound on, end the session and connect again | The entry is on by itself. In a browser it can be off: then one click plays the tone, and the choice was not lost |
| same | With the sound off, end the session and connect again | The entry is off, silence |
| same | **10 sessions one after the other, with the sound on** | The handles and the memory of the helper process do not grow |
| Windows at 48 kHz | Connect, switch on | The tone at 1000 Hz |
| same | **With the sound on, disable or unplug the playback device (the capture ends by itself), wait, then end the session** | The entry goes off with "This device has no sound output that can be heard here." The picture stays. The helper process does not crash; see the agent log for "Audio capture lost, stopping it" |
| same | **Plug a headset in during the session, so that it becomes the default output** | The sound stays with the old output. After a new connection the sound of the headset is heard |
| Windows Server without a playback device | Connect, switch on | The entry goes off with the same notice. The picture stays |
| same | **One click on the entry, then a new connection** | After the click the notice. With the new connection no notice, the entry is off |
| macOS | Connect | Picture and input work. No "Remote audio" entry |
| Linux | Connect | Picture and input work. No "Remote audio" entry |
| Windows, agent of the previous release | Connect, switch on | The entry is there and the tone is heard, up to 8.8 % too high at 44.1 kHz. No notice when there is no playback device |
| macOS and Linux, agent of the previous release | Connect, switch on | The entry may be there but nothing is heard. The picture stays |
| Any, new agent with the viewer of the previous release | Connect | As before: picture and input, no entry |

## Decisions for the owner

1. **"No sound" more than 10 seconds after the click keeps the choice.** Taken because then a sound output went away; it is no answer to the click. Without this rule an unplugged headset would switch the sound off for the next sessions, too.
2. **A capture thread that hangs for 100 ms or more counts as a pause**, although Windows keeps up to 200 ms of sound for it. The sound can then have a short gap. A higher limit would leave short silences late. Taken: 100 ms.
3. **The total limit of the relay stays at 1000 allocations.** One viewer can now hold up to 9 of them for a short time instead of 4. For a very busy relay the total can become the limit first.
4. **Sound that ends does not come back in the same session**, and a changed default output is not followed. The docs say so. Following the output is separate work.
