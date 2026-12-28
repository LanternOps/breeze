---
title: Remove software from the inventory list, and keep it removed
status: Approved; decisions ruled (owner, 2026-12-19)
date: 2026-12-19
issues: "#8959 (this spec)"
epics: "#13119 (act on devices where you find them)"
plan: "docs/superpowers/plans/vuln-patch/2026-12-19-software-inventory-remove.md"
related: "#13115 (application drawer actions), #13205 (uninstall outcome in the Activity feed), #7947 (multi-select), #13124 (shared list), #3616 (remediate preview), #7037 (registry fallback), #5505 (desired-state install)"
---

# Remove software from the inventory list, and keep it removed

Evidence labels:

- **verified**: the author re-read the code at `origin/main` `0f2244aa67` (2026-12-19), cited as `path:line`.
- **inferred**: a conclusion drawn from verified facts, not observed running.

Web paths are relative to `apps/web/src/`, API paths to `apps/api/src/`, agent paths to `agent/`, unless
they start with `apps/`, `packages/` or `docs/`. Citations without a label are verified.

**Binding rules.** `docs/agents/ui-coherence.md` rules 3 (an object carries its actions), 5 (act on the
set you see), 8 (one action, one dialog), 9 (every action answers; friction matches risk), 14 (one
overlay grammar) and 15 (five states). `docs/agents/tenancy-rls.md` for the one new table.
`docs/agents/settings.md` rule 1 for where "keep removing" is configured. The shared list spec
(`docs/superpowers/specs/web-ui/2026-12-11-shared-list-component-spec.md:630,688`) reserves this
feature's slot in the application drawer and leaves the bulk endpoint, the large-count confirmation,
progress and keep-removing behaviour to this spec.

---

## 1. Problem

The issue asks for two things from the fleet Software Inventory row of an application the agents
discovered:

1. **Remove it now** from every device that has it, with the device count, sample hostnames and
   type-the-count for a large set, progress on the row and in the drawer, and failure reasons that do
   not look like success.
2. **Keep removing it**: when the same name and vendor is reported again (a reinstall, or a device that
   did not have it at the time), queue the uninstall again without another click. Deny stays "mark it
   blocked". A row can be denied without removal, or set to keep removing.

The owner's comment on the issue sets the shape: enforcement has one home, the policy. Remove arms the
Default Blocklist for that title rather than keeping a second decision table beside it.

## 2. Users and scope

| Who | What they do here | Level |
|---|---|---|
| Partner technician, all organizations selected | Removes a title from devices across several customers at once; sees which organizations the run covered | partner view, one run per organization |
| Partner or organization technician, one organization selected | Removes a title from that organization's devices, optionally keeps removing it | organization |
| Partner administrator | Keeps a title removed for every customer through a partner-wide blocklist in the software policy editor | partner (policy editor, not the inventory row; see OD-3) |
| Site-restricted organization user | Removes only from devices in their allowed sites; the preview never counts devices outside them | site ceiling (app layer) |
| AI assistant and MCP clients | Proposes a removal; a person approves it with the frozen device list | as the requesting user, Tier 3 |

Out of these, only the partner-wide keep-removing case does not go through the inventory row. The
reason is in OD-3.

## 3. What exists today

### 3.1 The inventory row and the drawer

- The row menu has Approve, Deny, Clear (only when the row is allowed or blocked) and Create policy.
  There is no Remove (`components/software/SoftwareInventory.tsx:552-637`). The menu is a hand-written
  `fixed z-50` panel (`:574-576`), not `shared/ActionMenu.tsx` (rule 3 debt).
- The application drawer is the shared device list with selection and a bulk bar
  (`components/software/ApplicationDevicesDrawer.tsx:69-92`). Its only handler is Deploy software
  (`:24-26`). The page-action slot is empty with the comment "Mass uninstall (#8959) fills this slot"
  (`components/software/softwareDeviceList.tsx:28-29`). The standard registry holds no uninstall
  (`components/devices/list/deviceActions.ts:99`; `packages/shared/src/constants/deviceBulkActions.ts:13-37`).
  Page-only bulk actions are listed in `DEVICE_PAGE_BULK_ACTION_IDS` (`deviceBulkActions.ts:44`) and
  resolve "all matching" through `POST /devices/query/targets` (`deviceBulkActions.ts:39-43`).
- The row's Blocked or Allowed badge is computed from every active policy's rules, keyed by name and
  vendor, last write wins across policies (`services/softwareInventoryReads.ts:45-91`).
- `components/software/SoftwareInventoryView.tsx` is dead code: it calls `GET /software/inventory`
  (`:62`) and `POST /software/inventory/:deviceId/:softwareId/uninstall` (`:144-145`); the API has only
  the two GET routes (`routes/software.ts:1520`, `:1576`). It is exported from
  `components/software/index.ts:6` and nothing imports that barrel (repo-wide grep, 2026-12-19).

### 3.2 The one-device uninstall

- `POST /devices/:id/software/uninstall` takes `{ name, version? }`, needs `devices.execute` and MFA,
  checks the site allowlist, refuses a decommissioned device and queues `software_uninstall` with
  `source: 'device_software_tab'` (`routes/devices/softwareActions.ts:135-194`). No bulk path exists.
- It uses `queueCommandForExecution` (`:161-164`), so an offline device gets the `standard` delivery
  class (`services/commandOfflinePolicy.ts:312-316`), 168 hours by default
  (`services/commandOfflinePolicy.ts:67-68`). At claim time the requester's permission is re-checked
  (`services/deviceActionCommandRevalidation.ts:30-42`).
- The device's Installed Software tab shows running, succeeded and failed with a plain-language hint
  (`components/devices/DeviceSoftwareInventory.tsx:196-251`; hints in
  `components/devices/softwareUninstallOutcome.ts`, `failureHintKey`). Nothing on the inventory row or
  in the drawer shows an outcome. #13205 owns the Activity feed.

### 3.3 The agent

- Uninstall is by name and version (`internal/remote/tools/software.go:142-167`). Windows tries winget
  with the version, then without, then the machine-wide Uninstall registry entry (`:182-234`). The
  registry path uses the MSI product code or the entry's `QuietUninstallString` and refuses an entry
  with neither, never guessing silent switches (`internal/remote/tools/software_uninstall_registry.go:25-37`,
  `:251-262`); it refuses more than a fixed number of matching entries (`:346`). Discovered software is
  covered at the command level, with no catalog item.
- macOS removes `/Applications/<name>.app` and ignores the version (`software.go:252`). Linux refuses
  protected packages such as the kernel, libc and the package manager (`software.go:45-80`, `:285-308`).
- The API knows the Breeze agent's own product names (`routes/agents/agentSelfInventory.ts:31-38`) and
  uses them to normalise the inventory version. A fleet-wide removal needs them as a refusal list too
  (section 4.3).

### 3.4 Policies, arming and the workers

- A software policy is owned by an organization or a partner, exactly one
  (`db/schema/softwarePolicies.ts:104-122`; CHECK `software_policies_one_owner_chk`). Partner-wide
  software policies exist and are fully registered (`__tests__/integration/rls-coverage.integration.test.ts:1192`).
- **One software policy governs a device.** The resolver takes the closest configuration-policy
  assignment that links a software policy; a device with a closer assignment to another policy is
  excluded (`services/featureConfigResolver.ts:2105-2119`). The Default Allowlist and Default Blocklist
  are both org-assigned, so they compete for the same devices; `checkDefaultListPlacement` refuses a
  write into a list that would govern no device (`services/softwarePolicyCoverage.ts:116-139`).
- Deny finds or creates the org's "Default Blocklist" with `enforceMode: false`
  (`services/softwareInventoryPolicy.ts:541-623`, `:620`) and links it to an org-assigned configuration
  policy (`:106-193`). Nothing on the inventory page arms it. Clear removes the title from both default
  lists (`:666-739`). Inventory writes need `devices.write` and MFA (`routes/softwareInventory.ts:123,148,173`).
- Arming is per policy and per verb: `mode !== 'audit'`, `enforceMode`, and `remediationOptions.autoUninstall`
  for uninstall (`services/softwarePolicyService.ts:234-276`).
- The compliance worker sweeps every 15 minutes (`jobs/softwareComplianceWorker.ts:87`). For an armed
  policy and a device with an `unauthorized` violation it applies grace and a cooldown (default 120
  minutes, `:88`, `:208-231`, `:272-302`) and queues a remediation job (`:1229-1253`). Uninstall has no
  attempt limit; only the install verb has a consecutive-attempt counter and a `gave_up` state
  (`db/schema/softwarePolicies.ts:176-183`; `jobs/softwareComplianceWorker.ts:316-340`). A failed uninstall
  is retried at every cooldown, without end.
- The remediation worker uninstalls **every** `unauthorized` violation on the device for that policy,
  not one title (`jobs/softwareRemediationWorker.ts:560-581`, `:607-642`). A verified manual job overrides
  `enforce_mode_off` and `auto_uninstall_off` (`:418-442`) and skips the cooldown (`:494-514`). It queues
  with `queueCommand` and no `deliverBy` (`:623-639`), which keeps the legacy execution clock
  (`services/commandQueue.ts:793-795`), 30 minutes for uninstall (`services/commandTimeouts.ts:119-121,391`).
  Inferred: a policy uninstall to an offline device expires within about 30 minutes, while the same
  command from the device page waits up to 168 hours.
- The result handler writes a failure and its reason into `remediation_errors` (last 25) and sets
  `failed`, or sets `completed` and schedules a verification scan (`routes/agents/helpers.ts:1136-1271`).
  **Only the HTTP result route calls it** (`routes/agents/commands.ts:675-677`). The WebSocket result
  path runs the install reconcile and the per-type handler map (`routes/agentWs.ts:3096-3099`), and the
  map has no `software_uninstall` entry (`services/commandResultHandlers.ts:1538` onward). Inferred: a
  policy uninstall whose result arrives over the socket leaves the compliance row `pending`, and
  `shouldQueueAutoRemediation` reads `pending` as in progress (`jobs/softwareComplianceWorker.ts:282-284`),
  so a failed uninstall is never retried until the device scans compliant.
- Inferred: no path settles a row whose command expired or was cancelled undelivered either (no other
  writer of `software_compliance_status` touches it), with the same stuck `pending` result.
- Inferred, flagged by the Codex read: the compliance worker stamps `pending` and
  `lastRemediationAttempt = now` right after it enqueues the job (`jobs/softwareComplianceWorker.ts:1293-1307`),
  and an `auto` job that reads that stamp defers itself for the cooldown and leaves the row `pending`
  (`jobs/softwareRemediationWorker.ts:514-546`). Whether it reads the stamp depends on commit timing; the
  plan must reproduce it on real Postgres before fixing it.
- Manual remediation: `GET /software-policies/:id/remediate/preview` returns the exact device ids,
  count and samples (`routes/softwarePolicies.ts:957-995`), capped at 500 devices with 10 samples
  (`services/softwarePolicyRemediationPreview.ts:32-35`). `POST /:id/remediate` needs `devices.execute`
  and MFA and takes those ids back (`routes/softwarePolicies.ts:997-1165`). It reads compliance rows
  that hold a violation, so a title added to a policy a moment ago has nothing to remediate until a
  check has run (`services/softwarePolicyRemediationPreview.ts:193-219`).
- The confirmation dialog asks for the typed count at 10 devices or more
  (`components/software/RemediateConfirmDialog.tsx:9-14`), the same gate as bulk permanent delete.
- Rule names match case-insensitively and `*` is a wildcard (`services/softwareRuleNameMatch.ts:1-23`).
  The rule schema is a non-strict object, so an undeclared rule key is stripped on save
  (`routes/softwarePolicies.ts:57-64`, comment at `:92-95`).
- `remediationOptions.maintenanceWindowOnly` exists in the type and the route schema, marked "not yet
  implemented" (`db/schema/softwarePolicies.ts:96`; `routes/softwarePolicies.ts:94-101`).

### 3.5 Maintenance windows

Breeze maintenance windows are suppression windows. The only claim-time hold is for `install_patches`,
inside a window with `suppressPatching` (`services/patchJobFinalizer.ts:152-167`). A hold is registered
per command type and receives only the device id (`services/commandClaimEligibility.ts:280-298`). Windows
carry `suppressAlerts`, `suppressPatching`, `suppressAutomations` and `suppressScripts`
(`db/schema/configurationPolicies.ts:408-411`; `services/featureConfigResolver.ts:3646-3652`).
Uninstalls are not held.

### 3.6 AI and MCP

`manage_software_inventory` offers list, names, devices, approve, deny and clear
(`services/aiToolSchemasSoftware.ts:30`); the writes are Tier 3 supervised with `devices.write`
(`services/aiGuardrails.ts:684`, `:1091`, `:2848-2856`). `manage_device_software` uninstall is Tier 3
supervised with `devices.execute` (`:683`). `manage_software_policies` create and update are supervised
and may set `autoUninstall` (`services/aiToolsPolicyPrereqs.ts:455-480`). A fleet script approval pins
the frozen device list in a mandatory effect digest (`services/actionIntents/pinnedEffectPolicy.ts`,
`run_script_on_targets`).

## 4. Proposed design

### 4.1 Model in one paragraph

**Remove now** is a removal run: a server-resolved set of devices that have the title, confirmed with
the exact ids, one `software_uninstall` per installed version per device, recorded in a new
`software_removal_runs` row with one `software_removal_run_targets` row per device (the
`fleet_remediation_runs` pattern, `db/schema/fleetFindings.ts:70-115`), so the row and the drawer can
show progress and failure reasons, and so the run can be stopped.
It does not need, read or change a policy. **Keep removing** is a flag on one rule of a blocklist,
`autoRemove: true`, written into the org's Default Blocklist by the inventory row and editable on any
blocklist in the policy editor. The compliance and remediation workers treat a rule with the flag as
armed for uninstall, for that rule's matches only. Deny without the flag stays a badge. The policy stays
the one home for "keep removing" (settings rule 1); the inventory row is a shortcut that writes into it,
as Deny already does.

### 4.2 Web

**Inventory row.** Coordination with #7947 (spec
`docs/superpowers/specs/web-ui/2026-12-19-multi-select-non-device-lists-spec.md`): that feature's W1 and
W2 port the titles table onto the shared list (`ObjectList`) and own its action registry, its
policy-status filter and bulk Approve, Block and Clear. This feature does not port the table and does not
add a row menu to the hand-written table. It adds its actions to that registry, on the row and the bulk
bar, after #7947's W2 has merged:

- **Remove from devices...** Opens the removal dialog for every device in scope that has the title.
- **Keep removing** (when the title is denied without the flag, or not on a list yet) and **Stop
  removing** (when it has the flag). On the bulk bar both act on up to 100 ticked titles; Remove from
  devices acts on one ticked title at a time (one run per title, section 6). As #7947 rules for its bulk
  writes, these are disabled with all organizations selected until one organization is chosen. Stop removing clears the flag and keeps the Deny. Clear keeps its meaning and, because it removes
  the rule, also ends keep removing.
- A status line under the badge when a run is active or a keep-removing title has failures:
  "Removing: 12 queued, 3 running, 40 removed, 2 failed" and "Keep removing: on". The counts open the
  drawer filtered to that state (rule 5: a count opens its set).

**Application drawer.** `SOFTWARE_APP_DEVICES_PAGE_ACTIONS` gets one page action, `software-remove`, on
the `row` and `bulk` surfaces, gated by `devices.execute`. It opens the same removal dialog with the
selection (ids, or "all matching" resolved through `/devices/query/targets`). A **Removal** column comes
from a new `softwareRemoval` projection: the latest removal state of this title on that device
(queued, waiting for device, running, uninstalled and waiting for inventory, removed, still present,
failed with the hint, expired, cancelled, gave up), with the raw agent error as text in the title.
"Removed" means a complete inventory report after the uninstall no longer lists the title (the
absence-eligible reports of `services/softwareInventoryObservations.ts:177-204`); a successful command
alone shows "uninstalled, waiting for inventory". A drawer filter on that column lets the technician
select the failed devices and retry (rule 5).

**The removal dialog** (one dialog, rule 8). Built on `ConfirmDialog`. It calls the preview, then shows:

- the title, the vendor, and the organizations covered (with all organizations selected, one line per
  organization);
- the device count, ten sample hostnames, how many are offline now ("they are removed when they next
  check in, within the queue window, 7 days by default"), and how many are skipped and why (outside your sites, protected title,
  approved by a policy, installed by a policy, same name from another vendor, decommissioned);
- for a set above the cap, the total and the cap, and that keep removing reaches the rest;
- a **Keep removing it when it is found again** checkbox, shown only when one organization is in scope
  and the Default Blocklist governs at least one of the devices. When it governs only some, the dialog
  says how many and names the policy that governs the rest (from `resolveSoftwarePolicyCoverage`);
- type-the-count at 10 or more devices, the existing `TYPED_CONFIRM_THRESHOLD`. The typed-count block
  moves out of `RemediateConfirmDialog` into a shared part so both dialogs ask the same way (rule 9).

Confirm goes through `runAction`. The toast says what was queued, how many wait for offline devices,
and links to the drawer filtered to this run.

**Stop.** While a run has undelivered commands, the row status line and the drawer header offer
**Stop removal**. It cancels the commands no device has claimed yet. A command an agent already runs
finishes; the dialog says so.

**Policy editor.** A blocklist rule gets an "Uninstall when found" toggle (`autoRemove`) in
`components/software/PolicyForm.tsx`. The policy-level "Auto uninstall" stays and means every rule.

**States** (rule 15). The preview has loading, error with retry, nothing to remove ("No device in your
scope has this application now"), no permission (Remove hidden without `devices.execute`, Keep removing
hidden without `devices.write` or organization-wide governance), and organization required (keep removing with all organizations
selected). New copy goes to all eight locales.

### 4.3 API

New routes under `/software-inventory`. The writes need `devices.execute` and MFA. Each takes
`{ orgId?, name, vendor? }` and an optional `deviceIds`. Without `deviceIds` the set is every device in
scope that has the title.

- `POST /software-inventory/remove/preview`. Read-only and arms nothing, so it needs no MFA, like
  `/remediate/preview` (`routes/softwarePolicies.ts:963-965`). It takes `devices.execute` rather than
  read, so a user who cannot run the removal is not shown its target list. It resolves from
  `software_inventory` (name and vendor, indexed at `db/schema/software.ts:251`) joined to `devices`
  under the request's RLS context, the org condition and the site allowlist. It excludes ephemeral and
  parked devices, decommissioned devices and non-agent rows. It returns per organization: `deviceIds`
  (at most 500, the command cap in `deviceBulkActions.ts:87-93`), the installed versions per device,
  `totalDevices`, `capped`, `offlineCount`, samples, `skipped` by reason, and for one organization the
  keep-removing coverage (devices the Default Blocklist governs, and the policies that govern the rest).
- `POST /software-inventory/remove`. Body adds `deviceIds` (required, the preview's ids) and
  `keepRemoving?: boolean`. The server re-resolves the set and intersects it with the posted ids, so
  what runs is what was shown and cannot widen. It refuses the whole request with 403 if any id is
  outside the caller's sites, as remediate does (`routes/softwarePolicies.ts:1046-1054`). It writes one
  `software_removal_runs` row per organization and one target row per device (with skipped devices and
  their reason), then queues one `software_uninstall` per (device, installed version) through
  `queueCommandForExecution` with `{ userId, preferHeartbeat: false }` and payload
  `{ name, version, source: 'software_inventory', removalRunId }`, in bounded batches. With
  `keepRemoving`, it first sets the flag on the Default Blocklist rule (below) and stamps `policyId` on
  the payload, so the result handler and the in-flight check see these commands as the policy's.
- `POST /software-inventory/keep-removing` and `POST /software-inventory/stop-removing`.
  `{ orgId?, titles: [{ name, vendor? }] }`, 1 to 100 titles (the row sends one). Need `devices.write`, `devices.execute`, MFA and
  `canMutateOrgWideGovernance` (`services/siteCeilingAccess.ts:67`), as the policy write routes do
  (`routes/softwarePolicies.ts:290`, `:637`): keep removing acts on every device the list governs, so a
  site-restricted user cannot arm it. Keep-removing finds or creates the Default Blocklist exactly as
  Deny does (same lock, placement check, relink and its refusals,
  `services/softwareInventoryPolicy.ts:541-663`), adds the rule if missing, sets `autoRemove: true`,
  sets `enforceMode: true` on the policy if it was false, and bumps `approvalGeneration`. `autoUninstall`
  is not touched, so other denied titles stay unremoved. If the list already has `autoUninstall` on, the
  dialog says that every title on it is already removed and the flag changes nothing. Stop removing
  clears the flag and cancels that title's undelivered policy-sourced uninstalls in the organization.
  Both queue a compliance check for the policy so the row reflects the change within one pass.
- `POST /software-inventory/removals/stop` with `{ runIds }` (1 to 100, so a row in the all-organizations
  view stops its one run per organization in one request). Cancels each run's unclaimed commands with
  `cancelDeviceCommands` (`services/commandCancelPropagation.ts:119`), marks the run `stopped`.
- `GET /software-inventory/removals?orgId&name&vendor`. The latest runs and their counts for the row.
  The inventory list response gains a small `removal` summary per row (active run counts, keep-removing
  on, failures in the last pass) from one grouped query per page.

**Refusals and skips** (each named in the preview, never silent):

- **Protected titles**: the Breeze agent's own entries (`routes/agents/agentSelfInventory.ts:31-34`) and
  Breeze Assist. The run and the flag are refused for them on every path, including the one-device
  route and the policy rule schema, so a blocklist cannot remove the agent that would carry out the
  removal. Linux protected packages are already refused by the agent.
- **Managed titles**: a title that a `security_agents` generated policy installs on that device
  (`services/securityAgents/managedSoftwarePolicyGuard.ts`) is skipped.
- **Approved**: a device whose governing policy is an allowlist that lists the title, or an org whose
  Default Allowlist lists it, is skipped as "approved by policy X". Keep removing is refused until the
  title is cleared from the allowlist.
- **Installed by a policy**: a device whose governing policy would install the title (`autoInstall`, a
  rule naming it) is skipped, so install and uninstall never alternate on one device.
- **Wildcards**: a title whose name contains `*` cannot get the keep-removing flag from the inventory
  row, because a rule treats `*` as a wildcard (`services/softwareRuleNameMatch.ts:11-14`). The one-off
  run is unaffected (the agent matches the literal name).
- **Ambiguous name on a device**: the uninstall command carries no vendor and the agent matches by name
  (`internal/remote/tools/software.go:142-167`). A device that reports the same name from another vendor
  is skipped as ambiguous rather than risking the other product. A keep-removing rule always carries the
  row's vendor; a row with no vendor gets a rule with no vendor, and the dialog says it matches that
  name from any vendor.

**Rule schema.** `autoRemove: z.boolean().optional()` joins `softwareRuleSchema`
(`routes/softwarePolicies.ts:57-64`), `normalizeSoftwarePolicyRules` (`services/softwarePolicyService.ts:319-350`),
the type `SoftwarePolicyRuleDefinition` (`db/schema/softwarePolicies.ts:25-32`), the AI tool rule schema
(`services/aiToolSchemas.ts:2064` area) and `PolicyForm`. It is valid only on a blocklist rule; an
allowlist or audit rule with it is a 400. Without these, the first save of the Default Blocklist in the
editor would strip the flag (non-strict schema).

**Arming the flag needs `devices.execute`.** A write that sets `autoRemove` on a rule, by any route or
tool, needs `devices.execute` as well as the route's own gate, the same rule `assertMayArmInstall` uses
for `autoInstall` (`services/softwarePolicyAuthorization.ts:6-16`). Running a removal and arming one are
the same authority.

### 4.4 Workers

**Per-rule arming.** `evaluateSoftwarePolicyArming` keeps its policy-level answer. A new
`evaluateRuleArming(policy, rule)` answers for one rule: armed when the policy is active, not audit,
`enforceMode` is true, and either `autoUninstall` is true or the rule has `autoRemove`. `enforceMode`
stays the policy's off switch: turning enforcement off stops every keep-removing title on it.

- The compliance worker queues a device when any `unauthorized` violation's matching rule is armed
  (today: when the policy is armed, `jobs/softwareComplianceWorker.ts:1233-1236`). The violation already
  carries the rule (`db/schema/softwarePolicies.ts:61-73`); the worker re-matches against the live rules
  rather than trusting the stored copy, because rule names are not unique.
- The remediation worker, for an `auto` job, uninstalls only the violations whose live matching rule is
  armed (today it uninstalls all of them, `jobs/softwareRemediationWorker.ts:560-581`). A verified manual
  job keeps today's meaning. This is the change that lets one title be armed without arming the rest.
- Grace and cooldown apply per (policy, device) as today.

**Hardening the automatic path** (applies to every armed policy, not only keep removing):

- **Attempt limit.** `software_compliance_status.uninstall_remediation_attempts` (consecutive, reset when
  no armed violation is left), and a `gave_up` state for the uninstall verb at a limit read like
  `resolveInstallRemediationMaxAttempts` (default 5). The row says "Gave up after 5 attempts" with the
  last reason; a person's retry from the drawer resets it.
- **Delivery window.** Policy uninstalls queue with the `standard` delivery deadline (`deliverByFor`),
  not the legacy 30-minute clock, so an offline laptop is not missed for good.
- **Both result transports.** `software_uninstall` results reach the same handler over HTTP and over
  the WebSocket, one shared function as `reconcileSoftwareInstallResult` already is for installs
  (`routes/agents/commands.ts:670-677`; `routes/agentWs.ts:3096-3099`).
- **Stale pending.** When a policy uninstall command ends without a result (expired, cancelled,
  timeout), the cancel and expiry paths settle the compliance row to `failed` with the reason, through
  the existing propagation hook (`services/commandCancelPropagation.ts:70-81`), so the next pass can
  retry. The cooldown stamp is written when a command is actually dispatched, not when the job is
  enqueued, so an `auto` job cannot defer itself on its own stamp (section 3.4).
- **One in-flight uninstall per title.** The in-flight check keys on (device, name, version) across
  every `pending` or `sent` `software_uninstall`, whatever its source, instead of filtering by
  `policyId` (`jobs/softwareRemediationWorker.ts:230-259`). A removal run and the policy then never send
  the same uninstall twice.

**Run targets.** `handleSoftwareRemediationCommandResult` (`routes/agents/helpers.ts:1136`) returns early
without a `policyId` today (`:1145-1151`). It gains a branch for `removalRunId`: set the target row to
uninstalled or failed with the redacted reason and the command id, update the run's counters, and close
the run when every target is terminal. The inventory ingest moves an uninstalled target to removed, or
to still present, on the device's next absence-eligible report. Cancel and expiry settle targets through
the same propagation hook as the compliance row.

**Maintenance windows** (OD-4). A claim-time hold for `software_uninstall` leaves a policy-sourced
uninstall pending while the device is in a window with `suppressAutomations`. A person's run and the
one-device uninstall are not held. The hold needs the command's payload source, so `TypeHold` takes the
command row instead of only the device id (`services/commandClaimEligibility.ts:283`), an internal
signature change for the one existing hold.

### 4.5 Agent

No agent change and no agent version gate. The command, its payload and its result are unchanged. The
known limits stay and are reported, not fixed here: macOS removal ignores the version, a per-user install
cannot be removed by the machine-wide paths (the `perUser` hint), and an entry with no silent uninstall
is refused (`noSilentMode`).

### 4.6 Audit

- `audit_logs`, through `writeRouteAudit`: `software_inventory.remove` (organization, title, vendor,
  requested, queued, skipped by reason, keepRemoving, runId), `software_inventory.remove.stop`,
  `software_inventory.keep_removing.on` and `.off`. Each queued command also writes
  `device.software.uninstall.queue` with the run id, as the one-device route does
  (`routes/devices/softwareActions.ts:172-183`).
- `software_policy_audit`: `inventory_keep_removing_on`, `inventory_keep_removing_off`, and from the
  worker `remediation_gave_up`. Existing worker events are unchanged.
- An AI-origin removal carries the intent through `aiOrigin`, as other device commands do.

### 4.7 AI and MCP

- `manage_software_inventory` gains `remove` (`{ orgId, softwareName, vendor?, deviceIds?, keepRemoving? }`)
  and `stop_removing`. Both Tier 3 supervised (one approver, OD-6 ruled A; no two-person rule),
  `devices.execute` (plus `devices.write` when `keepRemoving`). `manage_software_inventory:remove` joins the
  per-action mandatory effect-digest list (`PINNED_EFFECT_DIGEST_REQUIRED_ACTIONS`,
  `services/actionIntents/pinnedEffectPolicy.ts`) with the frozen device ids, so the approval is for the
  set the approver saw. The pin is the same mechanism `run_script_on_targets` uses; its approval scope is
  not copied (that tool is four-eyes).
- `manage_software_policies` accepts `autoRemove` on blocklist rules under its existing supervised gate,
  plus the `devices.execute` arming rule above.
- The tool description stops listing `maintenanceWindowOnly` as an option, since it does nothing.

## 5. Tenancy and data model impact

**Two new tables**, following `fleet_remediation_runs` and `fleet_remediation_run_targets`
(`db/schema/fleetFindings.ts:70-115`).

`software_removal_runs`:

| Column | Type | Notes |
|---|---|---|
| `id` | uuid pk | |
| `org_id` | uuid not null, FK `organizations` | the devices' organization; one run per organization |
| `software_name`, `vendor` | varchar(500), varchar(200) null | the title as the inventory reports it |
| `keep_removing` | boolean | whether the run also set the flag |
| `policy_id` | uuid null, FK `software_policies` ON DELETE SET NULL | the Default Blocklist when `keep_removing` |
| `requested_by_user_id`, `stopped_by_user_id` | uuid null, FK `users` ON DELETE SET NULL | |
| `devices_targeted`, `devices_skipped`, `devices_removed`, `devices_failed`, `devices_cancelled` | integer | counters kept with the target rows |
| `status` | varchar(20) | `running`, `completed`, `stopped` |
| `created_at`, `completed_at`, `stopped_at` | timestamptz | |

`software_removal_run_targets`:

| Column | Type | Notes |
|---|---|---|
| `run_id` | uuid, FK `software_removal_runs` ON DELETE CASCADE | pk with `target_device_uuid` |
| `org_id` | uuid not null, FK `organizations` | the run's organization |
| `target_device_uuid` | uuid not null, no FK | a snapshot, deliberately not named `device_id` so the device org-move trigger does not rewrite it (as the fleet precedent says) |
| `hostname_snapshot`, `site_id_snapshot` | varchar(255), uuid | for history after the device is gone or moved |
| `versions` | text[] | the versions the run uninstalls |
| `status` | varchar(20) | `skipped`, `queued`, `running`, `uninstalled`, `removed`, `still_present`, `failed`, `expired`, `cancelled` |
| `skip_reason` | varchar(80) | protected, managed, approved, installed_by_policy, ambiguous, outside_sites |
| `device_command_id` | uuid null | the latest command for this target |
| `result_summary` | text | the redacted agent reason |
| `queued_at`, `completed_at` | timestamptz | |

- **Shape 1**, direct `org_id`, for both: RLS enabled, forced, one policy `breeze_has_org_access(org_id)`
  in the migration that creates them. Auto-discovered by `rls-coverage.integration.test.ts`.
- **Why `org_id NOT NULL` and not org XOR partner.** These are operational records of commands sent to
  one organization's devices, like `script_execution_batches` (`db/schema/scripts.ts:349-357`) and the
  fleet remediation runs, not config tables. A partner technician's run across organizations is one run
  per organization, so each customer's erasure and export carry only their own history.
- **Registration, both tables:** `CORE_ORG_CASCADE_DELETE_ORDER` (`services/tenantCascade.ts`,
  alphabetical; `software_removal_run_targets` sorts after `software_removal_runs`, its parent, and the
  FK is ON DELETE CASCADE, so the contract test's children-before-parents check must be confirmed in the
  plan, as the fleet tables were), `orgMergeRegistry.ts` (`repoint`), and `CORE_TENANT_EXPORT_POLICY`
  (every column `included`; `result_summary` is redacted agent text; no json, jsonb or bytea).
- **No `device_id` column**, so no device cascade, detach or org-move list. A moved device's history stays
  with the organization that ran it, which is the "not moved" disposition by construction.
- **No composite FK to an `org_id` column.** If the plan adds `(run_id, org_id) → runs(id, org_id)` to pin
  the target's organization, it must be `DEFERRABLE INITIALLY IMMEDIATE` (`docs/agents/tenancy-rls.md:42`).
- `device_commands` keeps its documented system-scoped status (`docs/agents/tenancy-rls.md:38`); the
  feature reads per-device state from the target rows, so no new read of `device_commands` is needed on
  the request path.

**One new column, `software_compliance_status.uninstall_remediation_attempts`** (integer not null default
0). The table is device-id scoped through a join (`rls-coverage.integration.test.ts:1266-1273`) and is
in no org cascade, merge or export list (verified by grep of the three registries), so the column needs
no export classification.

**No new column for keep removing.** `autoRemove` is a key inside `software_policies.rules`, a jsonb
column already classified `excludedOpen` (`services/tenantExportPolicyRegistry.ts:1028`). The rules column
is dual-owned today, so a partner-wide blocklist carries the flag with no tenancy change; the worker
already fans a partner-wide policy out by the device's organization (`jobs/softwareComplianceWorker.ts:845-871`).

**Migrations.** Two hand-written files (the column in plan wave W1, the run tables in W3a), named after the newest
committed migration at the time of the wave, idempotent, no inner transaction, then
`pnpm db:check-drift`. Neither writes rows, so neither elects system scope.

## 6. Out of scope

- Other drawer actions (run a script, reboot) on the devices that have an application: #13115. This
  spec adds one page action in the slot and does not change the registry for the rest.
- The uninstall outcome in the device Activity feed: #13205. The run and the command row are the source
  it can read; this spec does not add feed entries.
- Removing several titles in one request. The run is per title; the bulk bar's Remove from devices acts
  on one ticked title (owner question in the plan). Bulk Keep removing and Stop removing (up to 100
  titles) are in scope. Selection, the status filter and bulk Approve, Block and Clear are #7947.
- Version-specific keep removing from the inventory row. A rule's `minVersion` and `maxVersion` remain
  available in the policy editor; the inventory flag is title-wide.
- Undo or reinstall. Clear and Stop removing stop future uninstalls and install nothing, as the issue
  asks.
- Removing per-user installs, and catalog-driven uninstall methods.
- Notifying the end user before removal (`notifyUser`, not implemented today).
- `maintenanceWindowOnly`: not implemented, and not used by this design (OD-4).
- A partner-wide Default Blocklist written from the inventory row (OD-3).

## 7. Open Decisions

**Rulings (owner, 2026-12-19).**

- **OD-1: B**, ruled by the owner. "Keep removing" is a per-title flag (`autoRemove`) on the blocklist
  rule, written into the Default Blocklist from the inventory and editable on any blocklist. Deny alone
  stays a badge.
- **OD-2: B**, author and independent read agreed. A new bulk endpoint with a server-side preview,
  recorded as a run; exact ids back, a cap, typed count at 10 or more.
- **OD-3: A**, ruled by the owner. The inventory row writes the selected organization's Default
  Blocklist; partner-wide "keep removing" is set on a partner-wide blocklist in the policy editor; a
  one-off removal may span organizations (one run per organization).
- **OD-4: B**, ruled by the owner. Automatic removals hold while a maintenance window that suppresses
  automations is active; a person's "remove now" still runs.
- **OD-5: A**, author and independent read agreed. A run table plus per-device target rows with a device
  snapshot.
- **OD-6: A**, ruled by the owner. People need `devices.execute` and MFA; the AI and MCP path is the same
  tier as other destructive AI actions: one approver, with the exact device list pinned in the approval.
  No two-person requirement.
- **OD-7: A**, author and independent read agreed. A 5-attempt limit with a `gave_up` state for every
  armed policy.

The decision text below is kept as the record of the options.

**Advisor quorum.** An independent Codex read ran (section 9). It agreed with the author on OD-1, OD-2,
OD-3, OD-4 and OD-7, changed the author's position on OD-5, and disagreed on OD-6, where both positions
are recorded.

**OD-1. Where does "keep removing" live?**
Context: Deny adds a title to the org's Default Blocklist with enforcement off. Arming today is per
policy: `enforceMode` plus `autoUninstall` arms every rule in it. Only one software policy governs a
device (closest assignment wins), so a second org-assigned list competes with the Default Blocklist for
the same devices instead of adding to it. The owner's comment asks that Remove arm the Default Blocklist
for that title, not keep a second table.
- A. Arm the whole Default Blocklist. Simplest; but every denied title on it starts being removed, and
  "deny without removal" is lost.
- B. A per-rule flag (`autoRemove`) on a blocklist rule. Only that title is removed; Deny stays a badge;
  the policy editor shows and edits the same flag. Needs per-rule arming in both workers.
- C. A separate, armed "Default Removal List" policy, with Clear sweeping all three. No worker change;
  but it competes with the Default Blocklist and Default Allowlist for each device, so it would govern
  only the devices it wins.
Recommendation: **B**. It is the only option that keeps "denied" and "removed" separate inside the one
policy that governs the device.

**OD-2. How does the first removal run?**
Context: the remediate endpoints read compliance rows, which do not exist for a title until a check has
run, and a remediation job uninstalls every violation the policy has on the device, not one title. The
one-device endpoint queues one command per call with MFA.
- A. Add the title to the policy, run a check, then reuse remediate preview and remediate. No new
  endpoint; but it removes every denied title on the selected devices, waits for a scan, and cannot run
  without keep removing.
- B. A new bulk endpoint with its own preview, resolved from the inventory, queuing one uninstall per
  device and version, recorded as a run. Works with or without keep removing; one title only.
- C. A browser loop over the one-device endpoint. No server work; but no atomic preview and confirm, no
  run to show or stop, and one MFA-gated call per device.
Recommendation: **B**, with the preview contract of remediate (exact ids back, cap 500, typed count at
10).

**OD-3. Level: organization, partner-wide, or both?**
Context: the repo default for new config tables is org XOR partner. Software policies already are
(partner-wide policies exist). The inventory's Default Allowlist and Default Blocklist are org-owned and
org-assigned, and an org-level assignment beats a partner-level one for every device, so a partner-wide
default list would lose in every organization that has used Approve or Deny.
- A. Organization for the inventory row (as Deny). Partner-wide keep removing through any partner-wide
  blocklist in the policy editor, which honours the same flag. A one-off run works across organizations
  with all organizations selected (one run per organization).
- B. A partner-wide "Partner Default Blocklist" written from the inventory row when all organizations
  are selected. One click for every customer; but silently loses to each org's default lists.
- C. Both: with all organizations selected, write the flag into each selected organization's Default
  Blocklist. Works per organization; but one click edits many customers' policies.
Recommendation: **A**. No new config table is added, so the org-only rule needs no exception; partner-wide
stays available where it actually governs devices.

**OD-4. Maintenance windows.**
Context: Breeze windows suppress work (alerts, patching, automations, scripts); they are not "allowed
work" windows. Only patch installs are held today. The unimplemented `maintenanceWindowOnly` option
would mean "run only inside a window", the reverse of what a window means here.
- A. Ignore windows, as today.
- B. Hold automatic (policy-sourced) uninstalls at claim time while the device is in a window with
  `suppressAutomations`; a person's run is not held, like the one-device uninstall.
- C. Run uninstalls only inside a window (implement `maintenanceWindowOnly`).
Recommendation: **B**. The issue asks to respect windows; B does so in the window's own meaning, and a
person who confirms "remove now" gets now.

**OD-5. How is a removal recorded: new tables, or progress derived from command rows?**
Context: the row needs counts, the drawer needs a state and a reason per device, and Stop needs a set
to cancel. Commands already live on `device_commands`, which has no RLS (system-scoped by design) and is
large. The compliance row holds one status per (device, policy) and a success clears earlier errors, so
it cannot hold a one-off run's history. Fleet remediation already records runs this way
(`fleet_remediation_runs` plus `fleet_remediation_run_targets` with a device snapshot, no device FK).
- A. Two org-owned tables, a run and its per-device targets, on the fleet remediation pattern;
  registered in the org cascade, merge and export lists; no device lists.
- B. One run table; per-device state read from `device_commands` by the run id on the payload.
- C. No table: counts and Stop derived from `device_commands` by type, organization and title, in a time
  window.
Recommendation: **A**. Per-device outcomes survive the device leaving or moving, the drawer reads a
tenant table under RLS instead of the system-scoped command table, Stop and audit have a subject, and
#13205 has a record to show. The author first proposed B; the Codex read proposed A, and the precedent
was checked before adopting it.

**OD-6. Who may remove, and with what friction?**
Context: the one-device uninstall and remediate need `devices.execute` and MFA. Deny needs
`devices.write` and MFA. Arming `autoInstall` needs `devices.execute`. Policy writes also need
organization-wide governance (a site-restricted user cannot make them). The AI's one-device uninstall and
inventory writes are Tier 3 supervised (one approver); four-eyes (two people) is used for externally
binding, destroy-or-rewind and authority-granting actions.
- A. Remove: `devices.execute` and MFA, typed count at 10. Keep removing: also `devices.write` and
  organization-wide governance, and arming the flag on any path needs `devices.execute`. AI: Tier 3
  supervised, with the frozen device list pinned in the approval.
- B. As A, but AI bulk removal and AI arming of keep removing are four-eyes, with the same pinned list.
- C. As A, but keep removing needs only `devices.write`, like Deny.
Recommendation: **A**, by the author: it matches the gates the same effect already has on one device, and
the pinned list binds the approval to the exact set. The Codex read recommends **B**: removing software
from up to 500 devices, or arming removal for every future device, is a larger and harder-to-undo effect
than any supervised action today. Both agree on the pinned list and on refusing C.

**OD-7. What does keep removing do when an uninstall keeps failing?**
Context: today a failed policy uninstall is retried at every cooldown (120 minutes by default) with no
end. A title the agent cannot remove silently (no silent uninstall) would retry forever.
- A. A consecutive-attempt limit with a `gave_up` state (default 5), shown on the row and the device,
  reset by a person's retry. Applies to every armed policy.
- B. No limit; rely on the cooldown.
- C. A limit only for keep-removing titles.
Recommendation: **A**. The install verb already has exactly this terminator; one rule for both verbs.

## 8. Test and rollout notes

**Tests.**

- **API (W1).** Route tests for preview and remove: exact ids back, set cannot widen, cap and `capped`,
  site denial of the whole batch, decommissioned and parked skipped, each refusal reason (protected,
  managed, approved, installed by policy), MFA and permission. An RLS integration test for
  `software_removal_runs` (cross-org read and forged insert fail with 42501), and the org cascade,
  merge and export suites, which fail only under **Integration Tests**. Result handler: run counters,
  close on last terminal command.
- **Web (W2).** Dialog component tests (typed count at 10, offline note, skipped reasons, per-org
  lines, keep-removing coverage text), the drawer page action through the registry, the projection
  column, `no-silent-mutations`, eight locales. Playwright (`data-testid` only): remove from a row,
  stop a run, filter the drawer to failed and retry.
- **Workers (W3, W4).** Unit tests: only flagged titles are uninstalled by an auto job, a manual job is
  unchanged, `enforceMode` off stops flagged titles, re-match against live rules after a rule edit,
  attempt counter and reset, in-flight dedupe across sources, standard delivery deadline, the hold for
  policy-sourced uninstalls only, and the same compliance update for a result over HTTP and over the
  WebSocket. Integration on real Postgres: a partner-wide blocklist with `autoRemove` fans out by the
  device's organization (`docs/agents/tenancy-rls.md:103`), a stale `pending` row settles after a
  cancelled command, and the enqueue-then-defer race in section 3.4 is reproduced red before it is fixed.
- **Contract.** `deviceBulkActions` parity for the new page action id; the AI guardrail classification
  contract for the new actions; the effect-digest list.

**Agent version gating.** None. No agent change.

**Rollout.** No flag. Remove is a manual action behind `devices.execute`, MFA and the typed count.
Keep removing is off per title until a person turns it on. Plan waves W1 and W2 change behaviour for existing
armed policies (attempt limit, delivery window, hold); their release notes say so.

**Waves.** The implementation plan
(`docs/superpowers/plans/vuln-patch/2026-12-19-software-inventory-remove.md`) orders and splits the
waves; it supersedes the table that stood here. In short: W1 fixes the automatic uninstall path
(WebSocket results, delivery deadline, attempt limit, stale `pending`), shippable alone as a fix; W2 the
maintenance-window hold; W3a and W3b the removal runs and their outcomes; W4a keep removing; W5 the
removal dialog and the application drawer; W4b keep removing in the dialog and the policy editor; W6 the
titles row and bulk bar on #7947's registry (after #7947 W2); W7 AI and MCP. The test notes above use
the original wave names.

After plan waves W5 and W6, rerun `docs/agents/ui-coherence.md` §4 S3 in a browser and update its "today" column.

## 9. Advisor quorum (codex)

The author's positions were formed first. The questions and code pointers, without the author's answers,
went to `codex exec` (`gpt-6.3-astra`, read-only, `xhigh`, 2026-12-19). Codex read the code itself. Each
point below that this spec relies on was checked against the code before it was adopted.

**Agreed, unchanged:** a per-rule flag inside the one governing policy with `enforceMode` as the policy's
off switch (OD-1 B); a new inventory endpoint with its own preview, because remediation uninstalls every
violation on the device and needs compliance rows that do not exist yet (OD-2 B); the inventory shortcut
org-scoped with partner-wide rules through the policy editor (OD-3 A); a claim-time hold for automatic
removal in `suppressAutomations` windows and never a "run only inside a window" mode (OD-4 B); an attempt
limit with `gave_up` (OD-7 A); explicit delivery deadlines for policy uninstalls; protecting the Breeze
agent and refusing titles a policy installs.

**Changed because of the read:**

- Per-device target rows with a device snapshot, on the fleet remediation precedent (OD-5 A). Checked:
  `db/schema/fleetFindings.ts:70-115`.
- Policy uninstall results arriving over the WebSocket never reach the compliance handler. Checked:
  only `routes/agents/commands.ts:675-677` calls it; `routes/agentWs.ts:3096-3099` does not. Added to
  section 3.4 and to W3.
- The enqueue-then-defer race on the cooldown stamp (section 3.4, labelled inferred until reproduced).
- Keep removing needs organization-wide governance, as the policy write routes do. Checked:
  `routes/softwarePolicies.ts:290`, `:637`.
- "Removed" requires a later absence-eligible inventory report, not only a successful command. Checked:
  `services/softwareInventoryObservations.ts:177-204`.
- A device with the same name from another vendor is skipped as ambiguous, because the agent matches by
  name only.
- A Default Blocklist that already has `autoUninstall` on is called out in the dialog.

**Disagreed:** OD-6. Codex recommended four-eyes approval for AI bulk removal and AI arming; the author
recommended supervised with the pinned device list. The owner ruled A (supervised, pinned list).
