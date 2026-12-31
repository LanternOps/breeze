# BitLocker Suspend Before Restart — Agent Implementation Plan (pull request 2)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When a restart command carries `suspendBitLocker: true` (server-only, #13063), the Windows agent suspends BitLocker on a PIN- or startup-key-protected system volume for up to 2 restarts immediately before the OS restart, refuses the restart if it cannot read or suspend, switches protection back on afterwards, and reports every outcome as an acknowledged event.

**Architecture:** A leaf package `restartsuspend` holds the state machine, record and outbox, and talks to BitLocker only through a `Volume` interface. A new `bitlockerwmi` package implements `Volume` with in-process WMI calls through go-ole; its error classification is plain Go and tested on Linux. `tools` and `patching` call `restartsuspend.Default()` (the `flashguard` pattern) before their OS restart. The heartbeat wires the production dependencies, runs the switch-back check, and carries events until the server acknowledges them.

**Tech Stack:** Go 1.26; stdlib `testing`; `github.com/go-ole/go-ole` v1.3.0 (already a dependency).

**Spec:** `docs/superpowers/specs/devices/2026-12-04-bitlocker-suspend-before-restart-spec.md`.

**Code state:** main at `3fd57bb21` (2026-12-04). Re-check the line numbers after rebasing.

## Global Constraints

- The key is read only at the top level of the payload, by its exact name `suspendBitLocker`. Any value other than `true` is a malformed command and is refused.
- Count 2 (`DisableKeyProtectors(2)`). No count setting.
- Suspend only when the system volume has a protector of type 4, 5 or 6.
- No join: if the volume is already suspended by anyone, do nothing and let the restart go ahead. While the firmware guard holds a record, also do nothing and let the restart go ahead. If the guard's record cannot be read, refuse.
- A failed read, a timeout or a failed suspend on a protected volume refuses the restart. "Not installed" (`0x8004100E`, `0x80041010`, `0x80041002`) means the restart goes ahead.
- Timings:
  - restart step: 90 s;
  - `unknown` record grace: 10 min;
  - settle after boot: 10 min;
  - overdue: countdown + 15 min;
  - hard limit: 24 h after suspension;
  - check interval: 5 min, plus once at start.
- Refuse `suspendBitLocker` with a non-zero `delay` on `reboot` and `reboot_safe_mode`.
- No PowerShell in new BitLocker code. `bitlockerguard` is not changed.
- A `PendingRebootRecord` carrying a suspension is written as version 2. Version 1 stays unchanged.
- Events are never dropped and are deleted only on acknowledgement.
- Outcome names are listed in the spec, section E.

## Review Focus

1. **A WMI call that never returns.** Expected: the 90 s bound refuses the restart and the record stays `unknown`. Later calls fail fast until the call returns. (Task 2, Task 1)
2. **The agent restarts between the suspend and the OS restart.** Expected: the record and the outbox are read from disk, and the check reconciles. (Task 1)
3. **`BootId` unavailable after a boot.** Expected: the record is not released and the 24 h limit still applies. (Task 1)
4. **Postpone, then "Restart now", then an agent restart.** Expected: the suspension choice and its owner survive all three. (Task 4)
5. **An older agent restoring a version 2 record.** Expected: the schedule is discarded and never run. (Task 4)

## File Structure

| File | Responsibility |
|---|---|
| Create `agent/internal/restartsuspend/{guard.go,record.go,outbox.go,guard_test.go,record_test.go,outbox_test.go}` | State machine, ticket lock, record, outbox. Leaf: stdlib + `internal/logging` |
| Create `agent/internal/bitlockerwmi/{volume.go,classify.go,classify_test.go,volume_windows.go,volume_other.go}` | `Volume` over WMI; error classification (untagged, Linux-tested) |
| Modify `agent/internal/remote/tools/{types.go,system.go,system_safemode_windows.go,system_safemode_other.go}` + tests | Key parse; restart step in the three immediate restarts |
| Modify `agent/internal/heartbeat/handlers.go` | Pass `cmd.ID` as owner |
| Modify `agent/internal/patching/{reboot_manager.go,reboot_pending.go}` + tests | Options, persistence v2, restart step in `runOSReboot` |
| Modify `agent/internal/heartbeat/handlers_patch.go` | Parse the key for `schedule_reboot` |
| Create `agent/internal/heartbeat/restart_suspend.go` + test | Wiring, check loop, heartbeat events and acknowledgement |
| Modify `agent/internal/heartbeat/{heartbeat.go,handlers_uninstall.go}` | Payload/response fields; uninstall resume |
| Modify `.github/workflows/ci.yml` (Test Agent (Windows) package list) | Add `./internal/bitlockerwmi ./internal/restartsuspend` |
| Modify `apps/docs/src/content/docs/agents/commands.mdx` | The key, refusals, events |
| Fence follow-ups (after #13063 merges): `apps/api/src/services/restartSuspendFence.ts`, `commandQueue.test.ts`, `__tests__/restartSuspendKey.contract.test.ts` | The #13063 review items |

---

### Task 1: `restartsuspend` — state machine, record, outbox

**Interfaces (produces):**

```go
package restartsuspend

type Status struct {
	Installed  bool   // false: namespace/class absent
	Protected  bool   // ProtectionStatus on (1)
	Suspended  bool   // encrypted, protectors disabled
	Remaining  int    // GetSuspendCount; valid when Suspended
	NeedsPIN   bool   // a protector of type 4, 5 or 6 exists
}

type Volume interface {
	Status(ctx context.Context) (Status, error) // error = read failed (never "not installed")
	Suspend(ctx context.Context, count int) error
	Resume(ctx context.Context) error
}

type Deps struct {
	Volume        Volume
	Store         Store // ReadFile/WriteFile(atomic)/Remove
	Now           func() time.Time
	BootSeq       func() (uint64, bool)
	RebootPending func() (bool, error)
	GuardHeld     func() (bool, error)
	InSafeMode    func() bool
	NewID         func() string
}

type Event struct {
	ID, Operation, Outcome, Source, Owner, Error string
	AtUnixMs int64
}

func New(d Deps) *Guard
func Default() *Guard; func SetDefault(*Guard)
func (g *Guard) BeforeRestart(ctx context.Context, owner, source string, grace time.Duration) (*Ticket, Event, error) // error = refuse
func (t *Ticket) Issued()
func (t *Ticket) Failed(ctx context.Context)
func (g *Guard) Check(ctx context.Context)
func (g *Guard) BeforeUninstall(ctx context.Context) error
func (g *Guard) PendingEvents(max int) []Event
func (g *Guard) Acknowledge(ids []string)
```

- [ ] **Step 1: Failing tests.** Fakes: an in-memory `Store`; a fake `Volume` with scripted `Status` and call counters; a settable clock and boot number. Model them on `oemupdates/bitlockerguard/guard_test.go`. One test per row of spec section B, and one per rule of section C:
  - `TestNotInstalledGoesAhead`, `TestOffGoesAhead`, `TestNoPINProtectorGoesAhead`, `TestAlreadySuspendedByAnyoneGoesAhead`, `TestGuardHeldGoesAhead`, `TestGuardUnreadableRefuses`.
  - `TestSuspendWritesRecordBeforeCallAndConfirmsAfter`: the record is `pending` with an operation id when `Suspend` runs, and `suspended` only after the verify read. The event `suspended` carries the operation id.
  - `TestSuspendErrorStatusOnRemovesRecordAndRefuses`.
  - `TestVerifyReadFailedKeepsUnknownAndRefuses` and `TestSuspendTimeoutKeepsUnknownAndRefuses` (step timeout overridden to 10 ms).
  - `TestReadFailedOnProtectedVolumeRefuses`.
  - `TestTicketFailedResumesOnlyOwnSuspension`, `TestTicketIssuedThenSecondRestartSeesSuspendedAndGoesAhead`, `TestSecondRestartWaitsForLock`.
  - `TestUnknownWaitsGraceThenResumesOwnCount2`, `TestUnknownReconcilesOnToClosed`, `TestUnknownOtherwiseReleases`.
  - `TestReadFailureKeepsRecord` and `TestBootSeqUnavailableDoesNotRelease` (Review Focus 3).
  - `TestAfterRestartWaitsSettleAndPending`, `TestSecondBootIsWindowsResume`, `TestAbortedCountdownResumes`, `TestDeadlineResumes`, `TestClockBackResumes`, `TestNoResumeInSafeMode`.
  - `TestCountMismatchReleasesWithoutTouching`, `TestGuardHeldLaterReleasesOwnRecord`, `TestResumeNotVerifiedKeepsRecord`.
  - `TestRecordAndOutboxSurviveNewGuard` (Review Focus 2), `TestOutboxAcknowledgeOldestFirstNeverEvicts`, `TestBeforeUninstallResumesOwn`, `TestUnwiredDefaultRefuses`.
- [ ] **Step 2:** `cd agent && go test ./internal/restartsuspend/...`. Expected: FAIL (no package).
- [ ] **Step 3: Implement.**
  - Atomic writes: CreateTemp, Sync, then `atomicrename.Replace` (the `pamdecline` pattern), in `<data>/restartsuspend`.
  - Lock: a channel semaphore, so `BeforeRestart` can wait with the step deadline.
- [ ] **Step 4:** `go test -race ./internal/restartsuspend/...`. Expected: PASS.
- [ ] **Step 5: Commit.**

### Task 2: `bitlockerwmi` — in-process WMI

**Interfaces:** `func New() restartsuspend.Volume` (Windows: WMI; other: `Status` reports not installed). It also defines `func classify(hresult, scode uint32, text string) errorClass` with the classes `notInstalled`, `readFailed`, `ok`, and `func protectorNeedsPIN(types []uint32) bool`.

- [ ] **Step 1: Failing tests (Linux, `classify_test.go`).**
  - Classification table: `0x8004100E`, `0x80041010` and `0x80041002`, as the HRESULT or the scode, classify as `notInstalled`.
  - The text "Invalid namespace" or "Invalid class" with no code also classifies as `notInstalled`.
  - `0x80041003` (access denied), `0x80070005`, `0x80004005` and timeouts classify as `readFailed`.
  - `protectorNeedsPIN`: `[1]` is false, `[1,3]` is false, `[4]` is true, `[3,5]` is true, `[6]` is true.
  - The method return value: a `ReturnValue` other than 0 is an error that carries the code.
- [ ] **Step 2:** Run and watch it fail.
- [ ] **Step 3: Implement.**
  - `volume_windows.go`, all on one locked OS thread with `CoInitializeEx(COINIT_MULTITHREADED)`, treating S_FALSE and RPC_E_CHANGED_MODE as in `userhelpertask/repair_windows.go`:
    - `WbemScripting.SWbemLocator` and `ConnectServer(".", root\CIMV2\Security\MicrosoftVolumeEncryption)`;
    - `ExecQuery("SELECT * FROM Win32_EncryptableVolume WHERE DriveLetter='<SystemDrive>'")`;
    - instance methods through `ExecMethod_`, with the in-parameters object from `Methods_.Item(name).InParameters.SpawnInstance_()`, reading the out-parameters object `ReturnValue`, `ProtectionStatus`, `SuspendCount` and `VolumeKeyProtectorID` / `KeyProtectorType`.
  - Every variant is cleared and every dispatch released.
  - Calls are bounded with the `systemrestore` `callBounded` pattern (abandoned-call counter, fail fast while one is outstanding).
  - `volume_other.go` reports not installed.
- [ ] **Step 4:** `go test ./internal/bitlockerwmi/... && GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go vet ./internal/bitlockerwmi/... && bash scripts/check-windows-vet.sh`. Expected: PASS and no vet output.
- [ ] **Step 5:** Add `./internal/bitlockerwmi ./internal/restartsuspend` to the "Test Agent (Windows)" package list in `.github/workflows/ci.yml`. Commit.

### Task 3: `reboot`, `force_reboot`, `reboot_safe_mode`

**Interfaces:**

- `func ParsePayloadTrue(payload map[string]any, key string) (bool, error)`: absent or nil gives false; `true` gives true; anything else, `false` included, is an error.
- `Reboot`, `ForceReboot` and `RebootToSafeMode` take `commandID string` as their first parameter.
- The handlers pass `cmd.ID`.

- [ ] **Step 1: Failing tests** (using `recordShutdowns`, `useTestGuard` and a fake `restartsuspend` default):
  - the parse table;
  - no key: one shutdown and no step;
  - key: the step runs before the shutdown with the owner;
  - a refusal: no shutdown;
  - a delay with the key: refused, no step;
  - a shutdown error: `Failed` is called once;
  - force reboot: the same cases;
  - Safe Mode (Windows build, compiled by vet): suspend before `SetSafeBootNetwork`, and a failed flag write calls `Failed`.
- [ ] **Steps 2–4:** run, implement, then `go test -race ./internal/remote/tools/... ./internal/flashguard/... ./internal/heartbeat/... && bash scripts/check-windows-vet.sh`. Update `flashguard/callers_test.go` if it asks.
- [ ] **Step 5: Commit.**

### Task 4: `schedule_reboot`

**Interfaces:**

- `RebootOptions.SuspendBitLocker bool` and `RebootOptions.SuspendOwner string`.
- `PendingRebootRecord.SuspendBitLocker`, `PendingRebootRecord.SuspendOwner` (omitempty), and `pendingRecordVersionSuspend = 2`.
- Manager seams `beforeRestart` and `ticket` taken from `restartsuspend.Default()`.

- [ ] **Step 1: Failing tests:**
  - the step runs at fire time only, before `exec`;
  - a refusal: no exec, the schedule is dropped, `LastError` is set, the attempt is not counted, and no `BeforeOSRestart` runs;
  - an exec error calls `Failed`;
  - a cancel during the step calls `Failed`;
  - the maintenance deadline passing during the step calls `Failed` and drops the restart as a hold;
  - `UserRestartNow` and a postponement keep the option and the owner (Review Focus 4);
  - a schedule with the option persists as version 2 and restores with the owner;
  - a version-1 record without the fields restores with the option off;
  - a version-2 record read by a version-1 reader is refused (Review Focus 5; simulate with `pendingRecordVersion` checks);
  - handler parsing: `true`, absent, and `"yes"` (error, nothing scheduled).
- [ ] **Step 2:** Run and watch it fail.
- [ ] **Step 3: Implement.**
  - Carry the two fields at every `RebootOptions{` rebuild (:291, :549, :928, `reboot_pending.go:600`, `handlers_patch.go:341`) and in `persistPendingLocked`.
  - In `runOSReboot`, before the history append (:1034): unlock, run the step, re-lock, then re-check stopped/generation and `holdOverdueLocked`.
  - On a refusal: `dropPendingLocked`, `LastError`, `tellOSRestartFailed`.
  - At the exec error branch (:1090): `ticket.Failed`. On success: `ticket.Issued`.
- [ ] **Step 4:** `go test -race ./internal/patching/... ./internal/heartbeat/...`. Expected: PASS.
- [ ] **Step 5: Commit.**

### Task 5: Wiring, check loop, heartbeat events, uninstall

**Interfaces:**

- `HeartbeatPayload.RestartBitLockerEvents []restartsuspend.Event`, with the tag `json:"restartBitLockerEvents,omitempty"`.
- `HeartbeatResponse.AcknowledgedRestartBitLockerEventIDs []string`, with the tag `json:"acknowledgedRestartBitLockerEventIds,omitempty"`.

- [ ] **Step 1: Failing tests:**
  - `BootSeq` parses `"windows:42"` and rejects fallbacks;
  - the payload carries pending events oldest first, at most 20, and omits the key when there are none;
  - acknowledged ids are passed to `Acknowledge`;
  - the loop runs one `Check` before the first tick;
  - uninstall resumes an own suspension before `releaseIsolationForUninstallFn`.
- [ ] **Step 2:** Run and watch it fail.
- [ ] **Step 3: Implement.** Production deps:
  - `bitlockerwmi.New()`;
  - the store in `config.GetDataDir()/restartsuspend`;
  - `isolation.SystemClock().BootID`;
  - `RebootPending` and `GuardHeld` from `oemupdates.ProductionGuardDeps()` and `bitlockerguard.Held`, with an unreadable record returned as an error, not as "not held";
  - `safemode.IsSafeMode`;
  - `SetDefault` at the top of `Start()`, and the check loop next to `verifyOemUpdates`.
- [ ] **Step 4:** `go test -race ./... && bash scripts/check-windows-vet.sh` in `agent/`. Expected: PASS.
- [ ] **Step 5: Commit.**

### Task 6: Spec, docs, and the #13063 follow-ups

- [ ] Commit the spec file.
- [ ] Document the key, refusals and events in `agents/commands.mdx`.
- [ ] After #13063 merges, rebase onto main and make the three review follow-ups:
  - a test that drives `insertPreparedCommand` without the precheck (export a test seam or call through `enqueueWatchdogCommand`, which reaches it), or a per-function contract check;
  - the contract-test comment near line 35, and the `restartSuspendFence.ts` header listing the `helpers.ts` fallback;
  - a doc comment saying the agent reads the key at the top level only.
- [ ] Run the touched API tests and the type check, then commit.

---

## Lab checklist (Windows VM: virtual TPM, BitLocker with a startup PIN; local development stack only)

Run on the VM before the pull request is opened, using hand-queued commands through a local stack where the fence is relaxed for the test. Record each result in the pull request.

| # | Do | Expect |
|---|---|---|
| 1 | `reboot` with the key | No PIN prompt; protection back on about 10 minutes after boot; events `suspended` and `resumed_after_restart` |
| 2 | Same for `force_reboot` and `reboot_safe_mode` (delay 0) and `schedule_reboot` | As 1; Safe Mode: no switch-back while in Safe Mode, and no PIN prompt on the way back |
| 3 | `schedule_reboot`, then postpone, then "Restart now" | Suspended only at the moment of the restart |
| 4 | `schedule_reboot`, restart the agent service, let it fire | The restored schedule still suspends |
| 5 | Two restarts in a row | No PIN prompt either time; `resumed_by_windows` |
| 6 | A pending restart after the first boot | The switch-back waits; the 24 h limit holds |
| 7 | `shutdown /a` during the countdown | Protection back on about 15 minutes after the countdown would have ended |
| 8 | A VM without a PIN (TPM only) | `not_needed`; restarts without suspending |
| 9 | Suspend by hand first | `already_suspended`; never resumed by Breeze |
| 10 | Make the WMI read fail (deny the agent's account on the namespace) | Restart refused, `failed` |
| 11 | Set the clock back while suspended | Resumed at the next check |
| 12 | `self_uninstall` while suspended | Protection on before removal |
| 13 | Fast Startup shutdown and start; hibernate and resume; a boot into WinRE | Record `BootId` and the count; no early resume, no stuck suspension |
| 14 | Server unreachable across the restart, then back | Both events arrive once |
| 15 | An immediate reboot while a scheduled restart is counting down | No rollback of the other suspension; one restart |
| 16 | Read status on the PIN VM with the agent's debug logging on | Protector ids are read (array of strings), `NeedsPIN` true; no crash |
| 17 | A VM with Windows device encryption waiting for activation (clear key), and one suspended indefinitely (`DisableKeyProtectors` with count 0) | `already_suspended`; the restart goes ahead; the agent never resumes it |
| 18 | A VM with a stale `PendingFileRenameOperations` value and nothing else pending | The switch-back happens about 10 minutes after boot, not after 24 hours |
| 19 | Fast Startup shutdown and cold start while suspended: compare `BootId` and the remaining count | Record both; an unaccounted count leaves the drive to Windows (`released`), never resumes early |

The VM holds no real data and is never joined to a production Breeze.
