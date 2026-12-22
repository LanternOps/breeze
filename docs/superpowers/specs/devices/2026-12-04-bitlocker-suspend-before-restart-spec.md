# Spec: suspend BitLocker before a restart that Breeze sends

Issue: #12321. Agreed design: revision 3 on the issue, with the maintainer's acceptance criteria
(comment 7365921210) and the contributor's choices among the offered simplifications folded in
below. The fence that keeps the request key server-only shipped first (#13063).

## Why

A Windows PC with a BitLocker **startup PIN** stops at the PIN prompt on every restart, so a restart
Breeze sends while nobody is at the keyboard leaves it offline. Suspending protection for a set number
of restarts (`Win32_EncryptableVolume.DisableKeyProtectors(DisableCount)`) lets the PC start without
the PIN; protection comes back on by itself when the count is used up, or when Breeze switches it back
on.

Restarts after updates installed through Windows Update normally do not need this, and Windows
suspends by itself for feature upgrades and the firmware it delivers. The switch is for PCs with a
startup PIN or startup key.

## Scope decisions (contributor's choices)

| Offered simplification | Taken | Effect |
|---|---|---|
| Suspend for one restart instead of two | **No** | Up to 2 restarts, with switch-back |
| No join | **Yes** | If protection is already suspended by anyone, Breeze does nothing and the restart goes ahead |
| Act only on PCs that need it | **Yes** | Suspend only when the system volume has a PIN or startup-key protector (`GetKeyProtectorType` 4, 5 or 6) |
| Require an escrowed recovery key | No | — |
| Policy unreadable: restart as today | **Yes** | No hold, no per-job hold rows; recorded |
| Policy only in the first version | **Yes** | No per-restart "suspend" override and no AI-tool switch; per-restart "off" stays |
| Maintenance windows only | No | — |

Dropped by the maintainer: the release alert (a general "protection suspended" monitor, #13067, covers
it), device-overview feed work (audit entries only), and the 200-event capacity rule.

## Goals

1. A configuration-policy switch, off by default: "Suspend BitLocker before restart". When on, every
   restart Breeze sends to a Windows PC whose system volume has a PIN or startup-key protector
   suspends BitLocker on that volume just before the restart.
2. Covers: the restart after a patch run, maintenance-window restarts, restarts after vendor updates,
   Reboot, bulk Reboot, Reboot to Safe Mode, Force reboot, the mobile app and the automatic fix
   restarts.
3. An operator may turn suspension off for one restart. There is no per-restart "on".
4. Each suspension covers up to 2 restarts. The agent switches protection back on once the PC is up,
   has settled and needs no further restart, and 24 hours after the suspension at the latest while the
   agent runs; otherwise Windows' count brings it back.
5. The agent resumes only a suspension it made and can still prove is its own.
6. A failed suspend, or a failed read on a protected PC, refuses the restart.
7. Every suspension and switch-back reaches the audit log.

## Non-goals

Restarts Breeze does not send; a count to choose; more than 2 restarts; joining another suspension;
non-system drives; macOS and Linux; changes to vendor-update BitLocker handling (the firmware guard
stays on PowerShell for now); the Chocolatey "restart needed" gap.

## Agent

### A. BitLocker access: in-process WMI

All new BitLocker calls go to `root\CIMV2\Security\MicrosoftVolumeEncryption`,
`Win32_EncryptableVolume` for the system drive, in process through `go-ole`: `GetProtectionStatus`,
`GetSuspendCount`, `GetKeyProtectors` / `GetKeyProtectorType`, `DisableKeyProtectors(2)`,
`EnableKeyProtectors`. No PowerShell. Each method returns a result code, so a call either completes
or reports why.

Classification (one function, unit-tested on Linux):

| Situation | Classified as | Restart |
|---|---|---|
| Namespace or class absent (`0x8004100E`, `0x80041010`, `0x80041002`) | `unavailable` (BitLocker not installed) | goes ahead unsuspended |
| Volume not encrypted, or protection off | `not_protected` | goes ahead |
| No PIN or startup-key protector | `not_needed` | goes ahead |
| Any other error, access denied, or a timeout | **read failed** | **refused** |

An encrypted PC never restarts unsuspended because a read failed.

Calls are serialized on one COM thread and bounded (90 s for the restart step). A call that times out
cannot be cancelled. While it is outstanding, new calls fail fast (the `systemrestore` pattern).

### B. The restart step

A leaf package, `agent/internal/restartsuspend`, wired at agent start (`tools` and `patching` cannot
import `security` or `oemupdates`). It is called immediately before the OS restart command in
`tools.Reboot`, `tools.ForceReboot`, `tools.RebootToSafeMode` and `RebootManager.runOSReboot`. Each
call carries the owner, which is the id of the command that asked for the restart.

One process-wide lock covers suspend, the OS restart call and rollback. `BeforeRestart` returns a
ticket; the caller runs the OS restart and calls `Issued()` or `Failed()`.

| System drive | Action | Outcome | Restart |
|---|---|---|---|
| Not Windows, BitLocker not installed | nothing | `unavailable` | goes ahead |
| Protection off | nothing | `not_protected` | goes ahead |
| No PIN or startup-key protector | nothing | `not_needed` | goes ahead |
| Already suspended, by anyone (another restart, the firmware guard, an admin) | nothing | `already_suspended` | goes ahead |
| Firmware guard holds a record | nothing | `already_suspended` (detail: firmware) | goes ahead |
| Firmware guard record unreadable | nothing | `failed` | **refused** |
| Protection on, PIN protector | write record `pending` with an operation id → `DisableKeyProtectors(2)` → verify status suspended and count 2 → record `suspended` | `suspended` | goes ahead |
| Suspend returned an error and status reads on | remove record | `failed` | **refused** |
| Suspend timed out, or the verify read failed | keep record `unknown` | `failed` | **refused** |

`suspendBitLocker` with a non-zero delay is refused on `reboot` and `reboot_safe_mode`, so protection
is never off during a long countdown.

**Safe Mode order.** The agent suspends first, then writes the safe-boot flag, then runs the shutdown.
If the flag write fails, it resumes the suspension it just made (ticket `Failed()`) and refuses. If the
shutdown fails, it clears the flag (as today) and resumes.

### C. Ownership, unknown records and switch-back

The record (`<data>/restartsuspend/restart-suspend.json`, atomic writes) holds:

- operation id (stable, written before the call);
- owner command id;
- state (`pending`, `unknown`, `suspended`);
- suspension time;
- Windows boot sequence number (`BootId`) at suspension;
- whether the restart was issued, and its overdue time;
- the last observation (time, boot number, remaining count).

**Consistent** means: still suspended, the remaining count equals 2 minus the boots since suspension,
and the clock is not earlier than the last observation. After at least one boot the count may also
read one higher, because Windows lowers it some time after a boot, not during it (8 s and 64 s on two lab VMs: from
seconds to about a minute), and the agent checks within seconds of starting. On the boot of the suspension it
must match exactly, and it may never rise.

- **Read failures keep the record.** A failed read retries at the next check (every 5 minutes and at
  agent start). An unavailable boot number is not a reason to release.
- **An `unknown` record** waits 10 minutes, the firmware guard's grace for a call that may still land,
  then reconciles:
  - status on: close;
  - suspended with count 2 on the same boot: it is ours and the restart was refused, so resume and
    verify;
  - anything else: release.
- **Release** closes the record without touching BitLocker. It happens on positive evidence only: a
  count that differs from the expected one, protection seen on before 2 boots and then suspended
  again, or the firmware guard holding a record. Windows' count still brings protection back, and the
  "protection suspended" monitor (#13067) shows it.
- **Switch-back:**
  - one restart left, settled (10 minutes after boot), no restart pending: resume and verify, then
    `resumed_after_restart`;
  - count used up: `resumed_by_windows`;
  - same boot and overdue (countdown + 15 minutes): resume, `resumed_no_restart`;
  - 24 hours after the suspension: `resumed_deadline`;
  - the clock set back: resume at once, `resumed_deadline`;
  - no resume while in Safe Mode.
- **Resume is verified:** only a status read of "on" closes the record; otherwise `resume_failed`, and
  the next check retries.
- **Known limit:** a resume and re-suspend to exactly the expected count between two checks is
  invisible. The consequence is that protection comes back on at the normal moment, never that it
  stays off.
- **Known limit (no ownership marker):** BitLocker records no owner for a suspension. In the boot
  after the restart, a suspension an administrator or a firmware tool made with the same remaining
  count looks like the agent's own, and the agent switches it back on at the normal moment.
- **Known limit (no TPM):** only TPM-based protectors with a PIN or startup key count as needing
  someone at startup. A volume protected without a TPM (password or USB key only) reads
  `not_needed`: the restart goes ahead unsuspended and stops at the prompt.
- **During an uninstall** no new suspension starts: `self_uninstall` raises a flag before its
  switch-back, and the restart step refuses while it is set (cleared if the hand-off fails).

### D. Scheduled restarts

- Timing: the suspend runs when the final one-minute countdown starts (`finalNoticeLead`, 60 s), one
  minute before the restart, not at the restart instant. With `delayMinutes: 1` that is at scheduling
  time.

- `RebootOptions` gains `SuspendBitLocker` and `SuspendOwner`. Every rebuild carries them: `Schedule`,
  `deferSchedule` (postpone), `restartNow`, `restoreOptions`, and the `schedule_reboot` handler.
- A `PendingRebootRecord` carrying a suspension is written as record version 2. Older agents reject
  unknown versions, so a downgrade drops the restart and never runs it unsuspended.
- In `runOSReboot`:
  - the restart step runs after the circuit-breaker check and before the attempt is counted;
  - after the step, stop, generation and the maintenance deadline are re-checked, and a failure there
    calls the ticket's `Failed()`;
  - a refusal drops the schedule and sets `LastError`.

### E. Events

Every outcome is an event with its own id and the operation id. Events go to an on-disk outbox
before the agent acts on them, are sent on the heartbeat (oldest first, at most 20 per beat), and are
deleted only when the server acknowledges them (`acknowledgedRestartBitLockerEventIds`, the
rollback-observation pattern). `suspended` is recorded only after the verify read confirms it.

Outcomes: `suspended`, `not_protected`, `not_needed`, `unavailable`, `already_suspended`, `failed`,
`resumed_after_restart`, `resumed_by_windows`, `resumed_no_restart`, `resumed_deadline`, `released`,
`resume_failed`.

### F. Uninstall

`self_uninstall` resumes and verifies an own suspension before teardown. An uninstall by other means
leaves protection to Windows' count (stated in the docs).

## Server

1. **Fence (shipped, #13063):** no client may send the key.
   - The agent reads it at the payload's top level only.
   - After the API policy pull request, delivery lets a row through only when the server decision wrote
     it (a column no client can set) and the device's agent version, read at claim time, supports it.
2. **Decision** in `dispatchDeviceCommand`, for restart types:
   - read the policy with `resolvePatchConfigPolicyForDevice` inside `withDbTransaction`, with the
     catch outside it;
   - `bitLockerChoice` is `policy` or `none` (no `suspend` override in the first version);
   - if the policy read fails, restart as today and write an activity entry;
   - agent too old with the policy on: not sent, reported;
   - one activity entry per device and patch job, using a unique database row written in the same
     transaction as the entry.
3. **Setting:** `config_policy_patch_settings.reboot_suspend_bitlocker`, default false.
   - Settings rule 9: home is the Patch tab restart section; partner-wide with the existing overrides;
     resolver `resolvePatchConfigPolicyForDevice`; places configured go from 0 to 1.
   - Gated like vendor updates: `devices.execute` plus MFA on every write that puts the switch into
     effect.
   - AI tools are refused for every such write: link write, assignment, activation, child create,
     copy, override removal, and assignment removal that exposes an inherited "on".
4. **Events:** a receipts table (shaped like `endpoint_message_receipts`).
   - Each event is processed in its own transaction, with its audit row.
   - A malformed event is acknowledged with a rejection receipt.
   - New columns on `device_commands` and `patch_job_results` get export-policy classifications.
5. **Patch job:** `schedule_reboot` carries the server-built `patchJobId`.
   - A refused or not-sent restart sets the device's result row, creating the summary row if the
     device has none.
   - The command is matched by reporting device and command type.

## Per-restart choice (#13203): rulings

- The mobile quick-action route `POST /mobile/devices/{id}/actions` refuses `bitLockerChoice` with 400
  (use `POST /devices/{id}/commands`); it never drops the field silently.
- Responses echo `bitLockerChoice` at the top level when the request sent it, so a client can tell an
  API that knows the field from one that does not. For a bulk request it is echoed even if every
  device failed; it is not proof the choice was applied.

## Wording

**Help text:** "Windows only. For PCs with a BitLocker startup PIN or startup key; other PCs are left
alone, and Windows keeps BitLocker working across the updates it installs. When on, every restart
Breeze sends to such a PC suspends BitLocker on the system drive just before the restart, for up to
two restarts. Protection comes back once the PC is up again: within 24 hours while the Breeze agent is
running, otherwise when Windows' own count runs out. If BitLocker cannot be read or suspended, the PC
is not restarted."

**Docs add:**

- when not to use it: prefer Network Unlock where a site has it; not for laptops that leave the
  building;
- uninstall by hand relies on Windows' count;
- known limit: an agent downgraded while connected can receive a restart before its stored version
  changes.

## Delivery

1. Fence (#13063).
2. Agent: this spec; sections A–F; the fence follow-ups from the #13063 review.
3. API policy.
4. API per-restart "off" on the console routes.
5. Web and docs.

The agent pull request is tested on a Windows VM with a virtual TPM and a startup PIN before it is
opened, and on the maintainers' lab hardware before it merges.
