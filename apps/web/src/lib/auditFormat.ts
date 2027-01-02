import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import '@/lib/i18n';
import enAdmin from '@/locales/en/admin.json';
import { ENGLISH_ACTION_WORDS, auditActionByRule, auditSubject, type AuditActionWords } from './auditActionRule';

// Routine agent telemetry + MCP plumbing actions that saturate the
// dashboard Recent Activity widget. Passed as a CSV `excludeActions=` query
// param to GET /audit-logs/logs so the API filters them server-side. The
// full Audit Log viewer does NOT use this list — it shows everything.
export const DEFAULT_DASHBOARD_EXCLUDE_ACTIONS: readonly string[] = [
  'agent.sessions.submit',
  'agent.security_status.submit',
  'agent.management_posture.submit',
  'agent.patches.submit',
  'agent.eventlogs.submit',
  'agent.reliability.submit',
  'agent.filesystem.threshold_scan.queued',
  'mcp.tools.list',
  'mcp.resources.list',
  'mcp.notifications.initialized',
  'mcp.initialize',
  'api.post.events.ws-ticket',
  'api.get.events.ws-ticket',
  // Written on every device-filter chip edit; reads ids, changes nothing (#9856).
  'filter.preview',
  // The device list and its counts: every load reads them, nothing changes (#15634).
  'api.post.devices.query',
  'api.post.devices.query.counts',
];

// Map raw audit action codes (dotted, machine-shaped) to human-readable
// phrases. Falls back to a generic prettifier for unknown codes.
//
// The catalog itself lives in the locale files under `admin:audit.actions`, so
// the Audit Trail reads in the operator's language rather than always English
// (issue #3432). This English copy is the LAST-RESORT fallback for callers that
// have no `t` available (and for the eager-loaded first render before a
// non-English bundle has landed); `useAuditActionFormatter` is what components
// should use.
//
// The locale nodes are read whole via `returnObjects` rather than looked up key
// by key: action codes contain dots, which i18next would otherwise treat as key
// separators, and a code that is both a leaf and a prefix of another code
// (`agent.command` vs `agent.command.result.submit`) cannot be expressed as a
// nested tree at all.
const ACTION_DISPLAY: Record<string, string> = {
  // Written by the API when a request did not save its changes
  'audit.entry.corrected': 'Correction of an earlier entry',
  'monitor_conversion.admin_partner_convert': 'Converted the monitors of a partner as administrator',
  'partner_sending_domain.admin_unsuspend': 'Lifted the suspension of a sending domain as administrator',

  // Agent telemetry submissions (high volume)
  'agent.sessions.submit': 'Reported sessions',
  'agent.security_status.submit': 'Reported security status',
  'agent.management_posture.submit': 'Reported management posture',
  'agent.patches.submit': 'Reported patches',
  'agent.eventlogs.submit': 'Reported event logs',
  'agent.reliability.submit': 'Reported reliability',
  'agent.command.result.submit': 'Submitted command result',
  // Template for `agent.command.<type>` (one code per audited command type);
  // `{command}` is the friendly command name - see `formatAgentCommandAction`.
  'agent.command.*': 'Queued command: {command}',
  'agent.filesystem.threshold_scan.queued': 'Filesystem scan queued',
  'agent.enroll': 'Agent enrolled',

  // User/auth
  'user.login': 'Signed in',
  'user.logout': 'Signed out',
  'session_initiated': 'Session initiated',
  'session_offer_submitted': 'Session offer submitted',
  'session_consent_granted': 'Remote session consent granted',
  'session_consent_denied': 'Remote session declined by user',
  'remote.session.ended_by_user': 'Remote session ended by the user',
  'session_consent_blocked_unanswered': 'Remote session blocked: consent prompt not answered',
  'session_consent_blocked_unavailable': 'Remote session blocked: consent prompt unavailable',
  'session_consent_bypassed': 'Remote session started without an answer to the consent prompt',
  'screen_access_consent_blocked': 'Screen access blocked: device requires user consent',

  // Devices
  'device.wake_on_lan': 'Requested Wake-on-LAN',
  'device.create': 'Added device',
  'device.update': 'Updated device',
  'device.delete': 'Removed device',
  'device.archive': 'Archived device',

  // What the device record's Activities show (deviceEventFeed.ts), under one name with the audit trail
  'script.execute_group_target': 'Requested a script run on device groups',
  'automation.run.cancel': 'Requested to stop an automation run',
  'flow.run.cancel': 'Requested to stop a flow run',
  'endpoint_message.send': 'Requested a message to devices',
  'device.dev_push': 'Requested a development build push',
  'alert.suppress': 'Suppressed an alert',
  'deployment.create': 'Created a deployment',
  'deployment.start': 'Started a deployment',
  'deployment.cancel': 'Cancelled a deployment',
  'software.deployment.create': 'Created a software deployment',
  'software.deployment.cancel': 'Cancelled a software deployment',
  'software.uninstall.queue': 'Queued a software uninstall',
  'patch.approve': 'Approved a patch',
  'patch.decline': 'Declined a patch',
  'patch.defer': 'Deferred a patch',
  'patch.bulk_approve': 'Approved several patches',
  'discovery.scan.queue': 'Queued a discovery scan',
  'admin.device.approve': 'Approved a device',
  'admin.device.deny': 'Denied a device',
  'monitor.check.queue': 'Queued a monitor check',
  'agent.heartbeat.state_change': 'Device state changed',
  'agent.mtls.renewed': 'Agent certificate renewed',
  'agent.mtls.quarantined': 'Quarantined device: certificate',
  'agent.recovery_keys.submit': 'Escrowed recovery keys',
  'device.command.queue': 'Queued a command',
  'device.command.cancel': 'Cancelled a command',
  'device.agent_recovery.request': 'Requested an agent restart through the watchdog',
  'device.agent_token.rotate': 'Rotated the agent token',
  'device.move_org.source': 'Moved device to another organization',
  'device.move_org.target': 'Received device from another organization',
  'device.move_org.failed': 'Move to another organization failed',
  'device.site_move': 'Moved device to another site',
  'device.site_assignment_confirmed': 'Confirmed the site assignment',
  'device.site_assignment_unconfirmed': 'Cleared the site assignment confirmation',
  'device.decommission': 'Removed device',
  'device.permanent_delete': 'Permanently deleted device',
  'device.restore': 'Restored device',
  'device.reinstall_suspected': 'Possible reinstall detected',
  'device.reinstall.requested': 'Requested reattaching a reinstalled machine',
  'device.reinstall.staged': 'Reattach staged by the new install',
  'device.reinstall.cancelled': 'Reattach cancelled',
  'device.reinstall.expired': 'Reattach request expired',
  'device.reinstall.reattached': 'Reattached a reinstalled machine',
  'device.tpm_baseline.mismatch_accepted': 'Accepted a new TPM key as the baseline',
  'device.tpm_baseline.mismatch_dismissed': 'Dismissed a held TPM key change',
  'device.patch.install.queue': 'Queued a patch installation',
  'device.patch.rollback.queue': 'Queued a patch rollback',
  'device.software.uninstall.queue': 'Queued a software uninstall',
  'device.software.update.queue': 'Queued a software update',
  'device.filesystem.scan': 'Started a filesystem scan',
  'device.filesystem.cleanup.preview': 'Previewed a disk cleanup',
  'device.filesystem.cleanup.execute': 'Ran a disk cleanup',
  'device.maintenance.enable': 'Turned on maintenance mode',
  'device.maintenance.extend': 'Extended maintenance mode',
  'device.maintenance.disable': 'Turned off maintenance mode',
  'device.reliability.baseline_set': 'Set the reliability baseline',
  'device.reliability.baseline_cleared': 'Cleared the reliability baseline',
  'device.reboot.user_postponed': 'Restart postponed at the device',
  'device.reboot.user_restart_now': 'Restart now chosen at the device',
  'device.reboot.expired': 'Scheduled restart expired, not performed',
  'device.reboot.expired_audit_log_disabled': 'Scheduled restart expired, not performed: audit log disabled',
  'device.reboot.bitlocker_suspended': 'BitLocker suspended for a restart',
  'device.reboot.bitlocker_not_needed': 'BitLocker suspension not needed for a restart',
  'device.reboot.bitlocker_suspend_failed': 'Restart stopped: BitLocker could not be suspended',
  'device.reboot.bitlocker_resumed': 'BitLocker protection back on',
  'device.reboot.bitlocker_released': 'BitLocker left as found',
  'device.reboot.bitlocker_resume_failed': 'BitLocker could not be switched back on',
  'device.reboot.bitlocker_other': 'BitLocker restart report',
  'device.reboot.bitlocker_agent_too_old': 'Restart not sent: the agent is too old for BitLocker suspension',
  'device.reboot.bitlocker_policy_unavailable': 'BitLocker policy could not be read; restarted as usual',
  'script.execution.cancel': 'Requested to stop a script run',
  'script.execution.cancel.unconfirmed': 'Script stop could not be confirmed',
  'config_policy.assign': 'Assigned configuration policy',
  'config_policy.unassign': 'Unassigned configuration policy',
  'config_policy.assignment_update': 'Changed configuration policy assignment',
  'backup.job.run': 'Started a backup',
  'backup.job.cancel': 'Cancelled a backup',
  'maintenance_occurrence.start': 'Maintenance window started',
  'maintenance_occurrence.end': 'Maintenance window ended',

  // Recovery keys
  'device.recovery_key.reveal': 'Revealed a recovery key',
  'device.recovery_key.rotate': 'Requested a recovery key rotation',

  // Orgs/sites
  'organization.create': 'Created organization',
  'organization.update': 'Updated organization',
  'organization.delete': 'Deleted organization',
  'site.create': 'Created site',
  'site.update': 'Updated site',
  'site.delete': 'Deleted site',

  // Scripts run on a device (#9672)
  'script.execute': 'Requested a script run on device',

  // Alerts
  'alert.create': 'Raised alert',
  'alert.resolve': 'Resolved alert',
  'alert.acknowledge': 'Acknowledged alert',
  'alert.dismiss': 'Dismissed alert',

  // Enrollment
  'enrollment_key.create': 'Created enrollment key',
  'enrollment_key.revoke': 'Revoked enrollment key',

  // Partner
  'partner.settings.update': 'Updated partner settings',

  // AI / MCP
  'ai.message.send': 'Sent AI message',
  'ai.tool_approval.update': 'Updated AI tool approval',
  // Template for the per-tool rows (`ai.tool.<toolName>`, #9534); `{tool}` is
  // the humanized tool name — see `formatAiToolAction`. `*` keeps the key from
  // ever colliding with a real tool name.
  'ai.tool.*': 'AI tool: {tool}',
  'ai.session.create': 'Started a Breeze AI conversation',
  'ai.session.close': 'Closed a Breeze AI conversation',
  'ai.session.flag': 'Flagged a Breeze AI conversation',
  'ai.session.unflag': 'Unflagged a Breeze AI conversation',
  'ai.message.interrupt': 'Stopped AI response',
  'ai.command.executed': 'AI queued a command',
  'ai.script.executed': 'Requested a script run (with AI or a flow)',
  'ai.external_tool.call': 'AI called an external tool',
  'ai.plan_approval.update': 'Updated AI plan approval',
  'ai.plan.abort': 'Aborted AI plan',
  'ai.security.prompt_injection_detected': 'AI: prompt injection detected',
  'ai.budget.update': 'Updated AI budget',
  'mcp.initialize': 'MCP: initialize',
  'mcp.notifications.initialized': 'MCP: initialized notifications',
  'mcp.tools.list': 'MCP: list tools',
  'mcp.tools.call': 'MCP: call tool',
  'mcp.resources.list': 'MCP: list resources',
  'mcp.resources.templates.list': 'MCP: list resource templates',
  'mcp.resources.read': 'MCP: read resource',
  'mcp.prompts.list': 'MCP: list prompts',
  'mcp.prompts.get': 'MCP: get prompt',
  'mcp.tasks.get': 'MCP: get task',
  'mcp.tasks.update': 'MCP: update task',
  'mcp.tasks.cancel': 'MCP: cancel task',

  // Backup restores (#9630)
  'backup.restore.create': 'Started a restore',
  'backup.restore.cancel': 'Cancelled a restore',
  'backup.restore.unattested_override': 'Confirmed restore of an unverified snapshot',

  // Remote sessions
  'terminal.session.summary': 'Terminal session summary',

  // Scripts / automation
  'script.run': 'Ran script',
  'script.create': 'Created script',
  'script.update': 'Updated script',
  'script.delete': 'Deleted script',
  'automation.create': 'Created automation',
  'automation.update': 'Updated automation',
  'automation.delete': 'Deleted automation',

  // Tickets (#13240 W07): a technician read the assistant conversation behind an Assist request.
  'ticket.assist_conversation.view': 'Opened the assistant conversation',

  // UniFi (#11605) - "Unifi" would be the prettifier's rendering.
  'unifi.controller.register': 'Registered UniFi controller',
  'unifi.controller.remove': 'Removed UniFi controller',
  'unifi.site.map': 'Mapped UniFi site',
  'unifi.site.unmap': 'Unmapped UniFi site',
  'unifi.key.add': 'Added UniFi API key',
  'unifi.key.update': 'Updated UniFi API key',
  'unifi.key.remove': 'Removed UniFi API key',

  // More that the server writes often. A thousand others have no text and
  // follow the rule of auditActionRule.ts.
  'audit_logs.export': 'Exported the audit log',
  'user.login.failed': 'Sign-in failed',
  'user.invite': 'Invited user',
  'user.invite.resend': 'Sent the invitation again',
  'user.invite.accepted': 'Accepted the invitation',
  'user.remove': 'Removed user',
  'user.role.assign': 'Changed a user\'s role',
  'user.password.change': 'Changed the password',
  'user.password.reset': 'Reset the password',
  'user.password.reset.requested': 'Requested a password reset',
  'user.mfa_reset': 'Reset multi-factor authentication',
  'auth.mfa.setup': 'Set up multi-factor authentication',
  'auth.login.account_locked': 'Account locked after failed sign-ins',
  'contact.create': 'Created contact',
  'contact.update': 'Updated contact',
  'contact.delete': 'Deleted contact',
  'ticket.create': 'Created ticket',
  'ticket.update': 'Updated ticket',
  'ticket.delete': 'Deleted ticket',
  'ticket.assign': 'Assigned ticket',
  'ticket.comment': 'Commented on a ticket',
  'ticket.status_change': 'Changed the ticket status',
  'api_key.create': 'Created API key',
  'api_key.rotate': 'Rotated API key',
  'api_key.revoke': 'Revoked API key',
  'mcp.tool.*': 'MCP tool: {tool}',
  'oauth.client.partner_revoke': 'Disconnected a connected app',
  'device.command.mark_failed': 'Marked a command as failed',
  'software_inventory.remove': 'Requested the removal of an application',
  'report.detach': 'Took a report out of its series',
  'monitor.attach': 'Added a monitor to a policy',
  'monitor.detach': 'Took a monitor out of a policy',
  'backup.storage_credential.confirm_disabled': 'Confirmed that a storage key is disabled',
  'ws.ticket.rejected': 'Refused a live connection',
  'partner_api.request': 'Call to the partner API',
  'wisp.ceiling_refused': 'Wisp was not allowed to do this',
  'vulnerability.accept_risk': 'Accepted the risk of a vulnerability',

  // Written when the work is asked for, queued or started, and not when it is done.
  'enrollment_key.purge_expired': 'Deleted expired enrollment keys',
  'enrollment_key.public_download': 'Installer downloaded',
  'hyperv.restore': 'Started a Hyper-V restore',
  'patch.rollback': 'Queued a patch rollback',
  'patch.version.release': 'Lifted the hold on a patch version',
  'report.generate': 'Started a report run',
  'audit.baseline.apply': 'Queued the application of an audit baseline',
  'ai.script.unattended_run': 'Approved an unattended AI script run',
  'backup.vault.sync': 'Queued a vault sync',
  'backup.verification.run': 'Started a backup verification',
  'backup_provider.connection.sync': 'Queued a backup provider sync',
  'bmr.instant_boot.create': 'Started an instant boot',
  'bmr.media.create': 'Queued a recovery media build',
  'bmr.vm_restore.create': 'Started a VM restore',
  'device.filesystem.system_cleanup.run': 'System cleanup run',
  'device.isolation.release': 'Requested the end of device isolation',
  'device.oem_updates.run': 'Requested an OEM update run',
  'device.pam_reconciliation_reset': 'Requested a PAM reconciliation reset',
  'device.warranty.refresh': 'Queued a warranty refresh',
  'device_group.refresh': 'Queued a device group refresh',
  'edr.connection.push_test': 'Requested an EDR test event',
  'edr.connection.sync': 'Queued an EDR sync',
  'huntress.integration.sync': 'Queued a Huntress sync',
  'ml.remediation_suggestion.execute': 'Requested a suggested remediation',
  'monitor.test': 'Started a monitor test',
  'partner_sending_domain.check': 'Requested a sending domain check',
  'partner_sending_domain.test': 'Queued a test email from a sending domain',
  'patch.advisory.feed_sync': 'Queued a patch advisory sync',
  'pax8.integration.sync': 'Queued a Pax8 sync',
  'software.deployment.retry': 'Requested a retry of a software deployment',
  'software_policy.check': 'Queued a software policy check',
  'vulnerability.manual_sync': 'Queued a vulnerability source sync',
  'webhook.retry': 'Queued a webhook delivery again',
  'webhook.test': 'Queued a webhook test',

  // Codes of one word, which the rule (`auditActionRule.ts`) cannot read
  'file_mkdir': 'File: folder created',
  'install_plugin': 'Plugin: installed',
  'uninstall_plugin': 'Plugin: uninstalled',
  'kill_process': 'Process: ended',
  'restart_service': 'Service: restarted',
  'remediation_deferred': 'Remediation: postponed',
  'remediation_manual_override': 'Remediation: started by hand',
  'remediation_order_ended': 'Remediation: order ended',
  'remediation_scheduled': 'Remediation: scheduled',
  'remediation_skipped_unarmed': 'Remediation: skipped, not armed',
  'software_uninstalled': 'Software: uninstalled',
  'support_session_ended': 'Support session: ended',
  'violation_detected': 'Violation: detected',
};

// Every AI tool call is audited as `ai.tool.<toolName>` (aiAgentSdk.ts), one
// code per tool — far too many to catalog. Render it as "AI tool: <Tool name>"
// rather than prettifying it to "Ai tool remediate vulnerability" (#9534).
// The same tools called over MCP are `mcp.tool.<toolName>`.
const AI_TOOL_ACTION_RE = /^(ai|mcp)\.tool\.(.+)$/;

function formatAiToolAction(
  action: string,
  texts: AuditActionTexts,
): string | null {
  const match = AI_TOOL_ACTION_RE.exec(action);
  if (!match) return null;
  // A namespaced MCP id (`mcp__<server>__<tool>`) shows only the tool.
  const tool = match[2]!.replace(/^mcp__.+?__/, '');
  const words = tool.replace(/[_.]+/g, ' ').trim();
  const template = texts.actions?.[`${match[1]}.tool.*`] ?? ACTION_DISPLAY[`${match[1]}.tool.*`];
  if (!words || !template) return null;
  const name = texts.tools && Object.hasOwn(texts.tools, tool) ? texts.tools[tool]! : words.charAt(0).toUpperCase() + words.slice(1);
  return template.replace('{tool}', name);
}

// Every audited command queued to an agent is logged as `agent.command.<type>`
// (commandQueue.ts AUDITED_COMMANDS). The names of those types are
// `admin:audit.commands`; an unlisted type still renders readably by humanizing
// the type, so a new command type needs no edit to be legible (#9630).
const AGENT_COMMAND_NAMES: Readonly<Record<string, string>> = enAdmin.audit.commands;

const AGENT_COMMAND_ACTION_RE = /^agent\.command\.(.+)$/;

function formatAgentCommandAction(
  action: string,
  texts: AuditActionTexts,
): string | null {
  const match = AGENT_COMMAND_ACTION_RE.exec(action);
  if (!match) return null;
  const type = match[1]!;
  const humanized = type.replace(/[_.]+/g, ' ').trim();
  const name = [texts.commands, AGENT_COMMAND_NAMES].find((names) => names && Object.hasOwn(names, type))?.[type]
    ?? humanized.charAt(0).toUpperCase() + humanized.slice(1);
  const template = texts.actions?.['agent.command.*'] ?? ACTION_DISPLAY['agent.command.*'];
  if (!humanized || !template) return null;
  return template.replace('{command}', name);
}

// Acronyms the prettifier must not render as ordinary words ("Ai session close").
const PRETTIFY_ACRONYMS: Readonly<Record<string, string>> = { ai: 'AI', mcp: 'MCP', unifi: 'UniFi' };

// Generic prettifier for codes that aren't in the map.
// Examples:
//   "foo.bar_baz.update" -> "Foo bar baz update"
//   "api.post.events.ws-ticket" -> "Api post events ws-ticket"
function prettify(action: string): string {
  const cleaned = action
    .replace(/[._]/g, ' ')
    .trim()
    .toLowerCase();
  if (!cleaned) return action;
  const words = cleaned.split(/\s+/).map((word) => PRETTIFY_ACRONYMS[word] ?? word).join(' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The texts of one language. What it lacks is English. */
export interface AuditActionTexts {
  /** `admin:audit.actions`, by the code of the action. */
  actions?: Record<string, string>;
  /** `admin:audit.commands`, by the type of the command. */
  commands?: Record<string, string>;
  /** The names of the AI tools in the agent builder. */
  tools?: Record<string, string>;
  /** What the rule for all other actions needs. */
  words?: AuditActionWords;
}

/**
 * Render an audit action code for humans: its own text, or for a command or an
 * AI tool the name of that, or else the rule of `auditActionRule.ts` ("Custom
 * field: created"). What that rule cannot read either is prettified. The code
 * itself stays in the details of the entry.
 */
export function formatAuditAction(
  action: string | null | undefined,
  texts: AuditActionTexts = {},
): string {
  if (!action) return '';
  return (
    texts.actions?.[action] ??
    ACTION_DISPLAY[action] ??
    formatAiToolAction(action, texts) ??
    formatAgentCommandAction(action, texts) ??
    auditActionByRule(action, texts.words) ??
    prettify(action)
  );
}

/** The texts of a node of the language files, whole: the codes have dots, which i18next takes for its own. */
function textsOf(t: TFunction, key: string): Record<string, string> | undefined {
  const raw = t(/* i18n-dynamic */ key, { returnObjects: true }) as unknown;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  // Guard against a malformed/partial bundle handing us non-string leaves.
  const entries = Object.entries(raw as Record<string, unknown>).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].trim() !== '',
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function useAuditActionTexts(): AuditActionTexts {
  const { t } = useTranslation('admin');
  return useMemo(() => ({
    actions: textsOf(t, 'audit.actions'),
    commands: textsOf(t, 'audit.commands'),
    tools: textsOf(t, 'settings:aiAgentsPage.catalog.tools'),
    words: {
      template: textsOf(t, 'audit.actionWords')?.template ?? ENGLISH_ACTION_WORDS.template,
      done: textsOf(t, 'audit.actionWords.done') ?? {},
      parts: textsOf(t, 'audit.actionWords.parts') ?? {},
      resourceTypes: textsOf(t, 'audit.resourceTypes') ?? {},
    },
  }), [t]);
}

/**
 * Hook returning a locale-aware `formatAuditAction`. Prefer this in components
 * — calling the bare function leaves the action untranslated.
 */
export function useAuditActionFormatter(): (
  action: string | null | undefined,
) => string {
  const texts = useAuditActionTexts();
  return useCallback(
    (action: string | null | undefined) => formatAuditAction(action, texts),
    [texts],
  );
}

// Keys we never want to show in the compact Details cell — they're internal
// plumbing, not human-relevant context.
const NOISY_DETAIL_KEYS = new Set<string>([
  'rawActorId',
  'checksum',
  'rawUserAgent',
  'fingerprint',
  'requestId',
  'traceId',
  'spanId',
  'correlationId',
]);

// Pretty-print the relevant subset of an audit details payload as a compact
// "key: value, key: value" string. Returns '' if nothing useful remains.
export function formatAuditDetails(details: unknown): string {
  if (details == null) return '';
  if (typeof details === 'string') {
    const trimmed = details.trim();
    if (!trimmed) return '';
    // Try to parse JSON strings; fall back to the raw string.
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return formatAuditDetails(JSON.parse(trimmed));
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }
  if (typeof details !== 'object') return String(details);
  if (Array.isArray(details)) {
    return details.length === 0 ? '' : `${details.length} items`;
  }

  const entries = Object.entries(details as Record<string, unknown>).filter(
    ([key, value]) => {
      if (NOISY_DETAIL_KEYS.has(key)) return false;
      if (value === null || value === undefined) return false;
      if (typeof value === 'string' && value.trim() === '') return false;
      return true;
    }
  );

  if (entries.length === 0) return '';

  return entries
    .map(([key, value]) => {
      const label = key.replace(/([A-Z])/g, ' $1').replace(/_/g, ' ').toLowerCase().trim();
      let rendered: string;
      if (value === null || value === undefined) {
        rendered = '';
      } else if (typeof value === 'object') {
        rendered = Array.isArray(value) ? `${value.length} items` : '{ ... }';
      } else {
        rendered = String(value);
      }
      return `${label}: ${rendered}`;
    })
    .join(', ');
}

/**
 * Action-code prefixes for the Audit Trail's Action filter (#9672), derived from
 * the catalog so the options are real dotted-code families (`script`, `device`,
 * `agent.command`, ...) rather than bare verbs. The API matches each as a code
 * prefix (`script` -> `script.*`). `api.*` catch-all rows are skipped: they are
 * HTTP-verb templates, not a family anyone filters by.
 */
export function auditActionFilterOptions(): string[] {
  const prefixes = new Set<string>();
  for (const code of Object.keys(ACTION_DISPLAY)) {
    if (!code.includes('.')) continue;
    const first = code.split('.')[0];
    if (first === 'api') continue;
    prefixes.add(code.startsWith('agent.command.') ? 'agent.command' : first);
  }
  return [...prefixes].sort();
}

/** Human label for an action prefix ("agent.command" -> "Agent command"). */
export function auditPrefixLabel(prefix: string, words?: AuditActionWords): string {
  return auditSubject(prefix, words);
}

/** Locale-aware `auditPrefixLabel`. */
export function useAuditPrefixLabel(): (prefix: string) => string {
  const { words } = useAuditActionTexts();
  return useCallback((prefix: string) => auditPrefixLabel(prefix, words), [words]);
}
