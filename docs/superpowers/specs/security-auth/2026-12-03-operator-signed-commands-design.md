# Operator-signed commands (#12257)

**Status:** spec for review. Direction approved on #12257 (2026-12-02) as an opt-in feature that is
off by default. No implementation PRs until this spec is approved. The first implementation wave
ships audit mode only.

**Source:** design v2 from the #12257 thread (2026-11-19), revised after an independent security
review. File and line references were taken on `main` at that date and will drift.

## Default state: off, opt-in per partner

- With no trust bundle pinned, the gate is in mode `off`: agents behave exactly as today.
- The server never offers a bundle to an agent of a partner that has not opted in.
- A partner opts in by creating operator keys in the mobile app and pinning a first bundle (§2).
  The pinned bundle starts in `audit`. Moving to `enforce` needs a signed bundle change.

## Intent

Today an agent runs any risky command the API delivers. Whoever controls the API host (database,
process, environment, including `APP_ENCRYPTION_KEY`, which unlocks the deployment signing key in
`manifest_signing_keys`) can run code on every enrolled device at once. The same deployment key also
signs update manifests, rollback directives, rebind directives and key delegations, and is pinned by
**every** agent through the heartbeat (`apps/api/src/routes/agents/heartbeat.ts:2763`), regardless
of `BINARY_SOURCE`.

**Goal:** a full compromise of the Breeze server must not, by itself, be able to make agents run
code, replace or downgrade the agent, install software, write or destroy files, change device trust
or identity, or open remote control. Those actions need a signature from an operator's own hardware
key, checked **on the agent** against keys the server cannot add, swap or remove.

**Why now:** an MSP pilot wants to expand from a test group to its whole fleet; this is the open
blocker.

## Goals

1. Under `enforce`, agents refuse Tier A actions (commands, update/rollback/upgrade paths, and
   Tier A heartbeat settings and fields) without a valid operator approval.
2. One operator approval can cover a bulk action (chunked by device).
3. Scheduled work (patching, scheduled scripts, software deployment, backups, remediation) keeps running under
   **standing rules** an operator signs once.
4. Migration without downtime: `off -> audit -> enforce`.
5. Losing a key cannot brick a fleet: documented local recovery.

## Non-goals

- A compromised **endpoint** (local admin can already do anything).
- Confidentiality of reads (`file_read`, screenshots, logs): phase 2 option.
- Replacing server-side RBAC, MFA or the approval inbox. They stay.
- Signing from the web browser in v1 (see §5).

## Anti-goals

- Any path where the server can add, swap or remove an operator key, lower the mode, change the
  device's pinned identity, or move the device's clock backwards in a way that revives approvals.
- A path where an operator's phone signs bytes it did not first decode and show.
- Approvals that cover "whatever the server sends next": every approval binds exact payload hashes.
- Silent automation loss: a rule that stops matching is visible in the UI.

## Threat model

| Attacker | Result under `enforce` |
|---|---|
| Full API host compromise (DB + process + env + Redis) | Cannot run any Tier A action without an operator tap on an operator phone that shows the real content. **Can still:** deny service; read server-held data; send Tier B commands (availability only, which can switch off security tools for a while, §1); withhold rule revocations (bounded to already-approved content, at most 90 days); **inject input into a remote session an operator opened** (terminal/desktop traffic is relayed by the server, §6; end-to-end session keys are phase 2). |
| DB-only compromise | Strictly weaker than above. |
| Stolen operator web login | Cannot approve: approvals need the operator's phone key. |
| Stolen + unlocked operator phone | Can approve actions within that key's role; cannot change the bundle alone once threshold is 2 or more; revocable by other admins. |
| Compromised endpoint | Out of scope. |
| Server compromised **before** a device first pins trust | Cannot choose the device's first bundle: the agent pins only a bundle matching a fingerprint the operator delivered through their own channel (§2). Devices whose fingerprint was pushed through Breeze itself are trust on first use and labeled so. |
| Server withholds bundle changes | A key removed from the bundle stays trusted on devices that have not received the chain (§2); seen on the device with `trust show`, fixed locally with `trust reset`. |

## Background (today's code)

- Command choke point: `dispatchCommand` (`agent/internal/heartbeat/handlers.go:119`), only caller
  `heartbeat.go:8207`, used by both poll and WebSocket paths. Existing payload guard at `:127`.
- Server direct-push: 15 non-test API files call `sendCommandToAgent` (terminal, desktop, tunnel,
  `tunnelHttpCore.ts` via `sendCommandToAgentAwaitResult`, `routes/remote/sessions.ts`,
  `routes/tunnels.ts`, `routes/monitors.ts`, `agentCommandRelay.ts`, and others), not only the queue.
- Prior art reused: frozen TOFU + monotonic epoch (`manifestkeys.go`, `manifestdelegation.go`);
  line-based domain-separated canonical bytes and interop golden vectors (`diagaccess_grant.go`,
  `services/diagnosticAccess/`); attested Secure Enclave / StrongBox P-256 keys
  (`apps/mobile/src/services/attestingSigner.ts`).

## Approaches considered

| Approach | Trade-off | Decision |
|---|---|---|
| A. Operator-signed per-action approvals **and** operator-signed standing rules | Most build; keeps automation; removes silent mass compromise | **Chosen** by the requester, 2026-11-19 |
| B. Per-action approvals only | Simpler; stops all scheduled automation | Rejected |
| C. Move the deployment key to a separate signer/HSM | Server can still ask it to sign anything | Rejected as the fix |
| D. Host hardening only | Lowers likelihood, not blast radius | Rejected as the fix |

**Signing channel** (decided in this design, after review): v1 signs **only** in the native mobile
app. Web/WebAuthn signing was cut: a compromised server serves the web page, can swap what any
passkey prompt signs (including a bundle change that adds its own key), platform passkeys are
cloud-synced, and the server can swap the public key at web registration.

## Design

### 1. Tiers

A static table `agent/internal/opsign/tiers.go` maps every `handlerRegistry` key to a tier; a unit
test fails on any missing key. **Unknown types are Tier A.**

**Tiers are assigned by what a handler does, not by its name.** Each type is placed by the
strongest primitive its handler can reach with a server-chosen payload: running code, installing
software, writing, moving or deleting files, changing trust, identity or time, or sending data to a
destination the payload chooses all make it Tier A, whatever the command is called. The tier table
records that primitive next to each type, and a type whose handler changes gets re-reviewed.

- **Tier A, operator approval required under `enforce`:**
  - Code and shell: `script`, `run_script`, `task_run`, `computer_action`, `http_request`,
    `terminal_start`, `start_desktop`, `desktop_stream_start`, `tunnel_open`.
  - Software and patches: `software_install|update|uninstall`, `install_patches`,
    `download_patches`, `rollback_patches`, `oem_update_run`, `oem_update_release`,
    `homebrew_bootstrap`.
  - Agent self-change: `dev_update`, `agent_rollback_v1`, `set_auto_update`, `self_uninstall`.
  - Privilege and policy: `actuate_elevation`, `pam_apply_v2`, `pam_cleanup_v2`, `pam_reconcile_v2`,
    `apply_cis_remediation`, `apply_audit_policy_baseline`, `manage_startup_item`,
    `peripheral_policy_sync*`, `vault_configure`, `task_enable`, `task_disable`. The task pair is
    here because `schtasks /change` stores the new state, so it outlasts a restart.
  - File and registry change: `file_write`, `file_copy`, `file_rename`, `file_mkdir`, `file_delete`,
    `secure_delete_file`, `encrypt_file`, `file_trash_purge`, `file_trash_restore`, `registry_set`,
    `registry_delete`, `registry_key_create`, `registry_key_delete`.
  - Restore, containment, security: `bare_metal_rebuild`, `bmr_recover`, `vm_restore_from_backup`,
    `vm_instant_boot`, `backup_restore`, `mssql_restore`, `hyperv_restore`, `hyperv_checkpoint`,
    `backup_test_restore`, `backup_cleanup`, `vault_sync`, `execute_containment`,
    `release_containment`,
    `security_threat_restore`, `security_threat_remove`, `security_threat_quarantine`,
    `quarantine_file`, `encryption_rotate_key`, `system_cleanup_run`. Threat remove and quarantine
    delete or move any path the payload names (the deny-list is the only check), so they are file
    changes like `file_delete`.
  - Data leaving the device: `backup_run`, `hyperv_backup`, `mssql_backup`. The payload chooses the
    paths and the storage destination and its credentials, so an unsigned backup could copy chosen
    files to a server-chosen bucket.
  - `vault_sync` is Tier A because it copies a payload-named snapshot into the vault and then runs
    vault retention, which deletes older snapshots. Only the manual sync is a command. The automatic
    sync after a backup starts on the device (`autoSyncToVault`), inside an approved `backup_run` and
    with the vault path and retention count set by `vault_configure` (also Tier A), so scheduled
    backups need no extra approval.
  - Service start: `start_service` and `restart_service`. Starting a stopped service can open remote
    access (`sshd`, for example), and a restart also starts a service that was stopped.
  - Web requests that can change something: `network_http_check` and `network_http_check_guarded`
    with any method except `GET` and `HEAD`. The agent sends the method that the payload names
    (`agent/internal/heartbeat/handlers_monitor.go`), so a `POST` or `PUT` could change another
    device on the customer's network. The tier table reads the payload's method for these two types:
    no method means `GET`, and any value that is not exactly `GET` or `HEAD` is Tier A.
  - Time: `time_apply_policy`, `time_set_timezone`, `time_resync` (the clock protects expiry, §3).
- **Tier B, unsigned in v1 (availability only):** reboot/shutdown/lock family (including
  `reboot_safe_mode`), `stop_service`, kill process, `support_end`, cancel commands. Availability
  here means the device restarts, or a service or process stops; a Tier B handler never alters,
  moves, destroys or sends data. Stated limit: stopping a service, killing a process or booting to
  safe mode can switch off security tools for a while; it cannot run code or install anything in
  their place. None of these stores a lasting setting: the agent clears the safe-mode boot flag when
  it starts in safe mode.
- **Tier C, unsigned:** reads and telemetry, including the two HTTP checks with `GET` or `HEAD`.
  Reads of secrets (for example `encryption_collect_keys`) stay Tier C in v1, with the other
  confidentiality reads (Non-goals).

The plan finalizes the list by walking the registry; when unsure, Tier A.

**Settings that arrive with the heartbeat** have no command type, so they get their own table in
`tiers.go`: one row for every `configUpdate` key that `applyConfigUpdate` reads and for every other
field of `HeartbeatResponse`, with a tier or the reason it has none. A unit test fails on a key or
field without a row, and an unknown key is Tier A. Placement by the same rule as commands:

| Key or field | Placement |
|---|---|
| `patch_source_settings`, `feature_update_settings` | Tier A: write Windows Update policy |
| `onedrive_helper_settings` | Tier A: writes OneDrive policy to the registry |
| `time_sync_settings` | Tier A: time (§3) |
| `require_manifest_signing_key_id`, `manifestTrustKeys`, `manifestKeyDelegations` | Tier A: update trust |
| `backup_server_url` | Tier A: a destination the server chooses |
| `uacInterceptionEnabled`, `manageRemoteManagement`, `helperEnabled`, `helperSettings` | Tier A until the plan has reviewed each applier |
| `rebind`, `containment`, `upgradeTo`, `helperUpgradeTo`, `watchdogUpgradeTo` | Tier A: identity, containment (§6) and binaries (§4) |
| `monitoring_settings` | Tier A when any watch has `auto_restart` on, because the server chooses the name of the service that is started. Without it, none: chooses what the agent watches |
| `hardware_monitoring_settings`, `event_log_settings`, `warranty_settings`, `workload_inventory_settings`, `policy_registry_state_probes`, `policy_config_state_probes` | None: choose what the agent collects |

The plan places the remaining keys and fields the same way; until a row exists, the test fails.
`applyConfigUpdate` accepts most keys in two spellings (`patch_source_settings` and
`patchSourceSettings`). Both map to the snake_case name before the tier lookup and the
`config:<key>` rule (§3), and a block that carries both spellings is refused.

### 2. Trust root on the agent

**Operator signing key.** A **separate** attested P-256 key in the mobile app (Secure Enclave /
StrongBox), created only for this purpose and used only through the render-then-sign flow (§5). It
is never used for login step-up and never signs a raw server string.

**Trust bundle** (partner-wide):

```
breeze-operator-trust-bundle-v1
partnerId
epoch              strictly increasing
prevBundleHash     SHA-256 of the canonical bundle at epoch - 1 (empty at the first epoch)
mode               audit | enforce
threshold          signatures required to change this bundle
minAgentVersion    nothing installs below this, whoever signed it
keys               sorted: keyId, spkiB64, role (admin | approver), label
```

There is no `off` value in the bundle: `off` is the absence of a pin.

**Device pin** (per agent, written at pin time, never from the bundle): `deviceId`, `orgId`,
`partnerId`, local hostname. Under `enforce`, a rebind directive or identity sync that changes these
needs an operator approval (Tier A, kind `identity`).

**Rules:**

- **First pin needs a local anchor.** Only when nothing is pinned. The anchor is the bundle's
  **128-bit fingerprint** (32 hex chars of SHA-256 of the canonical bundle), shown on the operator's
  phone from its own copy. It reaches each device only through a channel the operator runs, never
  through the Breeze server at run time: an installer property or `operator-trust.json` in the
  operator's own deployment package, an agent config value set by the operator's own tooling (GPO,
  Intune, MDM, a login script), or `breeze-agent trust pin --expect <fingerprint>` at the device.
  The server may deliver the bundle **bytes** (enrollment or heartbeat response); the agent pins
  them only if they hash to the locally configured fingerprint, and otherwise reports
  `E_OPSIGN_ANCHOR_MISMATCH` and stays unpinned. With no local fingerprint, the agent never pins and
  stays `off`. So every pinned device was checked against the operator's value, not one sample
  device. An operator with no channel outside Breeze can push the fingerprint with a Breeze script;
  that is trust on first use for those devices, the UI labels it so, and it gives no assurance
  against a server already compromised at that moment. The first pin always runs as `audit`,
  whatever mode the bundle carries; only a signed bundle change (next rule) can move a device to
  `enforce`.
- **Every later change** (keys, roles, mode, threshold, `minAgentVersion`) needs `threshold`
  signatures from **admin** keys in the currently pinned bundle, the next epoch (pinned epoch + 1),
  and a `prevBundleHash` equal to the hash of the pinned bundle. The server can relay a bundle; it
  cannot make one. The bundle has no expiry date (no clock dependency).
- **Offline agents walk the chain.** An agent that missed changes cannot verify epoch N from epoch
  N - 2, because epoch N is signed by the admins of epoch N - 1. The server keeps every bundle a
  partner has signed and, when an agent reports a pinned epoch below the latest, sends the whole
  chain from pinned epoch + 1 to the latest in one response. The agent verifies each link against
  the one before it (signatures, threshold, epoch + 1, `prevBundleHash`) and applies them in order;
  it stops at the first link that fails and keeps the last good one. Because each link names its
  parent's hash, the server cannot splice in a bundle the admins did not sign. It can still choose
  between two histories if admins sign two different successors of one epoch: each device then
  follows whichever one the server sends it first, and later links must chain to that one. To make
  this hard to do by mistake, the app refuses to sign a successor of an epoch for which it already
  signed a different one, and a device that is sent a validly signed bundle at an epoch it already
  holds, with a different hash, keeps its own, refuses that chain and reports `E_OPSIGN_FORK`. The agent reports its pinned
  epoch and bundle hash in every heartbeat, and `trust show` prints both for comparison with the
  phone. Stated limit: a compromised
  server can **withhold** the chain, so a key removed from the bundle stays trusted on devices that
  have not received the change. The phone shows the latest epoch it signed, `breeze-agent trust show`
  shows the device's, and `trust reset --expect` (below) re-pins a device locally.
- **Threshold** defaults to 2 as soon as two admin keys exist; the UI blocks enforce with fewer
  than two admin keys.
- **Adding a key** is phone-to-phone: the new operator's phone shows a QR with its public key; an
  admin phone scans it and signs the bundle change. The server never supplies the key bytes the
  admin signs.
- **Fail closed:** a pin that exists but is unreadable or corrupt means refuse Tier A and report
  (under `audit`, report only).
- **Recovery:** local administrator runs `breeze-agent trust reset --expect <fingerprint>`; the
  agent re-pins only a bundle matching that fingerprint. Mode: a device that was in `enforce` stays
  in `enforce` if the re-pinned bundle says `enforce`; otherwise the reset follows the first-pin
  rule and runs as `audit`. A reset changes the trust bundle only: the device identity pin, the
  replay store, the reset counter (§3) and the high-water mark survive it. `minAgentVersion` comes from the
  re-pinned bundle, like every other bundle field.

### 3. Approval envelopes

One canonical format, line-based like `diagaccess_grant.go` (UTF-8, LF, no trailing newline, control
characters rejected, sorted lists). Payload hashing: **the whole command payload**, canonical JSON
(RFC 8785), minus a reviewed per-type exclusion list of fields that are set at delivery and cannot
change what runs. New payload fields are therefore covered by default.

**A field that selects what runs may be excluded only when the agent verifies a bound value in its
place.** `software_install` is the case today: `downloadUrl` is excluded because it is presigned
again at delivery, and the bound value is `checksum`. The agent checks `checksum` only when the
payload has one (`agent/internal/remote/tools/software_install.go`), so under `enforce` a
`software_install` payload that has a `downloadUrl` and no valid SHA-256 `checksum` is refused before
the download, and under `audit` it is reported. The app refuses to sign such a payload, and the
server marks the software version as needing a checksum. Installs through a package manager have no
`downloadUrl`; their whole payload is hashed and they need no checksum.

**Binding table.** For some commands the queued payload holds a reference, and the server or a
package source decides later what it points to. The hash then covers the reference only. Each such
Tier A type has a row here: what the operator approves, what the agent checks before it acts, and
what can still change. A bound value is a field of the queued payload, so it is hashed and the app
shows it. A field set at delivery is excluded from the hash and compared with the bound value.

| Types | Operator approves (in the hash) | Agent checks under `enforce` | Can still change (stated limit) |
|---|---|---|---|
| `backup_run`, `mssql_backup`, `hyperv_backup` | Paths or databases, and `storageIdentity`: `s3\|<endpoint>\|<region>\|<bucket>`, or the path of a local destination | The delivered destination equals the approved one. For S3, the session's `storageIdentity` must be present and equal, **and** every object URL the control plane returns is on that endpoint and bucket, because the session's own value is only the server's word | The session, its token and the snapshot id. Credentials are not bound: the server holds them, so it can read or delete what is already in the bucket |
| `backup_restore`, `backup_test_restore`, `mssql_restore`, `hyperv_restore`, `vm_restore_from_backup`, `vm_instant_boot`, `bmr_recover`, `bare_metal_rebuild` | Snapshot id, target, and the SHA-256 and size of each control object the snapshot has (manifest, layout, system-state manifest) | The downloaded control objects match the approved digests, not only the `integrity` block set at delivery; each file then matches its checksum in the approved manifest | Where the bytes come from. The digests reach the phone through the server, so they fix the content from the approval on and do not prove that it was unchanged before. Files the manifest marks volatile or lists without a checksum are not bound; the result lists them |
| `vault_sync` | Snapshot id, its manifest SHA-256, and the vault path | The delivered source holds a manifest with that digest; the configured vault path is the approved one | Where the source is |
| `software_install` with a `downloadUrl` | Name, version, install arguments and `checksum` | The downloaded bytes match `checksum` | Whether those bytes are the product the operator had in mind: the checksum proves the bytes, not the product. The app shows name, version and SHA-256. The operator compares the SHA-256 with the one on the vendor's own page, not with a value from the Breeze server |
| Homebrew installs and patches | Formula or cask name | The name has no `/`, and the tap that `brew` resolves it to is `homebrew/core` or `homebrew/cask`; anything else is refused | The version and content that Homebrew serves for that name at install time |
| Other package-manager installs and third-party patches | Provider and package id | The resolved provider and id are the approved ones | The content the package source serves for that id at install time |
| `oem_update_run` | The whole payload | The agent's own list of vendor publishers and hosts, and the download's SHA-256 | Which updates the vendor's tool then selects |

- **Backup payloads need a new field.** The queued `backup_run`, `mssql_backup` and `hyperv_backup`
  payloads have no `storageIdentity` today. The server must add it when it queues or sends the
  command, and under `enforce` the agent refuses a backup payload without it (under `audit`, it reports it).
- **A snapshot without recorded digests** can still be restored: the payload says so in the hashed
  field, and the app shows "content not verified" before the operator signs. The server cannot turn
  an approval with digests into one without them.
- A unit test on each side keeps the table complete: the API test fails when a Tier A type registers
  a delivery refresher (`registerDeliveryRefresher`) and has no row, and the agent test fails when a
  type's exclusion list names a field that has no bound value.

**Action approval** (one tap; per-device entries because some values, like sourced script
parameters, are resolved per device):

```
breeze-operator-approval-v1
kind=action
approvalId       random 128-bit
partnerId
commandType
entries          sorted: deviceId, hostname, resetCounter, payloadHash
                 (at most 500 per envelope; chunk larger sets)
issuedAt
expiresAt        at most 24h; at most 2 min for session starts
keyId
```

**Standing rule:**

```
breeze-operator-approval-v1
kind=rule
ruleId
ruleEpoch        strictly increasing per ruleId; new epoch replaces old
partnerId
scope            org:<id> | devices:<sorted deviceId+hostname>
commandType
match            payloadHashes (sorted allow-list)  |  patchItems (sorted allow-list, patching only)
once             true | false
notAfter         at most 90 days
keyId
```

- Rules are allowed only for: scheduled scripts, software deployment, patching (`install_patches`,
  `download_patches`), scheduled backups (`backup_run`, `hyperv_backup`, `mssql_backup`, matched by
  payload hash, so the paths and the storage identity are bound; see the binding table), remediation
  scripts, and Tier A heartbeat settings (next bullet).
  **Not** for destructive file/registry types, restores, containment, uninstall, identity or
  session starts: those are action approvals only.
- **Heartbeat settings are approved by rule.** The server sends the same block on every beat and to
  devices enrolled later, so a 24-hour action approval does not fit. The rule's `commandType` is
  `config:<key>` and `payloadHashes` lists the approved blocks. The agent checks the rule when a
  block differs from the one it last applied; an unchanged block needs no new check, so an expired
  rule stops changes and does not undo what is in force. A refused block leaves the current settings
  in place. This covers settings only: `rebind`, `containment` and the binary fields keep the
  approvals in §4 and §6.
- **Patching rules bind what installs, not just an id.** Each `patchItems` entry is the
  resolved install target: `provider` and local package id, plus every payload field that the
  agent uses to choose the package (today `id`, `source`, `externalId`, `packageId`). The agent
  resolves each requested item from the payload exactly as the install will (same resolver code,
  `patchRefsFromPayload` / `resolvePatchInstallID`), and installs only when the resolved provider
  and local id, and every selector field, equal an entry in the rule. A selector field the rule
  does not name must be absent. One request differs per device; the allow-list does not. Adding a
  selector field to the patch payload later means adding it to the entry format; the plan adds a
  test that fails when the resolver reads a field the entry does not bind.
- Rules signed by a key later removed from the bundle become invalid; the key-removal flow on the
  phone offers to re-sign them.
- Revocation = new epoch with an empty list.

**Signature:** ES256 over SHA-256 of the canonical bytes, made in the app (§5).

**Time.** The agent persists a **high-water time**: a mark that only moves forward, fed by its own
clock and by verified `issuedAt` values. An approval counts as expired if it is past expiry by the
high-water mark **or** by the local clock, so rolling the clock back cannot revive anything. Replay
pruning uses the high-water mark. Server-supplied NTP settings and the time commands are Tier A.

One bad value must not move the mark forward for good, so the mark has a bound:

- **Slack budget, spent once.** A single source (the local clock, or one qualifying `issuedAt`)
  moves the mark forward by at most the time that really passed since the mark last moved, plus
  whatever is left of a **slack budget** of 5 minutes. "Really passed" is measured on the OS
  monotonic clock, which wall-clock changes do not move; after a restart it counts from boot only.
  Any move beyond the time that really passed is taken from the budget. The budget is spent, not
  reset, by each move: it is persisted with the mark, survives restarts, and is refilled to 5
  minutes only by an agreement jump or a reset (below). So a clock that stays far ahead moves the
  mark at most 5 minutes past real time in total, however many evaluations or restarts follow.
  After a restart the mark does not count the time the device was off; that time is caught up by
  an agreement jump.
- **Agreement jump.** The mark may jump further only when two independent sources agree: the local
  clock and a qualifying `issuedAt` within 5 minutes of each other. It then moves to the earlier of
  the two and the slack budget is refilled. This is how a device that was off for weeks catches up.
  The server can produce neither source under `enforce` (it cannot sign `issuedAt` and cannot set
  the clock).
- **Which `issuedAt` qualifies.** Only the `issuedAt` of an action or `time-reset` envelope that
  passed every check for this device (signature, role, partner, own deviceId and hostname, payload
  hash, expiry, replay) feeds the mark. Rule envelopes carry no `issuedAt` and never feed it. An
  `issuedAt` at or below the mark is ignored.
- **When the sources disagree** (more than 5 minutes apart), there is no jump: each source can move
  the mark only within the remaining slack budget, and the approval is still checked against both
  the mark and the local clock. The agent reports the mark, the gap between the mark and its local
  clock, and the remaining budget in its audit report.
- **What a bad value does now.** A far-future local clock causes refusals only while the clock is
  wrong (the "or by the local clock" check above), and they stop when the clock is fixed; it moves
  the mark by at most the slack budget. A far-future `issuedAt` alone does the same.
- **Recovery** if the mark is still wrong (for example both sources were wrong together): a local
  administrator runs `breeze-agent trust reset-time --to <time>`, or admins sign a `time-reset`
  envelope (below) that sets the mark back. The server cannot make either. A reset refills the
  slack budget and raises the device's reset counter (Replay, below).

- **Expiry too far ahead.** A phone clock that is far ahead signs an `expiresAt` that is far ahead
  too. The agent therefore refuses an action envelope whose `expiresAt` is later than **device
  time** plus the allowed lifetime (24 hours, or 2 minutes for session starts) plus 5 minutes, and a
  rule whose `notAfter` is later than device time plus 90 days plus 5 minutes. Device time here is
  the later of the local clock and the mark.
  - **Device clock behind:** if the mark is current, approvals still work. If both are behind (for
    example a dead clock battery after a long time off), the agent refuses the approval, reports
    "device time is behind" with the gap, and a reset to the real time (`time-reset` or local
    `reset-time`) moves the mark forward and restores approvals. `time-reset` is exempt from this
    check, because it is the repair; it still needs threshold signatures and works once.
  - **Limit:** a server that holds such an envelope back can deliver it later, when its `expiresAt`
    has come within the allowed lifetime. It is still single use, and a reset of the device cancels
    an action envelope through the reset counter.

**`time-reset` envelope:**

```
breeze-operator-approval-v1
kind=time-reset
resetId          random 128-bit
partnerId
entries          sorted: deviceId, hostname, resetCounter
targetTime
issuedAt
expiresAt        at most 24h
keyIds           sorted; threshold signatures from admin keys
```

Its expiry is checked against the local clock only, because the mark is the value it repairs. The
agent accepts it once: accepting it raises the reset counter, so the same envelope no longer
matches. `resetId` identifies the reset in audit reports.

**Replay.** Two rules together stop a used envelope from verifying again:

- **Stored ids.** Action `approvalId`s are stored on disk until the high-water time is one hour past
  their expiry, then pruned. The mark is persisted before the prune. A pruned envelope is already
  expired by the mark, and only a reset moves the mark back.
- **Reset counter.** Each device persists a `resetCounter`, starting at 0. Every action and
  `time-reset` entry carries the device's current value, and the agent refuses an entry whose value
  is not equal to its own. Each reset (`time-reset` or local `reset-time`) adds 1, sets the mark and
  clears the stored ids in one atomic write. Every envelope the device could have accepted before
  the reset then fails on the counter, so moving the mark back makes no used approval valid again.

There is no separate replay floor. Between resets it could refuse only what the mark already
refuses as expired, and across a reset the counter does its work. So approvals work again as soon as
the clocks are right and one reset is done, however far ahead the mark was, and an unexpired
approval is not refused because a shorter one was issued, used and pruned after it.

- **Cost of a reset:** approvals still pending for that device must be signed again.
- **Where the phone gets the value:** the agent reports its counter and the server passes it on. A
  wrong value from the server makes the device refuse the approval, which the server can already
  cause by not delivering it. A value one too high gives an approval that can work only after the
  next reset; it is still single use and still ends at its `expiresAt`.
- **Rules carry no counter.** A rule's scope can be a whole org, so it cannot name one device's
  value. A rule's stored `ruleEpoch` and `once` use are never pruned and survive both resets, so a
  reset does not make an old epoch or a used `once` rule valid again.

Hostname in each entry is checked against the agent's own local hostname, so an approval for one
device does not run on a device the server renamed or rebound to that ID.

### 4. Agent update, rollback and upgrade paths

**The list of gated paths is built from the call sites that stage or install a binary**, not from
one shared step that every path is assumed to pass. The plan enumerates every caller of the
download and install entry points (`updater.DownloadBinary`, `UpdateTo*`,
`StageRollbackArtifacts`, `UpdateFromURL`, `DownloadAndVerify`, the Breeze Helper download, the
watchdog download and the first-install verifier), and a unit test fails when a new caller is not
in the gated list. Today's call sites, by how the asset is verified:

- **Signed release manifest** (the updater's verify step, where the gate also sits): heartbeat
  `upgradeTo`, `prefetchUserHelper` (`heartbeat.go`) and `prefetchBackupHelper`
  (`backup_delivery.go`), `agent_rollback_v1`, heartbeat `watchdogUpgradeTo`, the watchdog
  process's own update channel, and heartbeat `helperUpgradeTo` (the Breeze Helper offer and its
  install through `helper.Manager`).
- **Self-heal tickers** (every 30 minutes, no command): `reconcileUserHelper` and
  `reconcileBackupHelper` reinstall a helper that is missing, broken or version-skewed. They also go
  through the verify step, but they run long after any approval has expired. Under `enforce` they
  may install only an asset whose hash is one the agent recorded at its last approved install (the
  agent stores the approved asset hashes with the install); any other asset is refused and
  reported. They never fetch a different version.
- **First install and bootstrap** (`first_install_release.go`, the watchdog and desktop-helper
  bootstrap): verified against keys embedded in the agent. Once a bundle is pinned, a bootstrap
  follows the same rule as the self-heal tickers.
- **No signed manifest, only a SHA-256 from the command payload:** `dev_update` (`UpdateFromURL`,
  `DownloadAndVerify`; also off unless the device's local config sets `allow_dev_update`),
  `software_install`, `homebrew_bootstrap`, `oem_update_run`. These never reach the verify step, so
  the gate in `dispatchCommand` (§6) is their only check: they are Tier A, and the approval binds
  the SHA-256 through the payload hash. It binds the URL too, except for `software_install`, whose
  `downloadUrl` is set at delivery (§3). `dev_update` also checks `minAgentVersion`
  before it replaces anything.
- **Hash compiled into the agent** (the OpenH264 codec download, the winget bootstrap): the server
  cannot choose the content. Listed so the test knows them; not gated.

Under `enforce`:

- A manifest signed only by a deployment key needs an action approval of kind `agent_update` over
  the hash of the whole signature-verified release payload plus the companion component manifests.
  One update installs more than the agent binary: the macOS `.pkg` (`pkgAssetChecksum` in
  `updater.go`), and `user-helper` and `breeze-backup`, staged by `prefetchUserHelper` /
  `prefetchBackupHelper` and swapped in by the restart script. The agent recomputes that hash
  against the approval before it downloads or runs any of these assets. Because each component is
  fetched with its own manifest, each download checks that its own verified manifest is one of the
  manifests the approval covers.
- Nothing installs below the bundle's `minAgentVersion`, whoever signed it (closes downgrade to a
  gate-less release, including via `agent_rollback_v1` and the watchdog).
- The watchdog reads the same pinned state and applies the same check.

Under `audit` the same checks run and report what they would have refused. Refusal ships in the
**first** enforce-capable agent (Delivery order, wave 8).

### 5. Render-then-sign (mobile app)

The server sends the app the envelope **and** the full payloads. The app:

1. Parses the envelope; refuses unknown kinds or domains.
2. Recomputes every payload hash from the payloads itself; any mismatch means refuse.
3. Renders the decoded action: script text, URLs + checksums, file paths, the bound values and stated
   limits from the binding table (§3), device names, rule scope,
   expiry, and for bundle changes the exact key fingerprints added/removed.
4. Only after the operator confirms with biometrics, signs with the operator signing key.

The app never signs bytes it did not parse and render.

### 6. Agent gate

New package `agent/internal/opsign`, `Check(cmd, now) Decision`, called once in `dispatchCommand`
before the handler, and by the updater/watchdog and the appliers of every Tier A heartbeat key and
field (§1), before they change anything. Steps:

1. Tier lookup. Not Tier A: allow.
2. No pin: allow (mode `off`). Pin unreadable: refuse (under `audit`, report and allow).
3. Find the `operatorApproval` field (action envelope, or rule envelope attached at delivery).
4. Verify signature against a pinned key of a role allowed for this kind; check partner, own
   deviceId + hostname, reset counter (action), command type, payload hash recomputed from **this**
   payload, the bound values the type has (§3, binding table), expiry against the high-water time
   and the local clock, and expiry not too far ahead (§3). A bound value that is known only during
   the work (an object URL, a manifest) is checked there, before its bytes are used.
   For a rule, also check the signed `scope`, because the server chooses which rule it attaches:
   `org:<id>` must equal the device's own `orgId`, and `devices:` must list the device's own
   `deviceId` with its hostname. The IDs come from the device pin (§2), which the server cannot
   change without an approval, and the hostname from the device itself. A rule whose scope does not
   cover the device is refused. This applies to rules for heartbeat settings too.
5. Action: record `approvalId`; refuse reuse. Rule: refuse older `ruleEpoch`; honor `once`.
6. `audit`: log + report, allow. `enforce`: refuse with `E_OPSIGN_*`.

The approval field is stripped before the handler runs.

**Sessions** (`terminal_start`, `start_desktop`, `desktop_stream_start`, `tunnel_open`): the
whole start payload is hashed (shell, offer/ICE servers, target host:port), expiry at most 2 minutes,
and the agent enforces a maximum session length and idle timeout. Data frames are accepted only for
an approved, live session. Stated limit: the server relays session traffic and can inject into an
open session; phase 2 adds an end-to-end session key bound in the envelope.

### 7. Server side

- **Tables** (partner-wide first per `docs/agents/tenancy-rls.md`; RLS in the creating migration;
  registered in cascade, merge and export lists): `operator_signing_keys` (partner_id),
  `operator_trust_bundles` (partner_id), `operator_approvals` (org_id), `operator_standing_rules`
  (partner_id XOR org_id).
- **Attachment:** one function attaches the matching approval/rule to a Tier A command. It is called
  from `prepareClaimedCommandsForDelivery` **and** from a wrapper around `sendCommandToAgent` /
  `sendCommandToAgentAwaitResult`, so direct-push paths are covered. The server never signs.
- **No-human producers** in v1 that get rules: automations/scheduled scripts, patch scheduler,
  software deployment, backup scheduler, remediation scripts. Everything else (DR, offboarding, containment, fleet
  findings, AI/Wisp) creates a pending action approval for a human. AI/Wisp never holds a key.
  A changed Tier A settings block (§1) creates a pending rule for an operator to sign. A network
  monitor whose HTTP method is not `GET` or `HEAD` has no rule type in v1, so its checks are refused
  under `enforce`; the monitor page says so.
- **Web UI** (management only, no signing): bundle page (keys, roles, threshold, mode, fingerprint),
  pending approvals (approve on phone), rules with "stopped matching" status, refusals from audit.

### 8. Rollout

1. Agents ship with the gate. With no pin they stay `off`; a pinned partner starts in `audit`.
2. Operators install the app, create keys, and deliver the first bundle's fingerprint to devices
   through their own deployment channel (§2); devices pin only a matching bundle.
3. Once an enforce-capable agent ships, a signed bundle change sets a pilot group to `enforce`;
   watch refusals.
4. Fleet-wide `enforce`.

## Cut from v1

Web/WebAuthn signing; USB/NFC security keys (later: only through the mobile app or a separately
installed desktop app, which render before signing, never through the web origin); site scope; rule
`notBefore`; bundle expiry; per-type canonicalizers (replaced by whole-payload hashing +
exclusions); rules for DR/offboarding/containment/AI; the ">500 devices becomes a rule" path (chunk
instead).

## Builder's calls

- File layout inside `opsign` and the API service split.
- Replay/high-water store format (must survive restarts and be pruned).
- UI wording and placement (one home at partner level, per `docs/agents/settings.md`).

## Delivery order

Each wave is its own PR (or PR set) and review. Waves 1 to 7 are audit only: no code path refuses
a command, an update or a heartbeat field. Enforce comes last, so that when a pilot group moves to
`enforce`, standing rules, session approvals and the management UI already exist and scheduled work
keeps running (Goals 3 and 4).

1. **Audit-only agent core:** canonical format freeze with golden vectors (Go + TS), tier table,
   pin with local fingerprint anchor, bundle chain walk, gate in `audit`, high-water time with its
   slack budget, replay store, reset counter and recovery, identity pin, updater floor and watchdog
   check in report-only form; wired for `script` first. Until wave 8, a bundle whose mode is `enforce` is
   pinned but run as `audit`, and the agent says so in its audit report (§6 step 6). Until wave 3
   stores audit reports on the server, they go to the agent's local log only. Tests include:
   - Phone and device clocks both a year ahead: an approval verifies, the mark jumps, the approval is
     pruned, the clocks are fixed. After either reset, a new approval verifies, and the used approval
     and the used `time-reset` envelope are refused.
   - A 24-hour approval issued at 09:00 and delivered at 12:00 verifies after a 2-minute session
     approval issued at 10:00 was used and pruned.
   - A used `once` rule and an older `ruleEpoch` stay refused after a reset.
   - An approval from a phone a year ahead is refused on a device with the right time. A device whose
     clock is behind accepts a normal approval while its mark is current; with both behind it refuses,
     then accepts after a `time-reset`.
   - Every heartbeat key and field has a row in the settings table.
2. **Mobile app:** separate signing key, render-then-sign, QR key-add, fingerprint view
   (critical path: app-store review).
3. **API:** tables, attachment on queue **and** direct-push paths, audit reports stored on the
   server.
4. Widen the audit gate to all Tier A command types and heartbeat fields. Tests include:
   - `software_install` with a `downloadUrl` and no `checksum` is reported (refused from wave 8); a
     package-manager install without either is not.
   - A changed `feature_update_settings` or `patch_source_settings` block without a matching rule is
     reported (refused, with the old policy left in place, from wave 8); an unchanged block is not.
     The camelCase spelling of the same block gives the same result.
   - Each row of the binding table has a case where the delivered value differs from the approved one:
     a backup payload without `storageIdentity`, a backup session for another bucket, a session with
     the right identity whose object URL is on another bucket, a restore whose manifest has another
     digest, a Homebrew name with a tap, and a short Homebrew name that resolves to a third-party tap.
   - Both HTTP checks need no approval with `GET`, `HEAD` or no method; `POST` and `PUT` do.
   - `monitoring_settings` needs a rule only when a watch has `auto_restart` on.
5. Standing rules + the five producers and the Tier A heartbeat settings. Tests include a valid rule
   signed for another organization, for another device ID, and for this device ID with another
   hostname: each is reported (refused from wave 8), for a command and for a settings block. A rule
   for the device's own organization, or for its own ID and hostname, passes.
6. Web management UI, including audit reports and the block on `enforce` with fewer than two admin
   keys.
7. Session starts.
8. **Enforce:** refusal in the gate, updater floor and watchdog; prove on a test group.

## Open question for review

Wave 1 ships before the mobile app, so no real operator key exists yet. Is it enough to prove
wave 1 with unit tests and golden-vector test keys, or should wave 1 wait for wave 2?
