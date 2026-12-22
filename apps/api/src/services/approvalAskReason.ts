/**
 * #11990 W01: why this approval card needs a person, as one stable code.
 *
 * Decided by code from what the chat gate already knows, never by a model and
 * never from the agent's own words. It explains a card the gate has already
 * decided to show: nothing here can show, skip or change one.
 *
 * Pure: no database and no imports beyond other leaves. The gate
 * (aiAgentSdk.ts) collects the facts and puts the answer on the
 * `approval_required` event; the web card words it in the reader's language.
 */
import type { AiApprovalAskReason, AiApprovalAskReasonCode, AiApprovalScope } from '@breeze/shared/types/ai';
import { resolveActionForTool } from './aiToolActionKey';
import { IOC_HUNT_RUN_ACTION } from './iocHuntActions';

export interface ApprovalAskFacts {
  /** The tool's own name, without an MCP prefix. */
  toolName: string;
  input: Record<string, unknown>;
  /** The call's effective tier, after every escalation. */
  tier: number;
  approvalScope?: AiApprovalScope;
  /** A connected (BYO MCP) or flow tool: its name and arguments are its owner's, not Breeze's. */
  customTool: boolean;
  /** The gate resolved the call as a read. */
  readOnly: boolean;
  /** The call touches a remembered standing instruction. */
  standingConflict: boolean;
  /** `unknown`: the stored pause could not be read, so the chat is treated as paused. */
  pause: 'none' | 'paused' | 'unknown';
  /** The call would run without a card if this chat were not paused. */
  skipsCardUnpaused: boolean;
  /** An approved plan is running and this call is not its next step. */
  outsidePlan: boolean;
  /** Different devices the call names, 0 when it names none. See `targetDeviceCount`. */
  deviceCount: number;
  /** What a script launch will run as; null for any other call, or when it is not known. */
  runAs: 'system' | 'user' | 'elevated' | null;
}

/** The codes that say what kind of action it is. */
type ActionClass = Extract<AiApprovalAskReasonCode,
  | 'remote_control' | 'customer_sees' | 'changes_access' | 'affects_billing' | 'reads_private'
  | 'lowers_protection' | 'cannot_undo' | 'changes_policy' | 'runs_on_its_own' | 'changes_alerting'>;

function actions(kind: ActionClass, names: readonly string[]): Record<string, ActionClass> {
  return Object.fromEntries(names.map((name) => [name, kind]));
}

/**
 * The kind of action, per tool (every action that can ask) or per action.
 * An entry is a claim the reader will act on, so it is here only when it is
 * true of every call it covers. A tool or action that is not listed gives no
 * reason; that is the right answer for an ordinary change. Names are checked
 * against the tier tables by approvalAskReason.contract.test.ts.
 */
export const ACTION_CLASSES: Readonly<Record<string, ActionClass | Readonly<Record<string, ActionClass>>>> = {
  computer_control: {
    ...actions('remote_control', ['left_click', 'right_click', 'middle_click', 'double_click', 'mouse_move', 'scroll', 'key', 'type']),
    screenshot: 'reads_private',
  },
  create_remote_session: 'remote_control',

  send_endpoint_message: 'customer_sees',
  ticket_ai_reply: 'customer_sees',
  manage_quotes: { send: 'customer_sees', create_pay_link: 'affects_billing' },

  ...actions('changes_access', [
    'm365_disable_user', 'm365_reset_password', 'm365_revoke_sessions', 'm365_remove_license', 'm365_assign_license',
    'm365_remove_from_group', 'm365_add_to_group', 'm365_create_user',
    'google_reset_password', 'google_reset_2sv', 'google_add_mail_delegate', 'google_remove_mail_delegate',
    'google_suspend_user', 'google_offboard_user', 'google_restore_user', 'google_signout', 'google_share_calendar',
    'google_add_to_group', 'google_remove_from_group', 'google_assign_license', 'google_remove_license',
    'manage_pam_rules', 'request_elevation',
  ]),
  manage_org_portal_settings: { set_sensitive_access: 'changes_access' },

  manage_invoices: 'affects_billing',
  manage_contracts: actions('affects_billing', ['activate', 'pause', 'resume', 'cancel', 'generate_invoice']),
  manage_accounting_sync: actions('affects_billing', ['push', 'push_bulk']),
  manage_billing_profiles: 'affects_billing',
  manage_billing_settings: 'affects_billing',
  manage_billing_catalog: 'affects_billing',
  manage_pax8_orders: { submit: 'affects_billing' },

  take_screenshot: 'reads_private',
  analyze_screen: 'reads_private',
  file_operations: { read: 'reads_private' },
  browse_device_event_log: actions('reads_private', ['query', 'get_event']),
  execute_command: actions('reads_private', ['event_logs_query', 'file_read']),
  registry_operations: actions('reads_private', ['read_key', 'get_value']),
  manage_recovery_keys: { collect: 'reads_private' },

  release_containment: 'lowers_protection',
  edr_endpoint_action: { unisolate: 'lowers_protection' },
  security_scan: { restore: 'lowers_protection' },

  google_wipe_mobile_device: 'cannot_undo',
  google_account_wipe_mobile_device: 'cannot_undo',
  m365_retire_intune_device: 'cannot_undo',
  manage_hyperv_checkpoints: actions('cannot_undo', ['delete', 'apply']),
  remediate_sensitive_data: { secure_delete: 'cannot_undo' },

  ...actions('changes_policy', [
    'manage_configuration_policy', 'manage_policy_feature_link', 'manage_update_rings', 'manage_software_policies',
    'manage_software_policy', 'manage_peripheral_policies', 'manage_peripheral_policy',
    'manage_compliance_policies', 'manage_security_policies',
  ]),

  // `apply` sends the policy to devices and leaves the policy as it is.
  manage_browser_policy: actions('changes_policy', ['create', 'update']),

  // `run` starts one run now, so it is not here.
  manage_automations: actions('runs_on_its_own', ['create', 'update', 'delete', 'enable', 'disable']),
  manage_ai_agent_schedules: 'runs_on_its_own',
  manage_patches: { setup_auto_approval: 'runs_on_its_own' },

  manage_alerts: { suppress: 'changes_alerting' },
  manage_delivery: 'changes_alerting',
  manage_notification_channels: actions('changes_alerting', ['create', 'update', 'delete']),
  manage_monitor_definitions: actions('changes_alerting', ['create', 'update', 'delete', 'enable', 'disable', 'attach', 'detach']),
};

/** Tools whose class depends on an argument, or on the escalation an argument caused. */
function classFromInput(f: ApprovalAskFacts, action: string | undefined): ActionClass | null {
  switch (f.toolName) {
    case 'manage_tickets':
      // These reach Tier 3 only through the inputs that reach the requester
      // (isInputAwareTier3): a public comment, a resolve, a new requester.
      return f.tier === 3 && (action === 'comment' || action === 'update_status' || action === 'update_fields') ? 'customer_sees' : null;
    case 'collect_evidence':
      return f.tier === 3 ? 'reads_private' : null;
    case 's1_isolate_device':
      return f.input.isolate === false ? 'lowers_protection' : null;
    case 'file_operations':
      // Without `permanent` the file goes to the agent's trash.
      return action === 'delete' && f.input.permanent === true ? 'cannot_undo' : null;
    default:
      return null;
  }
}

function actionClass(f: ApprovalAskFacts): ActionClass | null {
  const action = resolveActionForTool(f.toolName, f.input);
  const fromInput = classFromInput(f, action);
  if (fromInput) return fromInput;
  const entry = Object.hasOwn(ACTION_CLASSES, f.toolName) ? ACTION_CLASSES[f.toolName] : undefined;
  if (entry === undefined || typeof entry === 'string') return entry ?? null;
  return action !== undefined && Object.hasOwn(entry, action) ? entry[action]! : null;
}

/**
 * The actions that take the owner from the call, and where they read it. Any
 * other action ignores `ownerScope` or refuses it, so there it says nothing
 * about reach: the model can send an argument the handler never looks at.
 */
export const PARTNER_WIDE_ACTIONS: Readonly<Record<string, { owner: 'input' | 'data' | 'definition'; actions: readonly string[] }>> = {
  manage_configuration_policy: { owner: 'input', actions: ['create'] },
  manage_software_policies: { owner: 'input', actions: ['create'] },
  manage_security_policies: { owner: 'input', actions: ['create'] },
  manage_compliance_policies: { owner: 'input', actions: ['deactivate'] },
  manage_backup_profiles: { owner: 'input', actions: ['create'] },
  manage_software_catalog: { owner: 'input', actions: ['create'] },
  manage_custom_fields: { owner: 'input', actions: ['create_definition'] },
  manage_contract_templates: { owner: 'input', actions: ['create', 'update'] },
  manage_delivery: { owner: 'input', actions: ['create_routing', 'set_default', 'create_escalation'] },
  manage_ticket_routing_rules: { owner: 'input', actions: ['create'] },
  manage_ticket_checklist: { owner: 'input', actions: ['save_as_template'] },
  manage_ai_agent_schedules: { owner: 'input', actions: ['create'] },
  manage_tenant_variables: { owner: 'input', actions: ['create'] },
  manage_topology_templates: { owner: 'input', actions: ['create_template'] },
  manage_ticket_checklist_templates: { owner: 'data', actions: ['create'] },
  manage_ticket_forms: { owner: 'data', actions: ['create'] },
  manage_monitor_definitions: { owner: 'definition', actions: ['create'] },
};

function reachesWholePartner(toolName: string, input: Record<string, unknown>): boolean {
  if (toolName === 'delete_tenant') return true;
  const entry = Object.hasOwn(PARTNER_WIDE_ACTIONS, toolName) ? PARTNER_WIDE_ACTIONS[toolName] : undefined;
  if (!entry || typeof input.action !== 'string' || !entry.actions.includes(input.action)) return false;
  const holder = entry.owner === 'input' ? input : input[entry.owner];
  return typeof holder === 'object' && holder !== null && (holder as Record<string, unknown>).ownerScope === 'partner';
}

/**
 * The one reason to show, or null when nothing specific applies: the card then
 * says nothing rather than something generic. The first match wins, in this
 * order:
 *
 *   standing_instruction  the person's own remembered rule covers a device in the call
 *   chat_paused           the call would run without a card if the chat were not paused
 *   pause_unknown         the same, but the stored pause could not be read
 *   outside_plan          a Tier-2 call while an approved plan runs, and not its next step
 *   many_devices          the call names two or more different devices
 *   all_customers         the thing it changes belongs to, or is, the whole partner
 *   runs_as_admin         a script that runs as SYSTEM or elevated
 *   (the kind of action)  ACTION_CLASSES and classFromInput, at most one per call
 *   needs_approver        a four-eyes action with nothing more specific known
 */
export function approvalAskReason(f: ApprovalAskFacts): AiApprovalAskReason | null {
  if (f.standingConflict) return { code: 'standing_instruction' };
  // A call that asks in any chat does not ask because of the pause.
  if (f.pause !== 'none' && f.skipsCardUnpaused) return { code: f.pause === 'paused' ? 'chat_paused' : 'pause_unknown' };
  if (f.outsidePlan && f.tier === 2) return { code: 'outside_plan' };
  if (!f.customTool && !f.readOnly) {
    if (f.deviceCount > 1) return { code: 'many_devices', count: f.deviceCount };
    if (reachesWholePartner(f.toolName, f.input)) return { code: 'all_customers' };
    if (f.runAs === 'system' || f.runAs === 'elevated') return { code: 'runs_as_admin' };
    const kind = actionClass(f);
    if (kind) return { code: kind };
  }
  return f.approvalScope === 'four_eyes' ? { code: 'needs_approver' } : null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * How many different devices a call names in its declared device arguments
 * (`AiTool.deviceArgs`). An indicator sweep names none; it carries the device
 * limit the server holds the approved sweep to. An incident only records the
 * devices it lists, so it reaches none.
 */
export function targetDeviceCount(toolName: string, input: Record<string, unknown>, deviceArgs: readonly string[]): number {
  if (toolName === 'ioc_hunt') {
    const limit = input.expectedDeviceCount;
    return input.action === IOC_HUNT_RUN_ACTION && typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ? limit : 0;
  }
  if (toolName === 'create_incident') return 0;
  const ids = new Set<string>();
  for (const arg of deviceArgs) {
    const value = input[arg];
    for (const id of Array.isArray(value) ? value : [value]) {
      if (typeof id === 'string' && UUID.test(id)) ids.add(id.toLowerCase());
    }
  }
  return ids.size;
}
