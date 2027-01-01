import { hasSatisfiedMfa, type AuthContext } from '../middleware/auth';
import { isAutomationPrincipal } from '../middleware/principalKind';

/**
 * AI tool actions that require a session carrying the live MFA claim (#8340).
 *
 * This is the ONE list. The tool handlers enforce it through
 * {@link mfaGatedToolError}, and the MCP catalog (`tools/list` in
 * routes/mcpServer.ts) reads it through {@link mfaGatedActionsForTool} /
 * {@link isToolWhollyMfaGated} to advertise those actions as unavailable to a
 * caller that cannot clear the gate. Adding a gated action here gates the
 * handler AND updates the catalog. A second hand-maintained list would drift,
 * which is how `manage_policy_feature_link` came to advertise `update` as
 * available to API keys while the handler refused it.
 *
 * `'*'` gates every invocation of the tool, whatever its `action`.
 *
 * Every entry mirrors `requireMfa()` on the equivalent HTTP route, so MCP and
 * the AI assistant are not a weaker path to the same mutation. A Tier 2 action
 * is never approval-gated over MCP, so for those the handler call is the ONLY
 * gate: enrolling a tool here without calling {@link mfaGatedToolError} from
 * its handler gates nothing.
 */
export const MFA_GATED_TOOL_ACTIONS: Readonly<Record<string, '*' | readonly string[]>> = Object.freeze({
  apply_configuration_policy: '*',
  remove_configuration_policy_assignment: '*',
  manage_configuration_policy: '*',
  manage_policy_feature_link: Object.freeze(['add', 'update', 'remove']),
  // Full-control W11 (#6781, W11-D10): the writes whose REST twins carry requireMfa().
  // routes/accessReviews.ts POST / and PATCH /:id/items/:itemId.
  manage_access_reviews: Object.freeze(['create', 'decide_item']),
  // routes/policyManagement/actions.ts POST /:id/deactivate.
  manage_compliance_policies: '*',
  // Full-control W12 (#6782, W12-D5): every W12 write's REST twin carries requireMfa().
  manage_software_catalog: Object.freeze([
    'create', 'update', 'archive', 'add_version', 'update_version', 'promote_version',
    'add_install_method', 'update_install_method', 'delete_install_method', 'import_package',
  ]),
  // #15461: the route of preview_windows carries requireMfa() too.
  manage_software_deployments: Object.freeze(['preview_windows', 'create', 'cancel', 'retry']),
  manage_device_software: '*',
  bootstrap_homebrew: '*',
  // #8959 W7, #14640: POST /software-inventory/remove, /removals/stop and /stop-removing carry requireMfa(); the
  // preview does not.
  manage_software_inventory: Object.freeze(['approve', 'deny', 'clear', 'keep_removing_off', 'remove', 'stop_removal']),
  manage_fleet_findings: '*',
  manage_custom_fields: '*',
  // Full-control W13 (#6783, W13-D6): every PR A write's REST twin carries requireMfa().
  manage_device_function: Object.freeze(['set']),
  manage_device_links: Object.freeze(['create', 'update', 'dissolve']),
  manage_manual_assets: Object.freeze(['create', 'update', 'delete', 'link', 'unlink']),
  manage_device_warranty: Object.freeze(['refresh']),
  // Full-control W13 PR B (#6783): the system-tools router carries requireMfa() on every event-log route; tenant-variable
  // writes and support-session end carry it too (reads stay ungated, as every wave's reads).
  browse_device_event_log: '*',
  manage_tenant_variables: Object.freeze(['create', 'update', 'delete']),
  manage_support_sessions: Object.freeze(['end']),
  // Full-control W14 (#6784, W14-D3): every billing-profile / work-type / assignment write and both settings writes
  // carry requireMfa() at REST. Template and signed-agreement routes carry none, so those tools are not listed.
  manage_billing_profiles: Object.freeze([
    'create', 'update', 'archive', 'set_rows', 'clone', 'create_work_type', 'update_work_type',
    'set_org_profile', 'clear_org_profile',
  ]),
  manage_billing_settings: Object.freeze(['update_partner', 'update_org']),
  // Full-control W14 PR B (#6784): every interactive accounting write carries requireMfa() at REST. (POST
  // /contracts/:id/generate carries none, so generate_invoice is not listed; it is four-eyes.)
  manage_accounting_sync: Object.freeze(['link_mapping', 'unlink_mapping', 'sync_mapping', 'push', 'push_bulk']),
  // W15 PR A (#6785): every Pax8 write mirrors requireMfa() at REST, including isMock preflight.
  manage_pax8_subscriptions: Object.freeze(['sync', 'link', 'unlink']),
  manage_pax8_orders: Object.freeze(['create_draft', 'add_line', 'update_line', 'remove_line', 'preflight', 'submit', 'reconcile']),
  // Full-control W17 (#6788): POST /backup/verify and GET /backup/vss/status/:deviceId carry requireMfa(), the VSS read
  // included (it runs a command on the machine); C2C config writes carry it too. Their reads carry none.
  manage_backup_verification: Object.freeze(['run']),
  get_vss_status: '*',
  manage_c2c_configs: Object.freeze(['create', 'update', 'delete']),
  // Full-control W18 PR B (#6789): PATCH /organizations/:id/portal-settings and POST /reports/:id/recipients/convert
  // carry requireMfa(). Recipient add is gated too (Decision 5: it always needs reports:export + MFA on the tool); a
  // remove that restores a series delivery is gated inside the shared operation (callerMaySetEmailRecipients).
  manage_org_portal_settings: Object.freeze(['update', 'set_sensitive_access']),
  manage_report_recipients: Object.freeze(['add', 'convert']),
  // Full-control W16 PR A (#6786): POST /ai/patch-plan/runs and POST /ai/operator/tasks carry requireMfa().
  run_patch_plan: '*',
  create_operator_task: '*',
  // Full-control W16 PR B (#6786): every schedule write carries requireMfa(), as do the Fleet Design run, preview, apply
  // and rollback routes. GET applied and POST document do not.
  manage_ai_agent_schedules: '*',
  manage_fleet_designs: Object.freeze(['run', 'preview', 'apply', 'rollback']),
  // routes/pam.ts rule, org-config and signer-group writes.
  manage_pam_rules: Object.freeze([
    'create_rule', 'update_rule', 'delete_rule', 'set_config',
    'create_signer_group', 'update_signer_group', 'delete_signer_group',
  ]),
  // Mirrors of requireMfa() routes outside config policies. Each row is pinned
  // to its route by aiToolMfaGate.routeParity.contract.test.ts.
  //
  // One rule for these: only auto-executing actions (effective Tier 1 or 2) are
  // enrolled. A Tier 2 action is never approval-gated over MCP, so the handler
  // call is its ONLY MFA check there. A Tier 3 action keeps relying on the
  // approval gate (in web chat both the chat route and the approve route
  // require MFA) and is NOT enrolled, even when its route twin requires MFA:
  // enrolling it would remove its MCP approval-request path. The Tier 3 twins
  // left out on purpose are pinned in TIER3_APPROVAL_ONLY in the parity test.
  manage_backup_configs: Object.freeze(['create', 'update']),
  // update/delete are Tier 3 (approval), so only create is enrolled.
  manage_backup_profiles: Object.freeze(['create']),
  // POST /patches/scan, /patches/:id/{approve,decline,defer} and /patches/bulk-approve.
  manage_patches: Object.freeze(['scan', 'approve', 'decline', 'defer', 'bulk_approve']),
  revoke_elevation: '*',
  sync_huntress_data: '*',
  assign_security_training: '*',
  // POST/PATCH /backup/sla/configs.
  configure_backup_sla: Object.freeze(['create', 'update']),
  // /dr/plans create, update and group add/update. delete_group is Tier 3 (approval), so it is not enrolled.
  manage_dr_plan: Object.freeze(['create_plan', 'update_plan', 'add_group', 'update_group']),
  // PUT/PATCH /automations/:id (the enabled flag).
  manage_automations: Object.freeze(['enable', 'disable']),
  // POST /deployments/:id/pause and /:id/resume.
  manage_deployments: Object.freeze(['pause', 'resume']),
  // PATCH /devices/:id (the tags field).
  manage_tags: Object.freeze(['add', 'remove']),
  // POST /monitor-definitions/:id/devices/:deviceId/reset.
  reset_monitor_escalation: '*',
  // POST /flows/runs/:runId/cancel.
  cancel_flow_run: '*',
});

export const MFA_REQUIRED_CODE = 'MFA_REQUIRED';

export const MFA_REQUIRED_TOOL_MESSAGE =
  'MFA required: this action needs a signed-in session that has completed multi-factor authentication. '
  + 'API keys and MCP connections cannot satisfy it. Run it from the Breeze web app (the AI assistant or the '
  + 'equivalent page) after signing in with MFA.';

/** True when `action` of `toolName` is in {@link MFA_GATED_TOOL_ACTIONS}. */
export function isMfaGatedToolAction(toolName: string, action: string | undefined): boolean {
  const gated = MFA_GATED_TOOL_ACTIONS[toolName];
  if (!gated) return false;
  if (gated === '*') return true;
  return typeof action === 'string' && gated.includes(action);
}

/**
 * Whether the MFA gate refuses this caller.
 *
 * `ai_agent` principals are exempt, deliberately. `requireMfa()` rejects them
 * (middleware/auth.ts) because HTTP is not an agent's channel at all, not
 * because an agent failed an MFA check. An agent never has, and never could
 * have, a session MFA claim, so deriving its authorization from one would
 * permanently disable the grantable `config_policies` agent capability
 * (agentToolCatalog.ts) rather than gate it. An approved agent run's
 * authorization is the UPSTREAM Tier-3 approval enforced in aiGuardrails.
 *
 * API-key and OAuth MCP callers carry `token: {}` (mcpServer.ts), so they are
 * refused while `ENABLE_2FA` is on and keep the product-wide `ENABLE_2FA=false`
 * behavior through `hasSatisfiedMfa`.
 */
export function mfaGateRefusesCaller(auth: Pick<AuthContext, 'principal' | 'token'>): boolean {
  if (isAutomationPrincipal(auth)) return false;
  return !hasSatisfiedMfa(auth);
}

/**
 * The handler-side gate: the coded refusal JSON when this caller may not run
 * `action` of `toolName`, else null. Pass `undefined` for a tool with no
 * `action` multiplexer.
 */
export function mfaGatedToolError(
  toolName: string,
  action: string | undefined,
  auth: Pick<AuthContext, 'principal' | 'token'>,
): string | null {
  if (!isMfaGatedToolAction(toolName, action)) return null;
  if (!mfaGateRefusesCaller(auth)) return null;
  return JSON.stringify({ error: MFA_REQUIRED_TOOL_MESSAGE, code: MFA_REQUIRED_CODE });
}

/**
 * Which of a tool's declared actions are MFA-gated. Empty for a tool with no
 * gated action, and for a tool without an `action` enum (those can only be
 * wholly gated; see {@link isToolWhollyMfaGated}).
 */
export function mfaGatedActionsForTool(toolName: string, actionEnum: readonly string[] | null): string[] {
  if (!actionEnum || !MFA_GATED_TOOL_ACTIONS[toolName]) return [];
  return actionEnum.filter((action) => isMfaGatedToolAction(toolName, action));
}

/** True when no invocation of the tool escapes the MFA gate. */
export function isToolWhollyMfaGated(toolName: string, actionEnum: readonly string[] | null): boolean {
  const gated = MFA_GATED_TOOL_ACTIONS[toolName];
  if (!gated) return false;
  if (gated === '*') return true;
  if (!actionEnum || actionEnum.length === 0) return false;
  return actionEnum.every((action) => gated.includes(action));
}
