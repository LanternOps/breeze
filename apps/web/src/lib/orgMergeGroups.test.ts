import { describe, expect, it } from 'vitest';
import en from '@/locales/en/settings.json';
import { groupMergeTables, MERGE_GROUPS, mergeGroupOf } from './orgMergeGroups';

describe('groupMergeTables', () => {
  it('adds up the records of tables that belong together, in one fixed order', () => {
    expect(
      groupMergeTables([
        { table: 'alerts', loserRows: 4, wouldDrop: 1 },
        { table: 'device_disks', loserRows: 7, wouldDrop: 0 },
        { table: 'devices', loserRows: 5, wouldDrop: 2 },
      ]),
    ).toEqual([
      { group: 'devices', records: 12, notKept: 2 },
      { group: 'monitoring', records: 4, notKept: 1 },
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
    ['audit_baselines', 'security'],
    ['ai_agent_runs', 'ai'],
    ['m365_users', 'integrations'],
    ['psa_ticket_mappings', 'integrations'],
  ])('%s belongs to %s', (table, group) => {
    expect(mergeGroupOf(table)).toBe(group);
  });

  it('counts a table it does not know as other records, and never names it', () => {
    expect(groupMergeTables([{ table: 'zz_new_thing', loserRows: 3, wouldDrop: 0 }])).toEqual([
      { group: 'other', records: 3, notKept: 0 },
    ]);
  });

  it('has words for every group', () => {
    const words = en.organizationsPage.merge.groups as Record<string, string>;
    expect(Object.keys(words).sort()).toEqual([...MERGE_GROUPS].sort());
  });
});
