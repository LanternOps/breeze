/**
 * Tool-vs-route permission parity, asserted against role grants.
 *
 * Principle: a tool must require EXACTLY what its equivalent HTTP route
 * requires — never less. These cases are the ones the 2026-09-17 AI tool
 * SITE/ROLE audit (§2.4, §2.5) found weaker than their route, two of them
 * exploitable by a role that ships in `db/seed.ts`.
 *
 * Static and DB-free: `requiredPermissionsForTool` is the same resolution
 * `checkToolPermission` performs, and `permissionGrantMatches` is the same
 * comparison `hasPermission` performs, so evaluating the former against a
 * grant list reproduces the real decision without a database.
 */
import { describe, it, expect } from 'vitest';
import { requiredPermissionsForTool } from './aiGuardrails';
import { permissionGrantMatches } from './permissionMatching';
import { SYSTEM_ROLES } from '../db/seed';

function grantsOf(roleName: string): { resource: string; action: string }[] {
  const role = SYSTEM_ROLES.find((r) => r.name === roleName);
  if (!role) throw new Error(`seeded role "${roleName}" not found`);
  return role.permissions.map((p) => {
    const [resource, action] = p.split(':');
    return { resource: resource!, action: action! };
  });
}

function parseGrants(specs: string[]): { resource: string; action: string }[] {
  return specs.map((p) => {
    const [resource, action] = p.split(':');
    return { resource: resource!, action: action! };
  });
}

/** Mirrors checkToolPermission: resolve requirements, then require ALL of them. */
function allows(
  grants: { resource: string; action: string }[],
  tool: string,
  input: Record<string, unknown> = {},
): boolean {
  const required = requiredPermissionsForTool(tool, input);
  // null = no mapping = nobody is eligible (fail closed).
  if (!required) return false;
  return required.every((req) => grants.some((g) => permissionGrantMatches(g, req.resource, req.action)));
}

const ORG_TECHNICIAN = grantsOf('Org Technician');

describe('seeded Org Technician is not the ceiling for backup/vault/report tools', () => {
  // The seeded grants this whole suite turns on. If seed.ts changes these, the
  // exploitability claims below change with it — pin them.
  it('holds devices:* and reports:read|write but no organizations:*, backup:* or reports:export', () => {
    const flat = ORG_TECHNICIAN.map((g) => `${g.resource}:${g.action}`);
    expect(flat).toContain('devices:execute');
    expect(flat).toContain('reports:write');
    expect(flat).toContain('remote:access');
    expect(flat).not.toContain('reports:export');
    expect(flat.some((g) => g.startsWith('organizations:'))).toBe(false);
    expect(flat.some((g) => g.startsWith('backup:'))).toBe(false);
  });

  // §2.5 — generate_report `generate` needs reports:write (routes/reports/runs.ts) and reports:export.
  it('cannot run generate_report `generate` (it also requires reports:export)', () => {
    expect(allows(ORG_TECHNICIAN, 'generate_report', { action: 'generate' })).toBe(false);
  });
  it('cannot read generate_report `data` (routes/reports/data.ts requires reports:export)', () => {
    expect(allows(ORG_TECHNICIAN, 'generate_report', { action: 'data' })).toBe(false);
    expect(allows(parseGrants(['reports:read', 'reports:export']), 'generate_report', { action: 'data' })).toBe(true);
  });
  it('can still run the report read actions it legitimately holds', () => {
    expect(allows(ORG_TECHNICIAN, 'generate_report', { action: 'list' })).toBe(true);
    expect(allows(ORG_TECHNICIAN, 'generate_report', { action: 'download' })).toBe(true);
  });
  it('a role holding reports:export may generate', () => {
    expect(allows(parseGrants(['reports:read', 'reports:write', 'reports:export']), 'generate_report', { action: 'generate' })).toBe(true);
    // The route of a saved report requires reports:write (#15334).
    expect(allows(parseGrants(['reports:read', 'reports:export']), 'generate_report', { action: 'generate' })).toBe(false);
  });

  // §2.5 — vault cluster vs routes/backup/vault.ts:100/371 (ORGS_READ) and 135/186/231 (ORGS_WRITE).
  it.each(['query_vaults', 'get_vault_status'])('cannot read %s (route requires organizations:read)', (tool) => {
    expect(allows(ORG_TECHNICIAN, tool)).toBe(false);
  });
  it('cannot run configure_vault (route requires organizations:write) — this one WRITES', () => {
    expect(allows(ORG_TECHNICIAN, 'configure_vault')).toBe(false);
  });
  it('a role holding organizations:read may read vaults; organizations:write is needed to configure', () => {
    const reader = parseGrants(['organizations:read']);
    expect(allows(reader, 'query_vaults')).toBe(true);
    expect(allows(reader, 'get_vault_status')).toBe(true);
    expect(allows(reader, 'configure_vault')).toBe(false);
    expect(allows(parseGrants(['organizations:write']), 'configure_vault')).toBe(true);
  });

  // query_backups is a per-action map — list_jobs mirrors
  // routes/backup/jobs.ts:61 (organizations:read), list_configs mirrors
  // routes/backup/configs.ts:232 (backup:read, a permission Org Technician
  // also lacks).
  it('query_backups list_jobs is denied to Org Technician and allowed only with organizations:read', () => {
    expect(allows(ORG_TECHNICIAN, 'query_backups', { action: 'list_jobs' })).toBe(false);
    expect(allows(parseGrants(['organizations:read']), 'query_backups', { action: 'list_jobs' })).toBe(true);
  });
  it.each(['list_seed_series', 'list_seed_outstanding'])('query_backups %s requires backup:read', action => {
    expect(allows(parseGrants(['organizations:read']), 'query_backups', { action })).toBe(false);
    expect(allows(parseGrants(['backup:read']), 'query_backups', { action })).toBe(true);
  });

  it('query_backups list_configs is denied to Org Technician and allowed only with backup:read', () => {
    expect(allows(ORG_TECHNICIAN, 'query_backups', { action: 'list_configs' })).toBe(false);
    expect(allows(parseGrants(['backup:read']), 'query_backups', { action: 'list_configs' })).toBe(true);
  });

  // §2.5 — backup / hyperv / mssql reads.
  it.each([
    // tool, the route's permission, route evidence
    ['browse_snapshots', 'backup:read'], // routes/backup/snapshots.ts:273
    ['get_vm_restore_estimate', 'backup:read'], // routes/backup/vmrestore.ts:501
    ['query_hyperv_vms', 'organizations:read'], // routes/backup/hyperv.ts:52
    ['get_hyperv_vm_details', 'organizations:read'], // routes/backup/hyperv.ts:94
    ['query_mssql_instances', 'organizations:read'], // routes/backup/mssql.ts:67
    ['get_mssql_backup_status', 'organizations:read'], // routes/backup/mssql.ts:94
  ])('%s is denied to Org Technician and allowed only with %s', (tool, grant) => {
    expect(allows(ORG_TECHNICIAN, tool)).toBe(false);
    expect(allows(parseGrants([grant]), tool)).toBe(true);
  });
});

describe('remote-access tools carry the remote:access gate their router applies', () => {
  // routes/remote/index.ts:16 — `remoteRoutes.use('*', requirePermission(REMOTE_ACCESS…), requireMfa())`
  // applies to every child router, including sessions.ts.
  it.each(['create_remote_session', 'list_remote_sessions', 'computer_control'])(
    '%s is denied to a role with device grants but no remote:access',
    (tool) => {
      expect(allows(parseGrants(['devices:read', 'devices:write', 'devices:execute']), tool)).toBe(false);
    },
  );
  it('the seeded Org Technician, which does hold remote:access, keeps working', () => {
    expect(allows(ORG_TECHNICIAN, 'create_remote_session')).toBe(true);
    expect(allows(ORG_TECHNICIAN, 'list_remote_sessions')).toBe(true);
    expect(allows(ORG_TECHNICIAN, 'computer_control')).toBe(true);
  });
  it('remote:access alone is not enough — the device-side grant is still required', () => {
    expect(allows(parseGrants(['remote:access']), 'create_remote_session')).toBe(false);
    expect(allows(parseGrants(['remote:access']), 'list_remote_sessions')).toBe(false);
  });
});

describe('manage_tickets move_org requires BOTH permissions its route requires', () => {
  // routes/tickets/moveOrg.ts:21-23 — tickets:write AND organizations:write.
  it('a tickets:write role without organizations:write is denied', () => {
    expect(allows(parseGrants(['tickets:read', 'tickets:write', 'tickets:manage']), 'manage_tickets', { action: 'move_org' })).toBe(false);
  });
  it('a role holding both is allowed', () => {
    expect(allows(parseGrants(['tickets:write', 'organizations:write']), 'manage_tickets', { action: 'move_org' })).toBe(true);
  });
  it('the extra permission does not leak onto the other manage_tickets actions', () => {
    expect(allows(parseGrants(['tickets:write']), 'manage_tickets', { action: 'comment' })).toBe(true);
  });
});

describe('registry_operations reads are agent executions, not device reads (§2.4, privileged-read precedent)', () => {
  // routes/devices/commands.ts:49 — DEVICES_EXECUTE + requireMfa(); the handler
  // dispatches a real agent command via aiExecuteCommand.
  it.each(['read_key', 'get_value'])('%s is denied to a devices:read-only role', (action) => {
    expect(allows(parseGrants(['devices:read', 'devices:write']), 'registry_operations', { action })).toBe(false);
    expect(allows(grantsOf('Org Viewer'), 'registry_operations', { action })).toBe(false);
  });
  it.each(['read_key', 'get_value'])('%s is allowed with devices:execute', (action) => {
    expect(allows(parseGrants(['devices:execute']), 'registry_operations', { action })).toBe(true);
  });
  it('matches the privileged-read treatment of file_operations list/read exactly', () => {
    const readOnly = parseGrants(['devices:read', 'devices:write']);
    expect(allows(readOnly, 'file_operations', { action: 'list' })).toBe(false);
    expect(allows(readOnly, 'file_operations', { action: 'read' })).toBe(false);
    expect(allows(readOnly, 'registry_operations', { action: 'read_key' })).toBe(false);
  });
});

describe('file_operations write/rename/mkdir require scripts:execute, like file upload/move/mkdir', () => {
  // routes/systemTools/fileBrowser.ts requireScriptsExecute.
  it.each(['write', 'rename', 'mkdir'])('%s is denied to devices:execute without scripts:execute', (action) => {
    expect(allows(parseGrants(['devices:read', 'devices:execute']), 'file_operations', { action })).toBe(false);
  });
  it.each(['write', 'rename', 'mkdir'])('%s is allowed with devices:execute + scripts:execute', (action) => {
    expect(allows(parseGrants(['devices:execute', 'scripts:execute']), 'file_operations', { action })).toBe(true);
  });
  it.each(['write', 'rename', 'mkdir'])('%s stays allowed to every seeded role that already held it', (action) => {
    expect(allows(ORG_TECHNICIAN, 'file_operations', { action })).toBe(true);
    expect(allows(grantsOf('Partner Technician'), 'file_operations', { action })).toBe(true);
    expect(allows(grantsOf('Org Admin'), 'file_operations', { action })).toBe(true);
  });
  it.each(['list', 'read', 'delete'])('%s is not raised to scripts:execute', (action) => {
    expect(allows(parseGrants(['devices:execute']), 'file_operations', { action })).toBe(true);
  });
});

describe('registry_operations set_value/create_key/delete_key require scripts:execute, like the registry write routes', () => {
  // routes/systemTools/registry.ts requireScriptsExecute.
  const WRITES = ['set_value', 'create_key', 'delete_key'];
  it.each(WRITES)('%s is denied to devices:execute without scripts:execute', (action) => {
    expect(allows(parseGrants(['devices:read', 'devices:execute']), 'registry_operations', { action })).toBe(false);
  });
  it.each(WRITES)('%s is allowed with devices:execute + scripts:execute', (action) => {
    expect(allows(parseGrants(['devices:execute', 'scripts:execute']), 'registry_operations', { action })).toBe(true);
  });
  it.each(WRITES)('%s is allowed to every seeded role that runs scripts', (action) => {
    expect(allows(ORG_TECHNICIAN, 'registry_operations', { action })).toBe(true);
    expect(allows(grantsOf('Partner Technician'), 'registry_operations', { action })).toBe(true);
    expect(allows(grantsOf('Org Admin'), 'registry_operations', { action })).toBe(true);
  });
  it.each(['read_key', 'get_value'])('%s is not raised to scripts:execute', (action) => {
    expect(allows(parseGrants(['devices:execute']), 'registry_operations', { action })).toBe(true);
  });
});

describe('live device inspection requires devices:execute, like every /system-tools route', () => {
  // routes/systemTools/index.ts gates every method on DEVICES_EXECUTE: each of
  // these actions dispatches a live command to the agent. Cached inventory
  // reads stay on devices:read.
  const LIVE_READS: ReadonlyArray<readonly [string, string]> = [
    ['manage_processes', 'list'],
    ['manage_scheduled_tasks', 'list'],
    ['manage_services', 'list'],
    ['file_operations', 'list'],
    ['file_operations', 'read'],
    ['registry_operations', 'read_key'],
    ['registry_operations', 'get_value'],
  ];

  it.each(LIVE_READS)('%s.%s is denied to the seeded viewer roles', (tool, action) => {
    expect(allows(grantsOf('Org Viewer'), tool, { action })).toBe(false);
    expect(allows(grantsOf('Partner Viewer'), tool, { action })).toBe(false);
    expect(allows(parseGrants(['devices:read', 'devices:write']), tool, { action })).toBe(false);
  });

  it.each(LIVE_READS)('%s.%s is allowed to the seeded technician roles', (tool, action) => {
    expect(allows(ORG_TECHNICIAN, tool, { action })).toBe(true);
    expect(allows(grantsOf('Partner Technician'), tool, { action })).toBe(true);
    expect(allows(parseGrants(['devices:execute']), tool, { action })).toBe(true);
  });

  it('the viewer roles keep cached device reads', () => {
    for (const role of ['Org Viewer', 'Partner Viewer']) {
      expect(allows(grantsOf(role), 'query_devices')).toBe(true);
      expect(allows(grantsOf(role), 'get_device_details')).toBe(true);
    }
  });
});

describe('live device reads outside /system-tools require devices:execute, like their routes', () => {
  // Each input below dispatches a live command to the agent, the same command
  // its REST route sends, and each of those routes requires DEVICES_EXECUTE:
  //   system_cleanup list          → POST /devices/:id/filesystem/system-cleanup/list
  //   analyze_disk_usage refresh   → POST /devices/:id/filesystem/scan
  //   analyze_boot_performance
  //     triggerCollection          → POST /devices/:id/collect-boot-metrics
  const LIVE: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ['system_cleanup', { action: 'list' }],
    ['analyze_disk_usage', { refresh: true }],
    ['analyze_boot_performance', { triggerCollection: true }],
  ];
  // The same tools reading stored data: the matching GET routes are devices:read.
  const STORED: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ['system_cleanup', { action: 'status' }],
    ['analyze_disk_usage', {}],
    ['analyze_disk_usage', { refresh: false }],
    ['analyze_boot_performance', {}],
    ['analyze_boot_performance', { triggerCollection: false }],
  ];

  it.each(LIVE)('%s %j is denied to the seeded viewer roles', (tool, input) => {
    expect(allows(grantsOf('Org Viewer'), tool, input)).toBe(false);
    expect(allows(grantsOf('Partner Viewer'), tool, input)).toBe(false);
    expect(allows(parseGrants(['devices:read', 'devices:write']), tool, input)).toBe(false);
  });

  it.each(LIVE)('%s %j is allowed to the seeded technician roles', (tool, input) => {
    expect(allows(ORG_TECHNICIAN, tool, input)).toBe(true);
    expect(allows(grantsOf('Partner Technician'), tool, input)).toBe(true);
    expect(allows(parseGrants(['devices:execute']), tool, input)).toBe(true);
  });

  it.each(STORED)('%s %j stays readable by the seeded viewer roles', (tool, input) => {
    expect(allows(grantsOf('Org Viewer'), tool, input)).toBe(true);
    expect(allows(grantsOf('Partner Viewer'), tool, input)).toBe(true);
  });
});

// These four tools require the same permission as the HTTP route they mirror.
// Each pair below is asserted in BOTH directions: the previous tool grant
// alone is refused, and the route's grant is allowed.
describe('manage_quotes decline requires quotes:accept, like routes/quotes/lifecycle.ts decline-on-behalf', () => {
  it('a role with quotes:write but not quotes:accept loses AI decline', () => {
    expect(allows(parseGrants(['quotes:write']), 'manage_quotes', { action: 'decline' })).toBe(false);
  });
  it('a role with quotes:accept is allowed', () => {
    expect(allows(parseGrants(['quotes:accept']), 'manage_quotes', { action: 'decline' })).toBe(true);
  });
});

describe('manage_quotes create_pay_link requires invoices:send (+ quotes:read), like POST /invoices/:id/pay-link', () => {
  it('quotes:write without invoices:send loses AI quote pay links', () => {
    expect(allows(parseGrants(['quotes:write']), 'manage_quotes', { action: 'create_pay_link' })).toBe(false);
  });
  it('invoices:send alone is not enough — quotes:read is also required (an extra, not the route grant itself)', () => {
    expect(allows(parseGrants(['invoices:send']), 'manage_quotes', { action: 'create_pay_link' })).toBe(false);
  });
  it('invoices:send + quotes:read is allowed', () => {
    expect(allows(parseGrants(['invoices:send', 'quotes:read']), 'manage_quotes', { action: 'create_pay_link' })).toBe(true);
  });
});

describe('manage_dns_policy requires organizations:write, like PATCH /dns-security/policies/:id/domains', () => {
  it.each(['add_block', 'remove_block', 'add_allow', 'remove_allow'])('the seeded Org Technician cannot %s', (action) => {
    expect(allows(ORG_TECHNICIAN, 'manage_dns_policy', { action })).toBe(false);
  });
  it('a role with organizations:write is allowed', () => {
    expect(allows(parseGrants(['organizations:write']), 'manage_dns_policy', { action: 'add_block' })).toBe(true);
  });
});

describe('manage_invoices create_pay_link requires invoices:send, like POST /invoices/:id/pay-link', () => {
  it('invoices:write alone is refused', () => {
    expect(allows(parseGrants(['invoices:write']), 'manage_invoices', { action: 'create_pay_link' })).toBe(false);
  });
  it('invoices:send is allowed', () => {
    expect(allows(parseGrants(['invoices:send']), 'manage_invoices', { action: 'create_pay_link' })).toBe(true);
  });
});

describe('disk_cleanup preview requires devices:execute, like POST /devices/:id/filesystem/cleanup-preview', () => {
  it('devices:read alone is refused', () => {
    expect(allows(parseGrants(['devices:read']), 'disk_cleanup', { action: 'preview' })).toBe(false);
  });
  it('the seeded Org Technician keeps the preview', () => {
    expect(allows(ORG_TECHNICIAN, 'disk_cleanup', { action: 'preview' })).toBe(true);
  });
});

describe('send_deployment_invites requires organizations:write, like POST /enrollment-keys/:id/installer-link', () => {
  it('devices:write alone is refused', () => {
    expect(allows(parseGrants(['devices:write']), 'send_deployment_invites', {})).toBe(false);
  });
  it('organizations:write is allowed', () => {
    expect(allows(parseGrants(['organizations:write']), 'send_deployment_invites', {})).toBe(true);
  });
});

describe('manage_billing_catalog archive_item requires catalog:delete, like POST /catalog/items/:id/archive', () => {
  it('catalog:write without catalog:delete loses AI archive', () => {
    expect(allows(parseGrants(['catalog:write']), 'manage_billing_catalog', { action: 'archive_item' })).toBe(false);
  });
  it('catalog:delete is allowed', () => {
    expect(allows(parseGrants(['catalog:delete']), 'manage_billing_catalog', { action: 'archive_item' })).toBe(true);
  });
});

describe('manage_billing_catalog set_price/remove_price require catalog:write, like PUT/DELETE /catalog/items/:id/prices/:currencyCode (W02-D5, #6756)', () => {
  it.each(['set_price', 'remove_price'])('%s: catalog:read alone is refused', (action) => {
    expect(allows(parseGrants(['catalog:read']), 'manage_billing_catalog', { action })).toBe(false);
  });
  it.each(['set_price', 'remove_price'])('%s: catalog:write is allowed (was unmapped: nobody could call it)', (action) => {
    expect(allows(parseGrants(['catalog:write']), 'manage_billing_catalog', { action })).toBe(true);
  });
});

describe('query_webhooks requires webhooks:read, like GET /webhooks', () => {
  it('organizations:read without webhooks:read loses the AI webhook read', () => {
    expect(allows(parseGrants(['organizations:read']), 'query_webhooks')).toBe(false);
    expect(allows(parseGrants(['organizations:read']), 'query_webhooks', { includeDeliveries: true })).toBe(false);
  });
  it('webhooks:read is allowed', () => {
    expect(allows(parseGrants(['webhooks:read']), 'query_webhooks', { includeDeliveries: true })).toBe(true);
  });
});

describe('test_webhook requires organizations:write, like POST /webhooks/:id/test', () => {
  it('devices:write without organizations:write loses the AI webhook test', () => {
    expect(allows(parseGrants(['devices:write']), 'test_webhook')).toBe(false);
  });
  it('organizations:write is allowed', () => {
    expect(allows(parseGrants(['organizations:write']), 'test_webhook')).toBe(true);
  });
});

// Full-control W04 (#6758): four permission corrections, each asserted in both
// directions (the previous tool grant alone is refused; the route's grant works).
describe('create_incident requires alerts:write, like POST /incidents (routes/incidents.ts requireIncidentWrite)', () => {
  it('organizations:write without alerts:write loses AI incident creation', () => {
    expect(allows(parseGrants(['organizations:write']), 'create_incident')).toBe(false);
  });
  it('alerts:write is allowed', () => {
    expect(allows(parseGrants(['alerts:write']), 'create_incident')).toBe(true);
  });
});

describe('trigger_agent_restart requires devices:recover_agent, like POST /devices/:id/agent-recovery', () => {
  it('devices:execute without devices:recover_agent loses the AI agent restart', () => {
    expect(allows(parseGrants(['devices:execute']), 'trigger_agent_restart')).toBe(false);
  });
  it('devices:recover_agent is allowed', () => {
    expect(allows(parseGrants(['devices:recover_agent']), 'trigger_agent_restart')).toBe(true);
  });
});

describe('remediate_sensitive_data accept_risk/false_positive/mark_remediated require devices:execute, like POST /sensitive-data/remediate', () => {
  it.each(['accept_risk', 'false_positive', 'mark_remediated'])('%s: devices:write alone is refused', (action) => {
    expect(allows(parseGrants(['devices:write']), 'remediate_sensitive_data', { action })).toBe(false);
  });
  it.each(['accept_risk', 'false_positive', 'mark_remediated'])('%s: devices:execute is allowed', (action) => {
    expect(allows(parseGrants(['devices:execute']), 'remediate_sensitive_data', { action })).toBe(true);
  });
});

describe('execute_containment requires devices:execute AND alerts:write (tool-only extra: it also mutates incident state)', () => {
  it('devices:execute alone is refused', () => {
    expect(allows(parseGrants(['devices:execute']), 'execute_containment')).toBe(false);
  });
  it('alerts:write alone is refused', () => {
    expect(allows(parseGrants(['alerts:write']), 'execute_containment')).toBe(false);
  });
  it('both together are allowed', () => {
    expect(allows(parseGrants(['devices:execute', 'alerts:write']), 'execute_containment')).toBe(true);
  });
});
