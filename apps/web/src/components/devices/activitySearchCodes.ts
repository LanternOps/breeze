import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useAuditActionFormatter } from "@/lib/auditFormat";

/** The most codes the server takes with a search. */
const MAX_CODES = 250;
/** Stands for every `agent.command.<type>` without an entry of its own. */
const QUEUED_COMMANDS = "agent.command.*";
const ONE_QUEUED_COMMAND = /^agent\.command\.[a-z0-9_]+$/;

/**
 * The other fixed codes that the API writes about a device. They have no text
 * of their own, so the list names them by the rule of `auditActionRule.ts`. A
 * code that is missing here is found by the words of the code alone. Leave out
 * the rarest when the test of the limits fails.
 */
const NAMED_BY_RULE: readonly string[] = `
  agent.logs.submit agent.mtls.renew.confirm_denied agent.mtls.renew.confirmed agent.mtls.renew.denied
  agent.patches.installed.submit agent.patches.pending.submit agent.peripheral_events.submit
  agent.source.ip.change_limit_reached agent.source.ip.changed agent.token.rotate.confirmed agent.token.suspended
  asset.placement.delete asset.placement.device_wins asset.placement.update assist_request.start
  backup.dispatch.denied backup.seed.pause backup.seed.resume backup.vault.create backup.verification_failed
  backup_provider.device.link backup_provider.device.unlink bmr.recovery.checked_in bmr.recovery.create
  bmr.token.create cis.remediation.request create_registry_key delete_registry_key delete_registry_value
  device.auto_update.set device.backup_capability.regressed device.custom_field.import device.custom_field.update
  device.elevation.actuate device.elevation.actuate.rejected device.filesystem.system_cleanup.cancel
  device.filesystem.system_cleanup.late_result device.filesystem.system_cleanup.list
  device.filesystem.system_cleanup.queue device.function.set device.homebrew_bootstrap
  device.isolation.break_glass_code_view device.isolation.dead_man_not_enforced device.isolation.extend
  device.isolation.policy_group_refused device.isolation.refused device.isolation.release_token_issued
  device.isolation.release_token_requirement_not_enforced device.isolation.request device.oem_updates.observe
  device.parked.assigned device.parked.expired device.patch.broken_install.dismiss
  device.patch.install.held_override device.patch.recheck.queue device.patch.repair.queue device.provision
  device.provision.credentials_retired device.provision.fetch device.recovery_key.collect
  device.remote_access_launch_url.issued device.remote_access_launch_url.scheme_rejected device.role.ai_correction
  device.role.self_reported_privileged_flip_blocked device.software.update.held_override
  device.tpm_attestation.failed device.tpm_baseline.mismatch device.tpm_baseline.recorded
  device.wake_on_lan.allow_again device_command.not_received device_command.redelivered device_group.device.pin
  device_group.device.remove device_group.device.unpin diagnostic_access.approved diagnostic_access.denied
  diagnostic_access.directory_list_authorized diagnostic_access.directory_listed diagnostic_access.file_read
  diagnostic_access.file_read_authorized diagnostic_access.requested diagnostic_access.revoked
  diagnostic_access.self_approval disable_scheduled_task discovery.asset.link dr.step.bare_metal_rebuild.dispatch
  edr.endpoint.link edr.endpoint.unlink enable_scheduled_task endpoint_chat.close endpoint_chat.open file.download
  file_copy file_delete file_mkdir file_move file_restore file_trash_purge file_upload hyperv.backup hyperv.discover
  kill_process mobile.device.action monitor.escalation.reset mssql.backup mssql.discover network.change.link_device
  portal.asset.checkin portal.asset.checkout restart_service run_scheduled_task script.proposal.verification_failed
  script.proposal.verified sensitive_data.scan.dispatch_denied set_registry_value start_service stop_service
  time_sync.enforced vulnerability.remediate vulnerability.reopen
`.trim().split(/\s+/);

/** Codes with a text that never stand in the record of a device. They would take the room of those that do. */
const NEVER_OF_A_DEVICE = /^(?:(?:ai\.(?:budget|plan_approval|tool_approval)|api_key|audit_logs|backup\.storage_credential|backup_provider\.connection|contact|edr\.connection|enrollment_key|huntress|mcp|oauth|organization|partner|partner_api|partner_sending_domain|patch\.advisory|pax8|report|site|unifi|user|webhook)\.|vulnerability\.manual_sync$|(?:un)?install_plugin$)/;

/** The words of a text without accents and capitals, as somebody may type them. */
const wordsOf = (text: string): string[] =>
  text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/ı/g, "i").split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/**
 * The action codes whose shown name has every word of `search`, by the rule the
 * server has for the English names (`actionsNamed`): in any order, each word
 * from its start. Of the names that are made of a template only the queued
 * commands are found: all of them by the words before the name of the command,
 * one by its name.
 */
export function activityCodesNamed(search: string, names: Record<string, unknown>): string[] {
  const asked = wordsOf(search);
  if (asked.length === 0) return [];
  const codes = Object.entries(names)
    .filter(([code, name]) => {
      if (typeof name !== "string" || code.startsWith("api.fallback.") || (code.includes("*") && code !== QUEUED_COMMANDS)) return false;
      const words = wordsOf(name.replace("{command}", ""));
      return asked.every((part) => words.some((word) => word.startsWith(part)));
    })
    .map(([code]) => code);
  // All queued commands hold each of them.
  return (codes.includes(QUEUED_COMMANDS) ? codes.filter((code) => !ONE_QUEUED_COMMAND.test(code)) : codes).slice(0, MAX_CODES);
}

/** `activityCodesNamed` for the names that the list shows in the person's language. */
export function useActivitySearchCodes(search: string): string[] {
  const { t } = useTranslation("admin");
  const nameOf = useAuditActionFormatter();
  return useMemo(() => {
    const textsOf = (key: string): Record<string, unknown> => {
      const texts: unknown = t(/* i18n-dynamic */ key, { returnObjects: true });
      return texts !== null && typeof texts === "object" ? (texts as Record<string, unknown>) : {};
    };
    const actions = Object.fromEntries(Object.entries(textsOf("audit.actions")).filter(([code]) => !NEVER_OF_A_DEVICE.test(code)));
    const queued = String(actions[QUEUED_COMMANDS] ?? "{command}");
    const commands = Object.entries(textsOf("audit.commands"))
      .map(([type, name]) => [`agent.command.${type}`, queued.replace("{command}", String(name))]);
    const byRule = NAMED_BY_RULE.map((code) => [code, nameOf(code)]);
    // The ones with a text come first: a search that names too many loses the others.
    return activityCodesNamed(search, { ...actions, ...Object.fromEntries(commands), ...Object.fromEntries(byRule) });
  }, [search, t, nameOf]);
}
