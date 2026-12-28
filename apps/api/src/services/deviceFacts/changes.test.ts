import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_FACTS } from '@breeze/shared';

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock('../../db', () => ({ db: { execute } }));

import { onedriveProjection } from '../deviceListQuery/projections/onedrive';
import { securityStatusProjection } from '../deviceListQuery/projections/securityStatus';
import { changedFactFields, readFactValues, type FactValues } from './changes';

const DEVICE = '00000000-0000-4000-8000-000000000001';
const SECURITY_KEYS = DEVICE_FACTS.security.fields.map((field) => field.key);

/** The entries that are facts today: a fact may leave the family for its page. */
const pickFacts = (values: Record<string, unknown>): FactValues =>
  Object.fromEntries(SECURITY_KEYS.filter((key) => key in values).map((key) => [key, values[key]]));

/** What a read of the security facts gives for a device without a report. */
const NOT_REPORTED: FactValues = {
  ...Object.fromEntries(SECURITY_KEYS.map((key) => [key, null])),
  'securityStatus.reported': false,
  'securityStatus.recoveryKeyEscrowed': false,
};
const REPORT: FactValues = pickFacts({
  'securityStatus.reported': true,
  'securityStatus.provider': { id: 'bitdefender', name: 'Bitdefender', vendor: 'Bitdefender' },
  'securityStatus.antivirusStatus': 'protected',
  'securityStatus.realTimeProtection': true,
  'securityStatus.firewallEnabled': null,
  'securityStatus.passwordPolicyCompliant': null,
  'securityStatus.threatsDetected': 0,
  'securityStatus.encryptionStatus': 'encrypted',
  'securityStatus.encryptionMethod': 'bitlocker',
  'securityStatus.recoveryKeyEscrowed': false,
  'securityStatus.localAccounts': 0,
  'securityStatus.adminAccounts': null,
});

describe('changedFactFields', () => {
  it('names only the changed facts', () => {
    expect(changedFactFields(REPORT, { ...REPORT, 'securityStatus.firewallEnabled': true, 'securityStatus.threatsDetected': 2 }))
      .toEqual(['securityStatus.firewallEnabled', 'securityStatus.threatsDetected']);
    // A value read as an object counts by its content.
    expect(changedFactFields(REPORT, { ...REPORT, 'securityStatus.provider': { id: 'eset', name: 'ESET', vendor: 'ESET' } }))
      .toEqual(['securityStatus.provider']);
  });

  it('tells unknown, off and zero apart', () => {
    expect(changedFactFields(REPORT, { ...REPORT, 'securityStatus.firewallEnabled': false })).toEqual(['securityStatus.firewallEnabled']);
    expect(changedFactFields(REPORT, { ...REPORT, 'securityStatus.threatsDetected': null })).toEqual(['securityStatus.threatsDetected']);
  });

  it('an unchanged report names none', () => {
    expect(changedFactFields(REPORT, structuredClone(REPORT))).toEqual([]);
    expect(changedFactFields(NOT_REPORTED, structuredClone(NOT_REPORTED))).toEqual([]);
  });

  it('a first report names every fact it brings', () => {
    // An unread value included: the device now matches "is unknown", which it did not without a report.
    // The recovery key does not come from the report, so it is named only when it changed.
    const brought = SECURITY_KEYS.filter((key) => key !== 'securityStatus.recoveryKeyEscrowed');
    expect(changedFactFields(NOT_REPORTED, REPORT)).toEqual(brought);
    expect(changedFactFields(NOT_REPORTED, { ...REPORT, 'securityStatus.recoveryKeyEscrowed': true })).toHaveLength(SECURITY_KEYS.length);
  });

  it('a removed report names every fact it held', () => {
    expect(changedFactFields(REPORT, NOT_REPORTED)).toHaveLength(SECURITY_KEYS.length - 1);
  });

  it('a device that is not there names none', () => {
    expect(changedFactFields({}, {})).toEqual([]);
    expect(changedFactFields(REPORT, {})).toEqual([]);
  });
});

describe('readFactValues', () => {
  beforeEach(() => execute.mockReset());

  it("selects the named values through the projection's own lateral, for one device, under their fact keys", async () => {
    execute.mockResolvedValue([{ fact_values: { reported: true, signedIn: false, driftCount: 2 } }]);
    await expect(readFactValues(onedriveProjection, ['signedIn', 'driftCount'], DEVICE))
      .resolves.toEqual({ 'onedrive.reported': true, 'onedrive.signedIn': false, 'onedrive.driftCount': 2 });

    expect(execute).toHaveBeenCalledTimes(1);
    const dialect = new PgDialect();
    const text = (part: SQL) => dialect.sqlToQuery(part).sql.replace(/\$\d+/g, '$').replace(/\s+/g, ' ');
    const statement = dialect.sqlToQuery(execute.mock.calls[0]![0] as SQL);
    const query = text(execute.mock.calls[0]![0] as SQL);
    expect(query).toContain(text(onedriveProjection.lateral({})));
    expect(query).toContain(`'signedIn', ${text(onedriveProjection.select.signedIn!)}`);
    expect(query).not.toContain('kfmFolders');
    expect(statement.params).toEqual([DEVICE]);
  });

  it('always reads whether the device reported, and once', async () => {
    execute.mockResolvedValue([{ fact_values: { reported: false, firewallEnabled: null } }]);
    await readFactValues(securityStatusProjection, ['reported', 'firewallEnabled'], DEVICE);
    const { sql: query } = new PgDialect().sqlToQuery(execute.mock.calls[0]![0] as SQL);
    expect(query.split("'reported',").length).toBe(2);
  });

  it('answers no value for a device it cannot see', async () => {
    execute.mockResolvedValue([]);
    await expect(readFactValues(onedriveProjection, ['signedIn'], DEVICE)).resolves.toEqual({});
  });

  it('refuses a name the projection does not have, before any read', async () => {
    for (const name of ['onedrive.signedIn', 'signedInUpns', 'constructor']) {
      await expect(readFactValues(onedriveProjection, [name], DEVICE), name).rejects.toThrow(/does not have/);
    }
    expect(execute).not.toHaveBeenCalled();
  });
});
