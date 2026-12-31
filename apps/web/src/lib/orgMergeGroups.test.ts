import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import en from '@/locales/en/settings.json';
import { groupMergeTables, MERGE_GROUPS, mergeGroupOf } from './orgMergeGroups';

describe('groupMergeTables', () => {
  it('adds up the records of tables that belong together, in one fixed order', () => {
    expect(
      groupMergeTables([
        { table: 'alerts', policy: 'keep-survivor', loserRows: 4, wouldDrop: 1 },
        { table: 'device_disks', policy: 'repoint', loserRows: 7, wouldDrop: 0 },
        { table: 'devices', policy: 'repoint-dedupe', loserRows: 5, wouldDrop: 2 },
      ]),
    ).toEqual([
      { group: 'devices', moves: 12, notKept: 2, stays: 0, deleted: 0 },
      { group: 'monitoring', moves: 4, notKept: 1, stays: 0, deleted: 0 },
    ]);
  });

  // What the server adds to its total, and what it leaves out of it (`getOrgMergePreview`).
  it.each([
    ['repoint', { moves: 5, notKept: 2 }],
    ['keep-survivor', { moves: 5, notKept: 2 }],
    ['repoint-dedupe', { moves: 5, notKept: 2 }],
    ['custom', { moves: 5, notKept: 2 }],
    ['blocks-merge', { moves: 5, notKept: 2 }],
    ['epoch-frozen', { stays: 5 }],
    ['leave-for-erasure', { deleted: 5 }],
  ])('records under the policy %s', (policy, outcome) => {
    expect(groupMergeTables([{ table: 'devices', policy, loserRows: 5, wouldDrop: 2 }])).toEqual([
      { group: 'devices', moves: 0, notKept: 0, stays: 0, deleted: 0, ...outcome },
    ]);
  });

  it.each([
    ['sites', 'sites'],
    ['ticket_drafts', 'tickets'],
    ['time_entries', 'tickets'],
    ['service_deliverables', 'tickets'],
    ['service_principals', 'people'],
    ['service_process_check_results', 'monitoring'],
    ['contacts', 'people'],
    ['contracts', 'billing'],
    ['org_payment_methods', 'billing'],
    ['org_documents', 'documents'],
    ['c2c_backup_jobs', 'backups'],
    ['security_threats', 'security'],
    ['software_inventory', 'software'],
    ['device_patches', 'software'],
    ['network_printers', 'network'],
    ['configuration_policies', 'automation'],
    ['audit_logs', 'audit'],
    ['device_ownership_epochs', 'audit'],
    ['agent_rollback_events', 'audit'],
    ['audit_baselines', 'security'],
    ['ai_agent_runs', 'ai'],
    ['m365_users', 'integrations'],
    ['psa_ticket_mappings', 'integrations'],
    ['manual_assets', 'assets'],
    ['asset_checkouts', 'assets'],
    ['tenant_variables', 'settings'],
    ['custom_field_definitions', 'settings'],
    ['saved_filters', 'settings'],
  ])('%s belongs to %s', (table, group) => {
    expect(mergeGroupOf(table)).toBe(group);
  });

  it('counts a table it does not know as other records, and never names it', () => {
    expect(groupMergeTables([{ table: 'zz_new_thing', policy: 'repoint', loserRows: 3, wouldDrop: 0 }])).toEqual([
      { group: 'other', moves: 3, notKept: 0, stays: 0, deleted: 0 },
    ]);
  });

  // Read as text: the registry belongs to the API and cannot be imported here.
  it('puts every table of the merge registry in a group that says what it holds', () => {
    const source = readFileSync(resolve(__dirname, '../../../api/src/services/orgMergeRegistry.ts'), 'utf8');
    const block = (from: string, to: string) => {
      const [start, end] = [source.indexOf(from), source.indexOf(to)];
      expect(start, from).toBeGreaterThan(-1);
      expect(end, to).toBeGreaterThan(start);
      return source.slice(start, end);
    };
    const special = block('const SPECIAL:', 'const REPOINT_TABLES:');
    const repoint = block('const REPOINT_TABLES:', 'export function getOrgMergePolicies');
    const names = [
      ...[...special.matchAll(/^ {2}(\w+): *(?:\{|$)/gm)].map((m) => m[1]!),
      ...[...repoint.matchAll(/^\s*["'](\w+)["'],/gm)].map((m) => m[1]!),
    ];
    // Both lists were really read, in the form they are written in.
    expect(names).toEqual(expect.arrayContaining(['audit_logs', 'pam_actuations', 'devices', 'tickets']));
    expect(names.length).toBeGreaterThan(400);

    // Known, and rare enough that "Other records" is right for them. A new table
    // gets a rule in orgMergeGroups.ts, or a place here.
    const accepted = [
      'account_deletion_requests',
      'event_delivery_receipts',
      'helper_principal_tokens',
      'migration_window_orgs',
      'offline_transition_effects',
      'organizations',
      'partner_enrollment_key_idempotency',
      'plugin_installations',
      'plugin_instances',
      'plugins',
      'provision_credential_handles',
      'restart_bitlocker_event_receipts',
    ];
    expect(names.filter((name) => mergeGroupOf(name) === 'other').sort()).toEqual(accepted);
  });

  // One row of ownership history stands for each device: under Devices the
  // preview would say that as many devices are deleted as there are.
  it('counts no record that is erased as a device', () => {
    const source = readFileSync(resolve(__dirname, '../../../api/src/services/orgMergeRegistry.ts'), 'utf8');
    const erased = [...source.matchAll(/^ {2}(\w+): *\{ *kind: *'leave-for-erasure'/gm)].map((m) => m[1]!);
    expect(erased).toEqual(expect.arrayContaining(['device_ownership_epochs', 'agent_rollback_events', 'audit_logs']));
    expect(erased.filter((name) => mergeGroupOf(name) === 'devices')).toEqual([]);
  });

  it('has words for every group', () => {
    const words = en.organizationsPage.merge.groups as Record<string, string>;
    expect(Object.keys(words).sort()).toEqual([...MERGE_GROUPS].sort());
  });
});
