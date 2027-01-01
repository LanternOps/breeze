| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | device record, Activities | S6, "Policy" and "Monitoring" answer with an error | fixed | The route takes `config_policy` and `monitor` (`routes/devices/events.ts`, `services/deviceEventCategories.ts`). |
| 2 | device record, Activities | S6, "Patch", "Software" and "Maintenance" miss rows, and those rows are called "Device" | fixed | One table for filter and name. Activity of a maintenance window itself (`maintenance_window.*`) is stored on the window and not on a device, so it is in no device's feed; maintenance mode of the device is. |
| 3 | device record, Activities | S6, an error takes the place of the filters | left | `DeviceEventLogViewer.tsx` belongs to somebody else now. The change is below. |
| 4 | device record, IP history | S22, the filters search only the loaded 500 | fixed | Filters and "load more" on the server. |
| 5 | device record, IP history | S22, "Active only" without an active address reads as "no history" | fixed | It counts as a filter and has its own sentence. |

None of the five was fixed already in the base.

- Branch: `fix/device-history-answers`, tip `8c198c2bfd`, on `fix/shared-parts-joined-16`.
- Pull request: none opened, as asked. Title and text are below.

## What was asked for and where it stands

- S6, server part: done. Web part: described below, not done.
- S22: done, server and web.
- Integration tests with two organizations for both reads: done.
- One reviewer subagent: done, see "Review".

## Deviations

- The table is a new file, `services/deviceEventCategories.ts`, because `deviceEventFeed.ts` is already over 600 lines.
- "Its label" is the category word in the answer; the web translates it (`recordWords.category.*`). There is no second English label in the table, as nothing would read it.
- The table covers more than the three reported categories. The agent commands for patches, software, scripts and backup count as those categories and no longer as "Agent". `flow.*` counts as automation, `snmp.*` and `network_check.*` as monitoring.
- "System" used to look for codes that start with `system.`. It now finds what the page calls "System": everything no other category covers.
- Category matching is now case-sensitive, as the name of a row always was. All codes are written in lower case.
- The cursor reuses `encodeCleanupRunCursor`/`decodeCleanupRunCursor` of the neighbour (`services/filesystemCleanupRuns.ts`): it keeps microseconds and refuses a broken cursor. Its name speaks of cleanup runs; a neutral name would be a small later change.
- The tab asks through `useRecordFetch`, like the Change history tab.
- Filters are not kept in the address, as on the Change history tab.

## What the web file of Activities should change (`DeviceEventLogViewer.tsx`)

1. Remove the early `if (error) return <LoadErrorState … />` above the filters.
2. In the card "Activity list", wrap the content in `<StateRegion label={t("deviceEventLogViewer.activities")}>` and draw the error there, before the check for `loading`:
   `error ? <LoadErrorState error={error} onRetry={() => void fetchActivities()} title={t("deviceEventLogViewer.failedToFetchActivities")} testId="device-activities-error" /> : loading ? … `
3. Draw the total only when there is no error: `{!loading && !error && (…)}`.
4. `fetchActivities` has no guard against an older answer that arrives late; the move to `useRead` would bring one.
5. Optional: the options may send `policy` and `monitoring`. Both forms work.

## Index

`device_ip_history` has indexes on `device_id`, on `first_seen` and others, each alone. None carries (`device_id`, `first_seen`, `id`). The plan reads the device's rows through `device_ip_history_device_id_idx` and sorts them. No migration was added.

## Action codes that the code writes

Collected from literals given to `action:` under `apps/api/src`, and `agent.command.<type>` for every command type. `x` stands for a part filled in at run time. Codes passed in another way (a positional argument, a variable) are not in the list, and the test does not see them. For "system" only the first word is listed.

| category | starts in the table | codes found in the source |
|---|---|---|
| device (93) | `device.` `device_` `admin.device.` `mobile.device.action` | `admin.device.approve` `admin.device.deny` `device.agent_recovery.request` `device.agent_token.rotate` `device.anomaly_episode.x` `device.auto_update.set` `device.bulk_permanent_delete.enqueued` `device.command.cancel` `device.command.mark_failed` `device.command.queue` `device.custom_field.import` `device.custom_field.update` `device.decommission` `device.dev_push` `device.elevation.actuate` `device.elevation.actuate.rejected` `device.filesystem.cleanup.execute` `device.filesystem.cleanup.preview` `device.filesystem.scan` `device.filesystem.system_cleanup.cancel` `device.filesystem.system_cleanup.late_result` `device.filesystem.system_cleanup.list` `device.filesystem.system_cleanup.queue` `device.filesystem.system_cleanup.run` `device.function.set` `device.homebrew_bootstrap` `device.isolation.break_glass_code_view` `device.isolation.dead_man_not_enforced` `device.isolation.extend` `device.isolation.refused` `device.isolation.release` `device.isolation.release_token_issued` `device.isolation.release_token_requirement_not_enforced` `device.isolation.request` `device.move_org.failed` `device.move_org.source` `device.move_org.target` `device.oem_updates.observe` `device.oem_updates.run` `device.pam_reconciliation_reset` `device.parked.assigned` `device.parked.expired` `device.permanent_delete` `device.provision` `device.provision.credentials_retired` `device.provision.fetch` `device.recovery_key.collect` `device.recovery_key.reveal` `device.recovery_key.rotate` `device.reinstall.cancelled` `device.reinstall.expired` `device.reinstall.reattached` `device.reinstall.requested` `device.reinstall.staged` `device.reliability.baseline_cleared` `device.reliability.baseline_set` `device.remote_access_launch_url.issued` `device.remote_access_launch_url.scheme_rejected` `device.restore` `device.role.ai_correction` `device.role.self_reported_privileged_flip_blocked` `device.site_assignment_confirmed` `device.site_assignment_unconfirmed` `device.site_move` `device.tpm_attestation.failed` `device.tpm_baseline.mismatch` `device.tpm_baseline.recorded` `device.update` `device.wake_on_lan` `device.wake_on_lan.allow_again` `device.warranty.refresh` `device_command.not_received` `device_command.redelivered` `device_group.admission.cleared` `device_group.converted_from_saved_filter` `device_group.create` `device_group.delete` `device_group.device.add` `device_group.device.pin` `device_group.device.remove` `device_group.device.unpin` `device_group.members.add` `device_group.members.remove` `device_group.refresh` `device_group.review.entered` `device_group.review.left` `device_group.saved_filter_conversion_skipped` `device_group.update` `device_link_group.create` `device_link_group.delete` `device_link_group.dissolve` `device_link_group.update` `mobile.device.action` |
| agent (140) | `agent.` `agent_version.` | `agent.command.agent_rollback_v1` `agent.command.apply_audit_policy_baseline` `agent.command.apply_cis_remediation` `agent.command.caller_verify` `agent.command.cancel_reboot` `agent.command.capture_pprof` `agent.command.chat_close` `agent.command.chat_message` `agent.command.chat_open` `agent.command.cis_benchmark` `agent.command.collect_audit_policy` `agent.command.collect_boot_performance` `agent.command.collect_evidence` `agent.command.collect_reliability_metrics` `agent.command.computer_action` `agent.command.diag_file_list` `agent.command.diag_file_read` `agent.command.encrypt_file` `agent.command.encryption_collect_keys` `agent.command.encryption_rotate_key` `agent.command.event_log_get` `agent.command.event_logs_list` `agent.command.event_logs_query` `agent.command.execute_containment` `agent.command.file_copy` `agent.command.file_delete` `agent.command.file_list` `agent.command.file_list_drives` `agent.command.file_mkdir` `agent.command.file_read` `agent.command.file_rename` `agent.command.file_trash_list` `agent.command.file_trash_purge` `agent.command.file_trash_restore` `agent.command.file_write` `agent.command.filesystem_analysis` `agent.command.force_reboot` `agent.command.get_process` `agent.command.get_service` `agent.command.hardware_profile` `agent.command.homebrew_bootstrap` `agent.command.hyperv_checkpoint` `agent.command.hyperv_discover` `agent.command.hyperv_vm_state` `agent.command.kill_process` `agent.command.list_processes` `agent.command.list_services` `agent.command.manage_startup_item` `agent.command.mssql_discover` `agent.command.network_diagnostic` `agent.command.network_diagnostic_cancel` `agent.command.notify_user` `agent.command.oem_observe` `agent.command.oem_update_release` `agent.command.oem_update_run` `agent.command.pam_reconcile_v2` `agent.command.pam_request_notify` `agent.command.peripheral_policy_sync` `agent.command.peripheral_policy_sync_v2` `agent.command.quarantine_file` `agent.command.reboot_safe_mode` `agent.command.refresh_inventory` `agent.command.registry_delete` `agent.command.registry_get` `agent.command.registry_key_create` `agent.command.registry_key_delete` `agent.command.registry_keys` `agent.command.registry_set` `agent.command.registry_values` `agent.command.release_containment` `agent.command.restart_service` `agent.command.result.submit` `agent.command.retract_message` `agent.command.secure_delete_file` `agent.command.security_collect_status` `agent.command.security_scan` `agent.command.security_threat_quarantine` `agent.command.security_threat_remove` `agent.command.security_threat_restore` `agent.command.self_uninstall` `agent.command.sensitive_data_scan` `agent.command.set_log_level` `agent.command.start_service` `agent.command.stop_service` `agent.command.system_cleanup_list` `agent.command.system_cleanup_run` `agent.command.system_state_collect` `agent.command.take_screenshot` `agent.command.task_disable` `agent.command.task_enable` `agent.command.task_get` `agent.command.task_history` `agent.command.task_run` `agent.command.tasks_list` `agent.command.terminal_data` `agent.command.terminal_resize` `agent.command.terminal_start` `agent.command.terminal_stop` `agent.command.time_apply_policy` `agent.command.time_resync` `agent.command.time_set_timezone` `agent.command.topology_interface_poll` `agent.command.vss_status` `agent.command.vss_writer_list` `agent.command.wake_on_lan` `agent.command.x` `agent.cross_tenant_probe.stale_caller` `agent.elevation_request.device_unable` `agent.elevation_request.ignored` `agent.elevation_request.no_approver` `agent.elevation_request.submit` `agent.enroll` `agent.eventlogs.submit` `agent.filesystem.threshold_scan.queued` `agent.heartbeat.state_change` `agent.logs.submit` `agent.management_posture.submit` `agent.mtls.quarantined` `agent.mtls.renew.binding_observed` `agent.mtls.renew.confirm_binding_observed` `agent.mtls.renew.confirm_denied` `agent.mtls.renew.confirmed` `agent.mtls.renew.denied` `agent.mtls.renew.pending` `agent.mtls.renewed` `agent.patches.installed.submit` `agent.patches.pending.submit` `agent.patches.submit` `agent.peripheral_events.submit` `agent.recovery_keys.submit` `agent.reliability.submit` `agent.security_status.submit` `agent.source.ip.change_limit_reached` `agent.source.ip.changed` `agent.token.rotate.confirmed` `agent.token.rotate.staged` `agent.token.suspended` `agent_version.create` `agent_version.promote` `agent_version.sync_github` |
| script (29) | `script.` `script_` `agent.command.script` | `agent.command.script` `agent.command.script_cancel` `script.bundle.export` `script.bundle.import` `script.clone` `script.create` `script.delete` `script.execute` `script.execute_group_target` `script.execution.cancel` `script.import` `script.proposal.decided` `script.proposal.promoted` `script.proposal.review_failed` `script.proposal.review_override` `script.proposal.reviewed` `script.proposal.verification_failed` `script.proposal.verification_reenqueued` `script.proposal.verified` `script.security_acknowledgement` `script.update` `script_library.category.create` `script_library.category.delete` `script_library.category.update` `script_library.script.create_from_template` `script_library.tag.create` `script_library.tag.delete` `script_library.version.create` `script_library.version.rollback` |
| patch (31) | `patch.` `patch_` `update_ring.` `device.patch.` `agent.command.patch_` `agent.command.install_patches` `agent.command.rollback_patches` `agent.command.verify_packages` `agent.command.repair_package` | `agent.command.install_patches` `agent.command.patch_scan` `agent.command.repair_package` `agent.command.rollback_patches` `agent.command.verify_packages` `device.patch.broken_install.dismiss` `device.patch.install.held_override` `device.patch.install.queue` `device.patch.recheck.queue` `device.patch.repair.queue` `device.patch.rollback.queue` `patch.advisory.activate` `patch.advisory.feed_sync` `patch.advisory.publish_approve` `patch.advisory.publish_revoke` `patch.advisory.withdraw` `patch.approve` `patch.bulk_approve` `patch.compliance.report.queue` `patch.decline` `patch.defer` `patch.install.bulk.queue` `patch.rollback` `patch.scan.trigger` `patch.version.hold` `patch.version.release` `patch_schedule.execution_target_refused_agent_reported_fields` `update_ring.create` `update_ring.delete` `update_ring.execution_target_refused_agent_reported_fields` `update_ring.update` |
| alert (22) | `alert.` `alert_` `mobile.alert.` | `alert.acknowledge` `alert.bulk_x` `alert.dismiss` `alert.external_ticket.x` `alert.notification.throttled` `alert.resolve` `alert.severity_regraded` `alert.suppress` `alert.suppression_expired` `alert.unsuppress` `alert.x` `alert_correlation.acknowledge_group` `alert_correlation.acknowledge_related` `alert_correlation.analyze` `alert_correlation.explain_group` `alert_correlation.feedback` `alert_correlation.rca_feedback` `alert_correlation.resolve_group` `alert_rule.convert_to_monitor` `alert_rule.update` `mobile.alert.acknowledge` `mobile.alert.resolve` |
| policy (14) | `config_policy.` `policy.` `policy_` | `config_policy.assign` `config_policy.assignment_update` `config_policy.copy` `config_policy.create` `config_policy.delete` `config_policy.feature_link.add` `config_policy.feature_link.remove` `config_policy.feature_link.update` `config_policy.invalid_stored_settings` `config_policy.patch_job.create` `config_policy.unassign` `config_policy.update` `policy.deactivate` `policy_evaluation.execution_target_refused_agent_reported_fields` |
| deployment (9) | `deployment.` `deployment_` `software.deployment.` `software.deployment_` | `deployment.cancel` `deployment.create` `deployment.delete` `deployment.pause` `deployment.update` `software.deployment.cancel` `software.deployment.create` `software.deployment.retry` `software.deployment_request.org_failed` |
| backup (92) | `backup.` `backup_` `bmr.` `device.backup_` `hyperv.backup` `hyperv.restore` `mssql.backup` `mssql.restore` `agent.command.backup_` `agent.command.bmr_` `agent.command.bare_metal_rebuild` `agent.command.vault_` `agent.command.vm_restore_` `agent.command.vm_instant_boot` `agent.command.hyperv_backup` `agent.command.hyperv_restore` `agent.command.mssql_backup` `agent.command.mssql_restore` `agent.command.mssql_verify` | `agent.command.backup_cleanup` `agent.command.backup_restore` `agent.command.backup_run` `agent.command.backup_stop` `agent.command.backup_test_restore` `agent.command.backup_verify` `agent.command.bare_metal_rebuild` `agent.command.bmr_recover` `agent.command.hyperv_backup` `agent.command.hyperv_restore` `agent.command.mssql_backup` `agent.command.mssql_restore` `agent.command.mssql_verify` `agent.command.vault_configure` `agent.command.vault_status` `agent.command.vault_sync` `agent.command.vm_instant_boot` `agent.command.vm_restore_estimate` `agent.command.vm_restore_from_backup` `backup.config.create` `backup.config.delete` `backup.config.test` `backup.config.update` `backup.dispatch.denied` `backup.encryption_key.create` `backup.encryption_key.deactivate` `backup.encryption_key.rotate` `backup.job.cancel` `backup.job.run` `backup.job.run_all` `backup.profile.create` `backup.profile.delete` `backup.profile.update` `backup.reconcile.adopt` `backup.reconcile.preview` `backup.restore.cancel` `backup.restore.create` `backup.result.reservation_mismatch` `backup.seed.pause` `backup.seed.resume` `backup.sla_config.create` `backup.sla_config.delete` `backup.sla_config.update` `backup.snapshot.attestation_rejected` `backup.snapshot.file_index.rebuild` `backup.snapshot.immutability.apply.x` `backup.snapshot.immutability.release` `backup.snapshot.legal_hold.apply` `backup.snapshot.legal_hold.release` `backup.storage_credential.check` `backup.storage_credential.confirm_disabled` `backup.vault.create` `backup.vault.delete` `backup.vault.sync` `backup.vault.update` `backup.verification.run` `backup.verification_failed` `backup_provider.connection.create` `backup_provider.connection.delete` `backup_provider.connection.sync` `backup_provider.connection.test` `backup_provider.connection.test.rejected` `backup_provider.connection.update` `backup_provider.connection.update.rejected` `backup_provider.customer.map` `backup_provider.customer.unmap` `backup_provider.device.link` `backup_provider.device.unlink` `bmr.instant_boot.create` `bmr.media.create` `bmr.media.download` `bmr.media.signature.download` `bmr.rebuild.command` `bmr.recover.binarySignature` `bmr.recovery.authenticate` `bmr.recovery.authenticate.anomaly` `bmr.recovery.bootstrap_refused` `bmr.recovery.cancel` `bmr.recovery.checked_in` `bmr.recovery.complete` `bmr.recovery.create` `bmr.recovery.download` `bmr.recovery.exchange` `bmr.recovery.progress` `bmr.recovery.reissue_code` `bmr.token.create` `bmr.token.revoke` `bmr.vm_restore.create` `device.backup_capability.regressed` `hyperv.backup` `hyperv.restore` `mssql.backup` |
| discovery (15) | `discovery.` | `discovery.asset.delete` `discovery.asset.link` `discovery.asset.probe` `discovery.asset.unlink` `discovery.asset.update` `discovery.job.cancel` `discovery.profile.create` `discovery.profile.delete` `discovery.profile.update` `discovery.scan.queue` `discovery.topology.layout.upsert` `discovery.topology.manual_edge.create` `discovery.topology.manual_edge.delete` `discovery.topology.manual_node.create` `discovery.topology.manual_node.delete` |
| automation (18) | `automation.` `flow.` | `automation.create` `automation.delete` `automation.run.cancel` `automation.schedule_run_targets_dropped_outside_site_ceiling` `automation.trigger` `automation.trigger.webhook` `automation.update` `flow.conversion.created` `flow.conversion.reverted` `flow.conversion.switched` `flow.disable` `flow.draft.delete` `flow.draft.save` `flow.enable` `flow.pause` `flow.run.cancel` `flow.run.create` `flow.webhook_secret.rotate` |
| maintenance (10) | `maintenance_` `device.maintenance.` | `device.maintenance.disable` `device.maintenance.enable` `device.maintenance.extend` `maintenance_occurrence.end` `maintenance_occurrence.start` `maintenance_occurrence.update` `maintenance_window.cancel` `maintenance_window.create` `maintenance_window.delete` `maintenance_window.update` |
| monitoring (21) | `monitor.` `monitor_` `monitoring.` `network_check.` `snmp.` | `monitor.attach` `monitor.check.queue` `monitor.conversion.convert` `monitor.conversion.convert_all` `monitor.conversion.retire` `monitor.conversion.revert` `monitor.create` `monitor.delete` `monitor.detach` `monitor.escalation.reset` `monitor.test` `monitor.update` `monitor_conversion.admin_partner_convert` `monitoring.asset.disable` `monitoring.snmp.create` `monitoring.snmp.patch` `monitoring.snmp.update` `network_check.convert_to_monitor` `snmp.template.create` `snmp.template.delete` `snmp.template.update` |
| ai (72) | `ai.` `ai_` | `ai.agent.supervised_key.authorized` `ai.agent.supervised_key.revoked` `ai.agent.wisp_promotion.authorized` `ai.agent.x` `ai.budget.update` `ai.client_session.close` `ai.client_session.create` `ai.client_session.flag` `ai.client_session.message` `ai.client_session.tool_execute` `ai.client_session.tool_reject` `ai.command.executed` `ai.data_policy.updated` `ai.external_tool.call` `ai.message.interrupt` `ai.message.send` `ai.plan.abort` `ai.plan_approval.update` `ai.script.executed` `ai.script.unattended_failed` `ai.script.unattended_run` `ai.script.unattended_verified` `ai.script_builder.message.interrupt` `ai.script_builder.message.send` `ai.script_builder.session.close` `ai.script_builder.session.create` `ai.script_builder.tool_approval.update` `ai.script_lane.enabled` `ai.script_lane.opened` `ai.script_lane.reset` `ai.script_policy.mcp_proposal_ceiling_updated` `ai.script_policy.partner_updated` `ai.script_policy.updated` `ai.security.page_context_sanitization_failed` `ai.security.prompt_injection_detected` `ai.security.tool_authority_changed` `ai.session.close` `ai.session.continue` `ai.session.create` `ai.session.create_ticket` `ai.session.flag` `ai.session.pause` `ai.session.unflag` `ai.tool.x` `ai.tool_approval.stopped` `ai.tool_approval.update` `ai_agent.circuit_opened` `ai_agent.circuit_reset` `ai_agent.graduation.revoke` `ai_agent.run.manual_trigger` `ai_agent.schedule.created` `ai_agent.schedule.deleted` `ai_agent.schedule.updated` `ai_agent.verdict_feedback` `ai_agent.wisp_promotion.revoke` `ai_agent_impact.rebuild_requested` `ai_agent_impact_weights.updated` `ai_billing.credit_debit_redriven` `ai_billing.credit_debits_requeued` `ai_billing.dead_settlement_replayed` `ai_fleet_design.designer.enable` `ai_fleet_design.run.manual_trigger` `ai_kill_state.updated` `ai_models.assignments.updated` `ai_models.connection.x` `ai_models.offering.added` `ai_models.offering.x` `ai_models.org_assignments.updated` `ai_models.residency.updated` `ai_operator.account_reservations.release` `ai_operator.task.create` `ai_patch_plan.run.manual_trigger` |
| software (34) | `software.` `software_` `device.software.` `agent.command.software_` | `agent.command.software_install` `agent.command.software_uninstall` `agent.command.software_update` `device.software.uninstall.queue` `device.software.update.held_override` `device.software.update.queue` `device.software.x.queue` `software.builtin_package.provision` `software.catalog.create` `software.catalog.delete` `software.catalog.import` `software.catalog.update` `software.catalog.version.create` `software.catalog.version.delete` `software.catalog.version.promote` `software.catalog.version.update` `software.catalog.version.upload` `software.downloadPolicy.site.update` `software.downloadPolicy.update` `software.install_method.create` `software.install_method.delete` `software.install_method.update` `software_inventory.keep_removing.off` `software_inventory.keep_removing.on` `software_inventory.remove` `software_inventory.remove.stop` `software_policy.check` `software_policy.create` `software_policy.delete` `software_policy.inventory_uninstalls_cancelled` `software_policy.inventory_x` `software_policy.remediate` `software_policy.update` `software_policy.x` |
| system (782) | (everything else) | `abuse_signal.*` `access_review.*` `accounting.*` `action_intent.*` `admin.*` `analytics.*` `api_key.*` `asset.*` `assist_request.*` `audit.*` `audit_logs.*` `auth.*` `billing.*` `billing_profile.*` `bootstrap.*` `business_calendar.*` `c2c.*` `caller_verification.*` `catalog.*` `circuit.*` `cis.*` `client_ai.*` `contact.*` `contract.*` `custom_field.*` `desktop.*` `diagnostic_access.*` `dns.*` `dr.*` `e2e.*` `edr.*` `endpoint_chat.*` `endpoint_message.*` `enrollment_key.*` `escalation_policy.*` `file.*` `filter.*` `fix_memory.*` `fleet_design.*` `fleet_finding.*` `google.*` `huntress.*` `hyperv.*` `incident.*` `installer.*` `integration.*` `invite.*` `invoice.*` `ip_allowlist.*` `m365.*` `manual_asset.*` `mcp.*` `migration_window.*` `ml.*` `mobile.*` `mssql.*` `network.*` `notification.*` `notification_channel.*` `notification_routing_rule.*` `oauth.*` `office_addin.*` `org.*` `organization.*` `pam.*` `partner.*` `partner_api.*` `partner_sender_identity.*` `partner_sending_domain.*` `partner_service_principal.*` `partner_service_principal_key.*` `pax8.*` `peripheral.*` `platform_admin.*` `plugin.*` `portal.*` `psa.*` `quote.*` `report.*` `report_run.*` `report_series.*` `role.*` `s1.*` `security.*` `sensitive_data.*` `sensitive_data_policy.*` `service_catalog.*` `service_catalog_item.*` `service_principal.*` `site.*` `sso.*` `stripe_connect.*` `support.*` `tenant.*` `tenant_variable.*` `test.*` `ticket.*` `ticket_category.*` `ticket_customer_email_domain.*` `ticket_email_inbound.*` `ticket_form.*` `ticket_import.*` `ticket_mailbox.*` `ticket_priority_settings.*` `ticket_response_template.*` `ticket_routing_rule.*` `ticket_status.*` `time_entry.*` `time_suggestion.*` `time_sync.*` `tool_source.*` `tool_source_tool.*` `topology.*` `trust_page.*` `trust_page_template.*` `unifi.*` `user.*` `user_risk.*` `vulnerability.*` `webhook.*` `wisp.*` `work_type.*` `ws.*` |

## Review

Review run: in-session reviewer subagent. Three findings, all fixed:

1. Two existing API test files failed at import, because `hardware.ts` read an enum of the schema when it loaded. Reproduced, fixed, both files pass.
2. The commands `patch_scan`, `verify_packages` and `repair_package` were still called "Agent". Fixed, and the test now reads every command type; that also showed backup commands.
3. The search no longer matched the type and the assignment of an address. Fixed.

## Checks

| Check | Result |
|---|---|
| Web: `components/devices`, `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, and every test that reads the source from disk | 790 of 790 files, 14104 tests passed, 1 todo |
| API: `routes/devices/`, `devices.test.ts`, `devices.endpoints.test.ts`, the feed, its categories, the device AI tools | 138 of 138 files, 2761 passed, 4 skipped |
| API contract tests (`npx vitest run contract`) | 296 of 296 files, 9716 passed, 3 skipped |
| New integration suite `deviceHistoryReads` (two organizations, real Postgres) | 7 passed |
| Existing integration suites of the same routes (`deviceEventsFeedIndexes`, `eventsAutomatedDedup`, `auditCorrectionReadersWave2`, `scriptDispatchAiAuditFeed`, `dbAutoPrepare`), run with the new suite before the review fixes | 6 files, 29 passed |
| Site scope coverage contract | 15 passed |
| API typecheck, `tsconfig.src.json`, then `tsconfig.tests.json` | both passed |
| `astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr`, after the last code change | 68 passed, 0 failed, 0 skipped |

Seen red first: the categories and the aliases, the IP history parameters, 8 of the 9 tests of the tab, and 5 of the 7 integration tests against the old server code (the other 2 check that another organization gets nothing, which already held).

Refused calls: none. The first API typecheck stopped at Node's default heap limit; it was repeated with the heap size that CI uses.

## Not verified

- No browser run, so the layout at 390, 1024 and 1280 px was not seen. Playwright was not run; no spec uses these controls.
- No measurement with a large IP history.
- The complete API and web unit suites and the other integration suites are left to CI.
- `apps/api/src/data/docsIndex.json` is generated and was not rebuilt after the change of the docs page.

## What to look at in a browser

1. A device with more than 50 stored addresses, IP history: 50 rows, the number reads "50+", **Load more** adds the next ones.
2. The same device, **Until** set to a date older than the rows shown: the older addresses appear.
3. The same device, **Interface**: the list also offers an interface that none of the first 50 rows has.
4. A device whose addresses are all inactive, **Active only**: "No active IP address. Turn off "Active only" to see earlier ones.", and **Clear filters** brings the rows back.
5. A device without any IP history: "No IP history reported yet."
6. With the API stopped, press **Refresh** and then change a filter: after Refresh the rows stay with a notice; after the filter an error with Retry stands below the filters.
7. IP history at 390, 1024 and 1280 px: nothing moves the page sideways.
8. A device on which a patch install, a software uninstall and maintenance mode were started, Activities: each stands under Patch, Software and Maintenance with that name, and not under Device.
9. Activities, **Policy** and **Monitoring**: a list or the empty text, no error.

## What the next waves must know

- A new action code whose first word is known needs no work when its start is in `DEVICE_EVENT_CATEGORY_TABLE`; otherwise `deviceEventCategories.test.ts` names it.
- `DEVICE_EVENT_CATEGORIES` in `aiToolSchemasDeviceOps.ts` must list the same categories; a test compares them.

## Decisions for the owner

1. An index on (`device_id`, `first_seen`, `id`) for the IP history? Recommendation: not now. Add it if the read shows up as slow.
2. Filters of IP history and Change history in the address (rule 12)? Recommendation: yes, for both tabs together in a later package.
3. Agent commands for patches, software, scripts and backup under those categories and not under "Agent"? Recommendation: keep it; a person who looks for patches expects the automatic installs there.

## Release note

On a device, the IP history filters now search the whole history, **Load more** shows older addresses, and "Active only" says when no address is active. In Activities, the Policy and Monitoring filters work, and Patch, Software and Maintenance also show what was started on the device itself.

## Pull request text

fix(devices): IP history and Activities answer the question that was asked

```markdown
## Summary

- **Device record, IP history:** the filters (search, interface, assignment, type, active only, since, until) are part of the request, so they also find addresses that are not on the screen yet. The list shows the 50 addresses first seen most recently; **Load more** adds the next ones. The note "most recent 500 … Narrow filters" is gone. "Active only" counts as a filter: with no active address the list says so and **Clear filters** is offered. An error stands below the filters.
- **Device record, Activities (server only):** one table, `services/deviceEventCategories.ts`, holds each category and the starts of its action codes. The filter and the name of a row both read it, so a row that a filter finds also carries its name. Patch, Software and Maintenance include the entries written on the device (`device.patch.*`, `device.software.*`, `device.maintenance.*`); Patch, Software, Script and Backup also include the matching agent commands. The route takes `policy` and `config_policy`, `monitoring` and `monitor`; an unknown category answers 400.
- **API, `GET /devices/:id/ip-history`:** new parameters `interface`, `search`, `assignment`, `ip_type`, `from`, `to` and `cursor`; the answer also has `nextCursor`, and on the first page `interfaces`. `limit`, `offset` and `active_only` work as before. An invalid value of a new parameter answers 400. The docs page is updated.

## Linked Issues

Refs #14905

Shipped: both points on the server, and the IP history tab. Not shipped: on the Activities tab an error still takes the place of the filters (`DeviceEventLogViewer.tsx`).

## Merge Danger

**Door:** two-way

**Blast radius:** two tabs of the device record, and the categories in the `get_device_events` AI tool

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests

| Check | Result |
|---|---|
| Web: `components/devices`, `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, and every test that reads the source from disk | 790 of 790 files, 14104 tests passed, 1 todo |
| API: `routes/devices/`, `devices.test.ts`, `devices.endpoints.test.ts`, the feed, its categories, the device AI tools | 138 of 138 files, 2761 passed, 4 skipped |
| API contract tests (`npx vitest run contract`) | 296 of 296 files, 9716 passed, 3 skipped |
| New integration suite `deviceHistoryReads` (two organizations, real Postgres) | 7 passed |
| Existing integration suites of the same routes (`deviceEventsFeedIndexes`, `eventsAutomatedDedup`, `auditCorrectionReadersWave2`, `scriptDispatchAiAuditFeed`, `dbAutoPrepare`), run with the new suite before the review fixes | 6 files, 29 passed |
| Site scope coverage contract | 15 passed |
| API typecheck, `tsconfig.src.json`, then `tsconfig.tests.json` | both passed |
| `astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr`, after the last code change | 68 passed, 0 failed, 0 skipped |

**Not verified**

- No browser run, and no Playwright run. No spec uses these controls.
- No index carries the new order of the IP history: the read uses the index on the device and sorts that device's rows. Not measured with a large history.
- Left to CI: the complete API and web unit suites and the other integration suites.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Page type: a tab of a record. Shared parts: `ReadRegion`/`useRead`, `HistoryTable`, `FilterSelect`, `MissingValue`. Hand-written tables, overlays, tab strips and formatters added: 0. The search box was there before.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXFvyQPy5Zip4sepNwy
```

## Points

- S6: open. An error on the Activities tab still takes the place of the filters, in `DeviceEventLogViewer.tsx`.
- S22: closed.

## Round 2

Work branch `fix/device-history-answers`, new tip `f14a1f1a1f`. All seven points were true in the code.

| Point | What changed | Seen red before the fix |
|---|---|---|
| 1. Words of another search | `DeviceIpHistoryTab.tsx`: the sentence of an empty list goes by the search that the rows were asked with. From the first letter until the request the old rows are marked as being read (`aria-busy`, dimmed), then the loading state stands there until the new rows come. "Load more" is off meanwhile. Refresh marks the rows in the same way. | yes |
| 2. Two words in one search | `hardware.ts`: each word must be found in one of the fields, in any order; `%` and `_` stay literal. | yes, unit and integration |
| 3. "Active only" without any history | The first page already names the interfaces of the whole unfiltered history; none means no history, so no new field was needed. Then the tab says "No IP history reported yet.", with any filter. | yes |
| 4. More than 200 interfaces | The answer has `interfacesTruncated`. The filter also offers the interfaces of the rows on screen, and a line below the filters says that the list is cut and points to the search (new key `interfaceListIsCut`, 8 locales). | yes, web and API |
| 5. Correction without its original | `deviceEventFeed.ts`: one SQL condition, the same as `asCorrection` in `auditCorrections.ts` (both values are text). It is used for the category, the action filter and the search. Without both values the entry stands for itself and is called `system`. TypeScript already used `correctsOf`. | yes, two of five cases (no id, an id that is no text); the other three guard |
| 6. "Load more" refused | 403 and 404 show the state of a refused first read, without the old rows, the count or a retry. **Refresh** reads from the start. Other failures keep the rows and the retry, as before. | yes, both |
| 7. Missing tests | Integration tests: a category paged over both parts of the feed with three entries at each time, one of which names the device twice (each once, total right); codes with upper case letters. | no: the behaviour was right already |

`services/deviceEventFeed.corrections.test.ts` expected the old form of the SQL condition; it now expects the new one. The docs page of the IP history is updated (words of a search, `interfacesTruncated`).

Not changed: paging by offset, and `DeviceEventLogViewer.tsx`. Besides the lines above, that file needs: drop the answer of a request that is not the newest one (an `AbortController` or a request number per read, also for the change of category on a later page). `useRead` does this by itself.

**Checks**

| Check | Result |
|---|---|
| Web: `components/devices`, `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, every test that reads the source from disk | 790 of 790 files, 14110 passed, 1 todo |
| API: `routes/devices`, the feed, its categories, corrections, every unit test that names these routes | 126 of 127 files, 4358 passed, 1 failed (below) |
| API: `devices.test.ts`, `devices.endpoints.test.ts`, device AI tools, audit read scope, run with `index.test.ts` again | 30 of 31 files, 384 passed, the same 1 failed |
| API contract tests (`npx vitest run contract`) | 296 of 296 files, 9716 passed, 3 skipped |
| Integration: `deviceHistoryReads` (15 tests) and 11 existing suites of the feed, the corrections, the device routes and device groups | 12 of 12 files, 108 passed |
| API typecheck, `tsconfig.src.json`, then `tsconfig.tests.json` | both passed |
| `astro check` | 0 errors, 0 warnings (the first run ended for lack of Node heap; repeated with a larger one) |
| `pnpm pre-pr`, after the last code change | 68 passed, 0 failed, 0 skipped |

The one failure: `routes/devices/index.test.ts`, "does not answer an unmatched /devices/:id/* path with the PAM 403", reaches the 5 second limit of a test here while it loads its modules. It does the same on the commit before round 2, and passes on both commits with a longer limit (`--testTimeout=30000`). It loads none of the files changed in round 2. Not changed; CI has to show it green.

Not verified: no browser and no Playwright run; no second independent review of round 2; the complete unit suites and the other integration suites are left to CI.

**To look at in a browser, in addition**

1. IP history of a device with some addresses: type a word without a match, wait for "No IP assignments match your filters.", clear the box. "No IP history reported yet." must not appear in between.
2. Search for `ipv4 dhcp`: only addresses that are both.
3. A device that never reported an address, "Active only" on: "No IP history reported yet."
4. A device with more than 200 interface names (seeded): the line about the cut list, and the interfaces of the rows in the filter.

**Pull request text, corrected sentences**

Replace the first point of the Summary with:

> - **Device record, IP history:** the filters (search, interface, assignment, type, active only, since, until) are part of the request, so they also find addresses that are not on the screen yet. Each word of a search must occur in one of the fields, so `ipv4 dhcp` finds the addresses that are both. The list shows the 50 addresses first seen most recently; **Load more** adds the next ones. The note "most recent 500 … Narrow filters" is gone. "Active only" counts as a filter: when a device has earlier addresses but no active one, the list says so. While a search is being typed, the rows are marked as being read. A device with more than 200 interfaces says that the interface list is cut. An error stands below the filters, and a refused "Load more" shows the refusal.

In the second point, after "so a row that a filter finds also carries its name.", add:

> A correcting entry counts under the entry it corrects when it names that entry, else under its own code, in the filter and in the name.

In the third point, replace "and on the first page `interfaces`" with:

> and on the first page `interfaces` (up to 200) and `interfacesTruncated`

Replace the rows of the Testing table with the table under "Checks" above, and add under "Not verified":

> - `routes/devices/index.test.ts` has one test that reached its time limit locally while loading modules, also without the last commit; it passes with a longer limit.

**Release note, corrected**

On a device, the IP history filters now search the whole history, also for several words at once, **Load more** shows older addresses, and "Active only" says when no address is active at the moment. In Activities, the Policy and Monitoring filters work, and Patch, Software and Maintenance also show what was started on the device itself.

**Points after round 2:** S6 open (the error still takes the place of the filters in `DeviceEventLogViewer.tsx`), S22 closed.
