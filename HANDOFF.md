# Handoff: the words of the audit log say what happened

Branch `fix/audit-words-say-what-happened`, from `origin/fix/shared-parts-joined-54`. No pull request is open.

**Before merging: one API test is red on this branch.** `deviceEventFeed.search.test.ts`, "finds every entry that a device has by the name the page shows", reads the web's English texts and wants the same names in `apps/api/src/services/deviceEventFeed.ts`. That file was not mine to change. The lines are under "Lines for files of others". With them applied here the test was green; then they were taken out again. **Point 4 also has no effect until they are in**, because the server passes over codes that it does not know.

| Point | State | Note |
|---|---|---|
| 1. A refusal reads as success | fixed now | `AuditResultChip` in both cards for every result but a success |
| 2. Texts of the codes | fixed now | the six, and 35 more that said too much (list below) |
| 3. Rows named after their route | fixed now | no verb from those endings; five more segments and `link-groups` as well |
| 4. Search in the Activities | fixed in the web, **waits for the API lines** | 120 more codes are sent by the name that the list shows |
| 5. Raw kind in the details | fixed now | the same words as the line below |
| 6. Requests of privileged access | fixed now at 1280 px | at 1024 px and below the table still scrolls sideways under the actions |

## Texts of point 2

Each was checked at the place that writes it.

| Code | English text |
|---|---|
| `enrollment_key.purge_expired` | Deleted expired enrollment keys |
| `enrollment_key.public_download` | Installer downloaded |
| `hyperv.restore` | Started a Hyper-V restore |
| `patch.rollback` | Queued a patch rollback |
| `patch.version.release` | Lifted the hold on a patch version |
| `report.generate` | Started a report run |
| `audit.baseline.apply` | Queued the application of an audit baseline |
| `ai.script.unattended_run` | Approved an unattended AI script run |
| `backup.vault.sync` | Queued a vault sync |
| `backup.verification.run` | Started a backup verification |
| `backup_provider.connection.sync` | Queued a backup provider sync |
| `bmr.instant_boot.create` | Started an instant boot |
| `bmr.media.create` | Queued a recovery media build |
| `bmr.vm_restore.create` | Started a VM restore |
| `device.filesystem.system_cleanup.run` | System cleanup run |
| `device.isolation.release` | Requested the end of device isolation |
| `device.oem_updates.run` | Requested an OEM update run |
| `device.pam_reconciliation_reset` | Requested a PAM reconciliation reset |
| `device.recovery_key.rotate` | Requested a recovery key rotation |
| `device.wake_on_lan` | Requested Wake-on-LAN |
| `device.warranty.refresh` | Queued a warranty refresh |
| `device_group.refresh` | Queued a device group refresh |
| `edr.connection.push_test` | Requested an EDR test event |
| `edr.connection.sync` | Queued an EDR sync |
| `huntress.integration.sync` | Queued a Huntress sync |
| `ml.remediation_suggestion.execute` | Requested a suggested remediation |
| `monitor.test` | Started a monitor test |
| `partner_sending_domain.check` | Requested a sending domain check |
| `partner_sending_domain.test` | Queued a test email from a sending domain |
| `patch.advisory.feed_sync` | Queued a patch advisory sync |
| `pax8.integration.sync` | Queued a Pax8 sync |
| `script.execute` | Requested a script run on device |
| `script.execution.cancel` | Requested to stop a script run |
| `ai.script.executed` | AI requested a script run |
| `ai.command.executed` | AI queued a command |
| `software.deployment.retry` | Queued a software deployment again |
| `software_policy.check` | Queued a software policy check |
| `vulnerability.manual_sync` | Queued a vulnerability source sync |
| `webhook.retry` | Queued a webhook delivery again |
| `webhook.test` | Queued a webhook test |
| `automation.run.cancel` | Requested to stop an automation run |

Checked and left, because the text is true when the row is written: among others `accounting.*.sync`, `m365.sync.run`, `backup.storage_credential.check`, `device.isolation.extend`, `device.agent_token.rotate`, `contract.invoice.generate`. Codes that the API builds from a variable were only looked at in a list, not each at its place.

## Deviations

- `patch.rollback` says "Queued": its command waits for a device that is offline.
- `device.filesystem.system_cleanup.run` is written when the cleanup is sent and again when it ended, so its text claims neither.
- Point 2 gives the action filter of the audit log 12 more groups (EDR, webhooks, reports and others), because its groups come from the codes that have a text.
- Point 3: a POST says "submitted", which is the rule for an unknown code. "Created" would be wrong for `accept-invite`. `users/resend-invite` still says "invited", because that whole word is in the list of verbs.
- Point 3: `edr/connections/:id/push` still says "sent".
- Point 4: fifteen rare codes stay out to keep under 250. Codes that no device has (users, organizations, partners and so on) are no longer sent. Spanish came closest to the limits with the letter "d".
- Point 6: a long device name is cut too. With the widths of the audit tab alone, a name of 54 letters still pushed the state under the buttons.
- Point 6: the whole path also stands under the file name, since not everybody can open the answer dialog. `PamRespondModal.tsx` was not named in the brief; its path is no longer cut.
- Files touched that the brief did not name: `dashboard/types.ts` (the field `result`), and in `e2e-tests/narrow-windows/` also `pages.ts` and the spec. The guard for the width does not look into tables that scroll sideways, so the spec has a test of its own for the state.
- There are two commits more than points: a small correction to point 1, and one to point 2 after the review.

## Checks

- `npx astro check`: 7284 files, 0 errors, 0 warnings. It started before the last commit, which changes only texts and the test of them.
- Web tests, 1078 of 3769 files: all in the changed folders and all that read the source from disk. 1076 files passed, 2 failed (19305 tests passed, 2 failed). The two fail in the same way on the base: `backup/backupTexts.test.tsx` "keeps every tab in the strip…" and `devices/deviceTabFilters.address.test.tsx` "gives up on a server that never answers…".
- API tests, 5 files that read the web's texts or belong to the search: 4 passed, 1 failed (the one above).
- Guard for narrow windows, on the built application: 142 of 142 passed. It ran before the last commit, which changes only texts.
- `pnpm pre-pr`: 79 passed, 1 failed. The one was the Go linter, because a system header (`pcap.h`) was missing on the machine. After it was installed, that step alone was run again with 0 issues; the whole of `pre-pr` was not run a second time. This branch changes no Go file.
- No API file changed, so no integration tests were run.
- Measured in Chromium with made-up answers at 360, 768, 1024 and 1280 px in English and German. The chip fits its cell at every width. At 1280 px the buttons covered the state by 285 to 350 px before, and now there are 104 to 154 px between them. At 1024 px they still cover it by 102 to 152 px until the table is scrolled.
- One reviewer read the difference. Two texts that said "Started" became "Queued", one became "Requested", and an Italian text was corrected.

## Seen red first

| Point | What failed |
|---|---|
| 1 | 4 tests: no chip for failure, denied, dispatched |
| 2 | 42 tests, for example `hyperv.restore` read "Hyper-V: restored"; after the review 3 more |
| 3 | 21 tests, for example "Software policy: downloaded" |
| 4 | 3 tests: a German search sent no codes |
| 5 | 1 test: "on audit_log" under the title |
| 6 | 3 tests of the list, and the guard: the state was 285 to 301 px under the buttons |

`automation.run.cancel` was changed together with its test, so it was not seen red.

## To look at in a browser

1. Dashboard, "Recent activity", at 360 px: needs one failed, one denied and one sent action. Each has its chip, a success has none.
2. An organization, "Overview", card "Recent activity": the same data.
3. Audit log in German: needs a script run, a Hyper-V restore and a changed download policy. The texts say "angefordert", "gestartet" and "Software › Download-Richtlinie: aktualisiert".
4. A device, "Activities", in German, **after the API lines are in**: needs a request for isolation. Search "Isolation" and find it.
5. Audit log, details of an entry without a name: the line under the title names the kind in words.
6. Privileged access, "Requests", at 1280 px: needs a waiting request with a long path. The state can be seen, the file name is first, and "Respond" shows the whole path.

## Decisions for the owner

1. **Should the state also be visible at 1024 px without scrolling?** Recommendation: leave it. It would need a column less, and the table scrolls.
2. **Should the audit tab of privileged access show the file name first too?** Recommendation: yes, in a later change.
3. **Should the API's own labels be corrected as well?** `actionLabels` still says "Script executed", "Script execution cancelled" and "Automation run cancelled". Recommendation: yes, with the lines below.

## Lines for files of others

### `apps/api/src/services/deviceEventFeed.ts` (needed)

Replace these seven lines in `shownNames`:

```ts
  'device.recovery_key.rotate': 'Requested a recovery key rotation',
  'device.wake_on_lan': 'Requested Wake-on-LAN',
  'script.execute': 'Requested a script run on device',
  'script.execution.cancel': 'Requested to stop a script run',
  'ai.script.executed': 'AI requested a script run',
  'ai.command.executed': 'AI queued a command',
  'automation.run.cancel': 'Requested to stop an automation run',
```

Add these 137 lines at the end of `shownNames`, before its closing `};`:

```ts
  // Named by the rule of the web page (auditActionRule.ts), or with a text there only.
  'agent.logs.submit': 'Agent › Logs: submitted',
  'agent.mtls.renew.confirm_denied': 'Agent › Certificate › Renewal › Confirm: denied',
  'agent.mtls.renew.confirmed': 'Agent › Certificate › Renewal: confirmed',
  'agent.mtls.renew.denied': 'Agent › Certificate › Renewal: denied',
  'agent.patches.installed.submit': 'Agent › Patch › Installed: submitted',
  'agent.patches.pending.submit': 'Agent › Patch › Pending: submitted',
  'agent.peripheral_events.submit': 'Agent › Peripheral events: submitted',
  'agent.source.ip.change_limit_reached': 'Agent › Source › IP › Change limit reached',
  'agent.source.ip.changed': 'Agent › Source › IP: updated',
  'agent.token.rotate.confirmed': 'Agent › Token › Rotate: confirmed',
  'agent.token.suspended': 'Agent › Token: suspended',
  'ai.script.unattended_run': 'Approved an unattended AI script run',
  'asset.placement.delete': 'Asset › Placement: deleted',
  'asset.placement.device_wins': 'Asset › Placement › Device wins',
  'asset.placement.update': 'Asset › Placement: updated',
  'assist_request.start': 'Assist request: started',
  'backup.dispatch.denied': 'Backup › Dispatch: denied',
  'backup.seed.pause': 'Backup › Seed: paused',
  'backup.seed.resume': 'Backup › Seed: resumed',
  'backup.vault.create': 'Backup › Vault: created',
  'backup.vault.sync': 'Queued a vault sync',
  'backup.verification.run': 'Started a backup verification',
  'backup.verification_failed': 'Backup verification: failed',
  'backup_provider.device.link': 'Backup provider device: linked',
  'backup_provider.device.unlink': 'Backup provider device: unlinked',
  'bmr.instant_boot.create': 'Started an instant boot',
  'bmr.recovery.checked_in': 'Bare-metal recovery › Recovery › Checked in',
  'bmr.recovery.create': 'Bare-metal recovery › Recovery: created',
  'bmr.token.create': 'Bare-metal recovery › Token: created',
  'bmr.vm_restore.create': 'Started a VM restore',
  'cis.remediation.request': 'CIS › Remediation: requested',
  'create_registry_key': 'Create registry key',
  'delete_registry_key': 'Delete registry key',
  'delete_registry_value': 'Delete registry value',
  'device.auto_update.set': 'Device › Automatic update: set',
  'device.backup_capability.regressed': 'Device › Backup capability › Regressed',
  'device.custom_field.import': 'Device › Custom field: imported',
  'device.custom_field.update': 'Device › Custom field: updated',
  'device.elevation.actuate': 'Device › Elevation › Actuate',
  'device.elevation.actuate.rejected': 'Device › Elevation › Actuate: refused',
  'device.filesystem.system_cleanup.cancel': 'Device › File system › System cleanup: cancelled',
  'device.filesystem.system_cleanup.late_result': 'Device › File system › System cleanup › Late result',
  'device.filesystem.system_cleanup.list': 'Device › File system › System cleanup › List',
  'device.filesystem.system_cleanup.queue': 'Device › File system › System cleanup: queued',
  'device.filesystem.system_cleanup.run': 'System cleanup run',
  'device.function.set': 'Device › Function: set',
  'device.homebrew_bootstrap': 'Device › Homebrew bootstrap',
  'device.isolation.break_glass_code_view': 'Device › Isolation › Break glass code: viewed',
  'device.isolation.dead_man_not_enforced': 'Device › Isolation › Dead man not enforced',
  'device.isolation.extend': 'Device › Isolation: extended',
  'device.isolation.policy_group_refused': 'Device › Isolation › Policy group: refused',
  'device.isolation.refused': 'Device › Isolation: refused',
  'device.isolation.release': 'Requested the end of device isolation',
  'device.isolation.release_token_issued': 'Device › Isolation › Release token: issued',
  'device.isolation.release_token_requirement_not_enforced': 'Device › Isolation › Release token requirement not enforced',
  'device.isolation.request': 'Device › Isolation: requested',
  'device.oem_updates.observe': 'Device › Oem updates › Observe',
  'device.oem_updates.run': 'Requested an OEM update run',
  'device.pam_reconciliation_reset': 'Requested a PAM reconciliation reset',
  'device.parked.assigned': 'Device › Parked: assigned',
  'device.parked.expired': 'Device › Parked: expired',
  'device.patch.broken_install.dismiss': 'Device › Patch › Broken install: dismissed',
  'device.patch.install.held_override': 'Device › Patch › Install › Held override',
  'device.patch.recheck.queue': 'Device › Patch › Recheck: queued',
  'device.patch.repair.queue': 'Device › Patch › Repair: queued',
  'device.provision': 'Device › Provisioning',
  'device.provision.credentials_retired': 'Device › Provisioning › Credentials: retired',
  'device.provision.fetch': 'Device › Provisioning › Fetch',
  'device.recovery_key.collect': 'Device › Recovery key › Collect',
  'device.remote_access_launch_url.issued': 'Device › Remote access launch URL: issued',
  'device.remote_access_launch_url.scheme_rejected': 'Device › Remote access launch URL › Scheme: refused',
  'device.role.ai_correction': 'Device › Role › AI correction',
  'device.role.self_reported_privileged_flip_blocked': 'Device › Role › Self reported privileged flip blocked',
  'device.software.update.held_override': 'Device › Software › Update › Held override',
  'device.tpm_attestation.failed': 'Device › TPM attestation: failed',
  'device.tpm_baseline.mismatch': 'Device › TPM baseline › Mismatch',
  'device.tpm_baseline.recorded': 'Device › TPM baseline: recorded',
  'device.wake_on_lan.allow_again': 'Device › Wake on lan › Allow again',
  'device.warranty.refresh': 'Queued a warranty refresh',
  'device_command.not_received': 'Device command › Not received',
  'device_command.redelivered': 'Device command › Redelivered',
  'device_group.device.pin': 'Device group › Device › Pin',
  'device_group.device.remove': 'Device group › Device: removed',
  'device_group.device.unpin': 'Device group › Device › Unpin',
  'diagnostic_access.approved': 'Diagnostic access: approved',
  'diagnostic_access.denied': 'Diagnostic access: denied',
  'diagnostic_access.directory_list_authorized': 'Diagnostic access › Directory list: authorized',
  'diagnostic_access.directory_listed': 'Diagnostic access › Directory listed',
  'diagnostic_access.file_read': 'Diagnostic access › File read',
  'diagnostic_access.file_read_authorized': 'Diagnostic access › File read: authorized',
  'diagnostic_access.requested': 'Diagnostic access: requested',
  'diagnostic_access.revoked': 'Diagnostic access: revoked',
  'diagnostic_access.self_approval': 'Diagnostic access › Self approval',
  'disable_scheduled_task': 'Disable scheduled task',
  'discovery.asset.link': 'Discovery › Asset: linked',
  'dr.step.bare_metal_rebuild.dispatch': 'Dr step bare metal rebuild dispatch',
  'edr.endpoint.link': 'EDR endpoint: linked',
  'edr.endpoint.unlink': 'EDR endpoint: unlinked',
  'enable_scheduled_task': 'Enable scheduled task',
  'endpoint_chat.close': 'Device chat: closed',
  'endpoint_chat.open': 'Device chat: opened',
  'file.download': 'File: downloaded',
  'file_copy': 'File: copied',
  'file_delete': 'File: deleted',
  'file_mkdir': 'File mkdir',
  'file_move': 'File: moved',
  'file_restore': 'File: restored',
  'file_trash_purge': 'File trash: permanently deleted',
  'file_upload': 'File: uploaded',
  'hyperv.backup': 'Hyper-V › Backup',
  'hyperv.discover': 'Hyper-V › Discover',
  'hyperv.restore': 'Started a Hyper-V restore',
  'kill_process': 'Kill process',
  'ml.remediation_suggestion.execute': 'Requested a suggested remediation',
  'mobile.device.action': 'Mobile device › Action',
  'monitor.escalation.reset': 'Monitor › Escalation: reset',
  'monitor.test': 'Started a monitor test',
  'mssql.backup': 'SQL Server › Backup',
  'mssql.discover': 'SQL Server › Discover',
  'network.change.link_device': 'Network › Change › Device: linked',
  'patch.advisory.feed_sync': 'Queued a patch advisory sync',
  'patch.rollback': 'Queued a patch rollback',
  'patch.version.release': 'Lifted the hold on a patch version',
  'portal.asset.checkin': 'Portal › Asset › Checkin',
  'portal.asset.checkout': 'Portal › Asset checkout',
  'restart_service': 'Restart service',
  'run_scheduled_task': 'Run scheduled task',
  'script.proposal.verification_failed': 'Script proposal › Verification: failed',
  'script.proposal.verified': 'Script proposal: verified',
  'sensitive_data.scan.dispatch_denied': 'Sensitive data scan › Dispatch: denied',
  'set_registry_value': 'Set registry value',
  'software.deployment.retry': 'Queued a software deployment again',
  'start_service': 'Service: started',
  'stop_service': 'Service: stopped',
  'time_sync.enforced': 'Time sync enforced',
  'vulnerability.remediate': 'Vulnerability › Remediate',
  'vulnerability.reopen': 'Vulnerability: reopened',
```

### `apps/docs/src/content/docs/features/pam.mdx`, line 77

Replace "the target (the executable being elevated, or the AI tool being called), and the current status." with:

> the target (the file name of the program with its whole path below, or the AI tool being called), the current status, and the flow type.

## Release note

- The audit log no longer says that something was done when it was only queued, started or asked for.
- Recent activity on the dashboard and on an organization shows when an action failed, was denied or was only sent.
- The Activities of a device can be searched by every name that the list shows, in every language.
- Requests for privileged access show their state beside the buttons at 1280 px, and the file name of a program first.

## Pull request text

**fix(web): the words of the audit log say what happened**

Refs #14905

The audit log said that things were done when the API only knew that they were queued, started or asked for, and two cards drew a refused action like one that succeeded.

- Recent activity on the dashboard and on an organization shows the result when it is not a success.
- 41 actions have a text that says no more than is known when the row is written, in all 8 languages.
- A row named after its route no longer takes a thing for a deed ("Software policy: downloaded" for a changed download policy).
- The search in the Activities of a device sends the codes that the list names by the rule. This needs the matching names in `deviceEventFeed.ts`.
- The details of an audit entry name the kind of a thing without a name in words.
- The list of requests for privileged access has the order of the audit tab, so the state is not under the buttons at 1280 px. A program shows its file name first and its path below. The guard for narrow windows opens the page.

No setting, migration or permission changes.
