import { describe, expect, it, vi } from 'vitest';

// Contract: every four-eyes action states who its second person is. An action that is new, or
// newly four-eyes, fails here until it is one of:
//  1. partner-wide (`PARTNER_WIDE_EFFECT_ACTIONS`): partner staff with every organization;
//  2. the partner's side of one organization's business (`isPartnerSideAction`): partner staff
//     who reach that organization;
//  3. ORG_MAY_DECIDE below, with the reason the organization's own approvers may decide it. Its
//     handler is then run as an organization login and must not answer that it needs a partner.
// Not covered: a tool nobody classified (four-eyes by default) and the fleet step of a flow, both
// bound to the one organization they are filed in, so its own approvers may decide them.
// 1 and 2 are also released on the partner axis, or the approval is spent on a refusal.

// Every read answers with one row of the organization the login is in, so a handler gets past
// "not found" to its own scope checks; every write throws.
const stub = vi.hoisted(() => {
  const ID = '11111111-1111-4111-8111-111111111111';
  const row = {
    id: ID, orgId: ID, partnerId: ID, siteId: ID, deviceId: ID, userId: ID, requesterId: ID, status: 'active', name: 'n', type: 'customer', osType: 'windows',
    organization: { id: ID, partnerId: ID }, device: { id: ID, orgId: ID, siteId: ID }, ticket: { id: ID, orgId: ID, partnerId: ID },
  };
  const read = (): unknown => {
    const rows = [row];
    const query: unknown = new Proxy({}, {
      get: (_t, key) => (key === 'then' ? (done: (value: unknown) => unknown) => Promise.resolve(rows).then(done) : typeof key === 'symbol' ? undefined : () => query),
    });
    return query;
  };
  const write = () => { throw new Error('STUB_WRITE'); };
  const tables = new Proxy({}, { get: () => ({ findFirst: async () => row, findMany: async () => [row] }) });
  return { ID, db: { select: read, selectDistinct: read, execute: write, insert: write, update: write, delete: write, transaction: write, query: tables } };
});
vi.mock('../../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db')>();
  const pass = async (...args: unknown[]) => (args.at(-1) as () => unknown)();
  return { ...actual, db: stub.db, withDbAccessContext: pass, withSystemDbAccessContext: pass, withDbTransaction: async (fn: (tx: unknown) => unknown) => fn(stub.db), runOutsideDbContext: <T,>(fn: () => T): T => fn() };
});
vi.mock('../redis', () => ({ getRedis: () => null, getRedisConnection: () => null }));

import type { AuthContext } from '../../middleware/auth';
import { aiTools } from '../aiTools';
import { TIER3_FOUR_EYES_ACTIONS, TIER3_FOUR_EYES_TOOLS, TIER3_INPUT_AWARE_TOOLS, resolveApprovalScope } from '../aiGuardrails';
import { IOC_HUNT_RUN_ACTION } from '../iocHuntActions';
import { releaseActionTakesPartnerAxis } from './partnerAxisReleaseActions';
import { isPartnerSideAction, mayHavePartnerWideEffect, statedAudience } from './partnerWideEffect';

const ITS_OWN_SYSTEMS = 'acts on the organization\'s own devices, backups or security tools';
const ITS_OWN_PEOPLE = 'acts on the organization\'s own Microsoft 365 or Google accounts';
const ITS_OWN_MEMORY = 'memory of one organization, which its own users may manage';
const ITS_OWN_AGENT = 'gives an agent authority inside one organization, under the site ceiling';
/** A new name here needs the handler read for what it does with an organization login. */
const PROBE_IS_SILENT = [
  'manage_fleet_designs:apply', 'manage_fleet_designs:rollback', 'manage_hyperv_checkpoints:delete', 'manage_hyperv_checkpoints:apply',
  'restore_snapshot', 'restore_c2c_items', 'request_elevation', `ioc_hunt:${IOC_HUNT_RUN_ACTION}`,
];
const all = (reason: string, ...names: string[]) => Object.fromEntries(names.map((name) => [name, reason]));

const ORG_MAY_DECIDE: Readonly<Record<string, string>> = {
  ...all('changes how one organization\'s own fleet is set up', 'manage_fleet_designs:apply', 'manage_fleet_designs:rollback'),
  ...all(ITS_OWN_AGENT, 'manage_ai_agents', 'manage_ai_agents:authorize_supervised_key'),
  ...all(ITS_OWN_SYSTEMS,
    'manage_hyperv_checkpoints:delete', 'manage_hyperv_checkpoints:apply', 'manage_patches:rollback', 's1_threat_action', 's1_threat_action:rollback',
    'edr_endpoint_action', 'edr_endpoint_action:unisolate', 'release_containment', 'restore_snapshot', 'restore_as_vm', 'instant_boot_vm',
    'restore_mssql_database', 'restore_hyperv_vm', 'restore_c2c_items', 'execute_dr_plan', 'computer_control', 'create_remote_session', 'request_elevation',
    // Four-eyes by input content.
    's1_isolate_device', `ioc_hunt:${IOC_HUNT_RUN_ACTION}`, 'run_script'),
  ...all(ITS_OWN_PEOPLE,
    'm365_disable_user', 'm365_reset_password', 'm365_revoke_sessions', 'm365_remove_license', 'm365_assign_license', 'm365_remove_from_group',
    'm365_add_to_group', 'm365_retire_intune_device', 'm365_create_user', 'm365_set_auto_reply',
    'google_reset_password', 'google_reset_2sv', 'google_set_forwarding', 'google_disable_forwarding', 'google_add_mail_delegate',
    'google_remove_mail_delegate', 'google_suspend_user', 'google_offboard_user', 'google_wipe_mobile_device', 'google_account_wipe_mobile_device',
    'google_restore_user', 'google_signout', 'google_set_vacation', 'google_update_user', 'google_share_calendar', 'google_move_ou',
    'google_rename_user', 'google_add_to_group', 'google_remove_from_group', 'google_assign_license', 'google_remove_license'),
  ...all(ITS_OWN_MEMORY, 'confirm_memory', 'retract_memory'),
  operator_plan: 'a plan of device and account steps inside one organization',
};

type Entry = { tool: string; action?: string; input?: Record<string, unknown> };
/** Four-eyes by input content (`resolveApprovalScope`), each with an input that makes it so. */
const BY_INPUT: Entry[] = [
  { tool: 'manage_organizations', action: 'update_org', input: { status: 'suspended' } },
  { tool: 'manage_compliance_policies', action: 'deactivate', input: { ownerScope: 'partner' } },
  { tool: 'manage_security_policies', action: 'create', input: { ownerScope: 'partner' } },
  { tool: 's1_isolate_device', input: { isolate: false } },
  { tool: 'ioc_hunt', action: IOC_HUNT_RUN_ACTION, input: {} },
  { tool: 'run_script', input: { proposalId: 'p' } },
];
const fourEyes: Entry[] = [
  ...Object.entries(TIER3_FOUR_EYES_ACTIONS).flatMap(([tool, actions]) => actions.map((action) => ({ tool, action }))),
  ...[...TIER3_FOUR_EYES_TOOLS].map((tool) => ({ tool })),
  ...BY_INPUT,
];
const key = ({ tool, action }: Entry) => (action ? `${tool}:${action}` : tool);
const partnerDecides = ({ tool, action }: Entry) => mayHavePartnerWideEffect(tool, { action }) || isPartnerSideAction(tool, { action });

const { ID } = stub;
const OTHER = '22222222-2222-4222-8222-222222222222';
function fill(schema: any): unknown {
  if (Array.isArray(schema?.enum)) return schema.enum[0];
  if (schema?.type === 'number' || schema?.type === 'integer') return 1;
  if (schema?.type === 'boolean') return true;
  if (schema?.type === 'array') return [fill(schema.items)];
  return schema?.type === 'object' ? {} : ID;
}
/** An organization login that reaches its own organization only. */
const orgLogin = {
  principal: { kind: 'user_session' }, user: { id: ID, email: 'admin@example.test', name: 'Admin', isPlatformAdmin: false },
  token: { sub: ID, scope: 'organization', mfa: true, roleId: ID }, partnerId: ID, orgId: ID, scope: 'organization', accessibleOrgIds: [ID],
  orgCondition: () => undefined, canAccessOrg: (id: string) => id === ID, canAccessSite: () => true,
} as unknown as AuthContext;
type Probe = 'refused' | 'answered' | 'reached a write' | 'threw' | 'not in the registry';
/** What the handler does for an organization login. Every organization named as a target is another one. */
async function probe({ tool, action, input }: Entry): Promise<{ result: Probe; said: string }> {
  const registered = aiTools.get(tool);
  if (!registered) return { result: 'not in the registry', said: '' };
  const properties = (registered.definition.input_schema as { properties?: Record<string, unknown> }).properties ?? {};
  const args = Object.fromEntries(Object.entries(properties).map(([name, schema]) => [name, /targetOrg/i.test(name) ? OTHER : fill(schema)]));
  try {
    const said = String(await registered.handler({ ...args, ...(action ? { action } : {}), ...input }, orgLogin));
    if (said.includes('STUB_WRITE')) return { result: 'reached a write', said };
    return { result: /PARTNER_SCOPE_REQUIRED|partner[- ]scope|target organization denied/i.test(said) ? 'refused' : 'answered', said };
  } catch (err) {
    const said = String(err);
    return { result: said.includes('STUB_WRITE') ? 'reached a write' : 'threw', said };
  }
}

describe('every four-eyes action states who its second person is', () => {
  it('finds the actions, and each input-aware one really is four-eyes', () => {
    expect(fourEyes.length).toBeGreaterThan(75);
    for (const { tool, action, input } of BY_INPUT) expect(resolveApprovalScope(tool, action, input ?? {}), tool).toBe('four_eyes');
    // collect_evidence is supervised whatever its input.
    expect([...TIER3_INPUT_AWARE_TOOLS].filter((tool) => !fourEyes.some((entry) => entry.tool === tool))).toEqual(['collect_evidence']);
  });

  it('is the partner\'s, or has a stated reason the organization may decide', () => {
    expect(fourEyes.filter((entry) => !partnerDecides(entry) && !(key(entry) in ORG_MAY_DECIDE)).map(key)).toEqual([]);
  });

  it('is not both, and no reason outlives its action', () => {
    expect(fourEyes.filter((entry) => partnerDecides(entry) && key(entry) in ORG_MAY_DECIDE).map(key)).toEqual([]);
    const known = new Set(fourEyes.map(key));
    expect(Object.keys(ORG_MAY_DECIDE).filter((name) => !known.has(name))).toEqual([]);
  });

  it('the probe sees a refusal where there is one', async () => {
    for (const entry of [
      { tool: 'manage_tickets', action: 'move_org' }, { tool: 'manage_invoices', action: 'void' }, { tool: 'manage_contracts', action: 'cancel' },
      { tool: 'manage_quotes', action: 'send' }, { tool: 'manage_organizations', action: 'update_org' },
    ]) expect((await probe(entry)).result, key(entry)).toBe('refused');
  });

  it('an organization that may decide an action may also do it: the handler does not ask for a partner', async () => {
    const results = new Map<string, Probe>();
    const silent: string[] = [];
    for (const entry of fourEyes) {
      if (!(key(entry) in ORG_MAY_DECIDE)) continue;
      const { result, said } = await probe(entry);
      results.set(key(entry), result);
      if (result === 'threw' || /Operation failed|VALIDATION_ERROR|invalid_input/.test(said)) silent.push(key(entry));
    }
    expect([...results].filter(([, result]) => result === 'refused')).toEqual([]);
    // These stop before the probe can tell (input, or a read the stub does not answer): their scope was read by hand.
    expect(silent.sort()).toEqual([...PROBE_IS_SILENT].sort());
    // Chat tools live outside the registry; each acts through one organization's own connection.
    expect([...results].filter(([name, result]) => result === 'not in the registry' && !/^(m365|google)_/.test(name))).toEqual([]);
  });

  it('the money, order, disclosure, organization and move actions are the partner\'s only', () => {
    for (const [tool, action] of [
      ['manage_invoices', 'void'], ['manage_contracts', 'activate'], ['manage_quotes', 'send'], ['manage_pax8_orders', 'submit'],
      ['manage_accounting_sync', 'push'], ['manage_accounting_sync', 'push_bulk'], ['manage_org_portal_settings', 'set_sensitive_access'],
      ['manage_organizations', 'update_org'], ['manage_organizations', 'create_org'], ['manage_tickets', 'move_org'],
    ] as const) expect(statedAudience(tool, { action }), `${tool}:${action}`).not.toBeNull();
    // One organization's own channel stays its own to decide.
    expect(statedAudience('manage_notification_channels', { action: 'delete' })).toBeNull();
  });

  it('a partner-decided action is released on the partner axis', () => {
    // A ticket move is released on the organization axis with reach to both (`actorContext.ts`), which its handler accepts.
    const onOrgAxis = new Set(['manage_tickets:move_org']);
    expect(fourEyes.filter((entry) => partnerDecides(entry) && !onOrgAxis.has(key(entry)) && !releaseActionTakesPartnerAxis(entry.tool, { action: entry.action })).map(key)).toEqual([]);
  });

  it('every named tool and action exists', () => {
    const wrong = fourEyes.filter(({ tool, action }) => {
      const registered = aiTools.get(tool);
      if (!registered) return !/^(m365|google)_/.test(tool);
      const actions = (registered.definition.input_schema as { properties?: { action?: { enum?: string[] } } }).properties?.action?.enum;
      return !!action && !!actions && !actions.includes(action);
    });
    expect(wrong.map(key)).toEqual([]);
  });
});
