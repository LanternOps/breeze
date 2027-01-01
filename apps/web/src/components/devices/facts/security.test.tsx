import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { DEVICE_FACTS, DEVICE_LIST_COLUMN_IDS, type DeviceFactsAnswer, type DeviceListSecurityStatusProjection } from '@breeze/shared';

import { i18n } from '../../../lib/i18n';
import type { DeviceRow } from '../../../lib/deviceList/types';
import { SECURITY_FILTER_KEYS, notReportedFixture, securityStatusFixture } from '../../security/securityTestFixtures';
import { summary } from '../list/deviceListTestKit';
import { factFilterFields } from './factRequest';
import { pageFieldOf, pageFieldsOf } from './pageFields';
import { SECURITY_FACT_COLUMNS } from './security';

const t = i18n.getFixedT('en', ['factsSecurity', 'security']) as never;
const columns = SECURITY_FACT_COLUMNS.columns(t);
const column = (id: string) => columns.find((col) => col.id === id)!;

const row = (status: DeviceListSecurityStatusProjection, os = 'windows') =>
  summary(1, { os: os as never, projections: { securityStatus: status } }) as DeviceRow;
const reported = (over: Partial<DeviceListSecurityStatusProjection>, os?: string) => row(securityStatusFixture(over), os);

/** The text of one cell, without the row around it. */
function text(id: string, of: ReturnType<typeof row>): string | null {
  render(<div data-testid="cell">{column(id).cell(of)}</div>);
  const content = screen.getByTestId('cell').textContent;
  cleanup();
  return content;
}

const provider = (id: string, name: string) => ({ provider: { id, name, vendor: 'V' } });
/** Column, the report without its value (null: there is no such report), then values and what they read as. */
const CELLS: Array<[string, Partial<DeviceListSecurityStatusProjection> | null, Array<[Partial<DeviceListSecurityStatusProjection>, string]>]> = [
  ['antivirusProvider', provider('unknown', 'ServerFallbackName'), [[provider('sophos', 'Sophos'), 'Sophos'], [provider('other', 'Other'), 'Other']]],
  ['antivirusStatus', { antivirusStatus: 'unknown' }, [[{ antivirusStatus: 'protected' }, 'Protected'], [{ antivirusStatus: 'unprotected' }, 'Unprotected']]],
  ['antivirusRealTime', { realTimeProtection: null }, [[{ realTimeProtection: true }, 'On'], [{ realTimeProtection: false }, 'Off']]],
  // Stored as 0 when a report has no count.
  ['threatsDetected', null, [[{ threatsDetected: 0 }, 'None reported'], [{ threatsDetected: 3 }, '3']]],
  ['firewallEnabled', { firewallEnabled: null }, [[{ firewallEnabled: true }, 'On'], [{ firewallEnabled: false }, 'Off']]],
  ['encryptionStatus', { encryptionStatus: 'unknown' }, [
    [{ encryptionStatus: 'encrypted' }, 'Encrypted'], [{ encryptionStatus: 'partial' }, 'Partial'], [{ encryptionStatus: 'unencrypted' }, 'Unencrypted'],
  ]],
  ['encryptionMethod', { encryptionMethod: 'unknown' }, [[{ encryptionMethod: 'bitlocker' }, 'BitLocker'], [{ encryptionMethod: 'zfs' }, 'ZFS'], [{ encryptionMethod: 'none' }, 'None']]],
  ['recoveryKeyEscrowed', null, [
    [{ recoveryKeyEscrowed: true }, 'Escrowed'],
    [{ recoveryKeyEscrowed: false, encryptionStatus: 'encrypted' }, 'Missing'],
    [{ recoveryKeyEscrowed: false, encryptionStatus: 'partial' }, 'Missing'],
    // No key is expected of these: it is not missing.
    [{ recoveryKeyEscrowed: false, encryptionStatus: 'unencrypted' }, 'No'],
    [{ recoveryKeyEscrowed: false, encryptionStatus: 'unknown' }, 'No'],
  ]],
  ['passwordPolicyCompliant', { passwordPolicyCompliant: null }, [[{ passwordPolicyCompliant: true }, 'Compliant'], [{ passwordPolicyCompliant: false }, 'Non-compliant']]],
  ['localAccounts', { localAccounts: null }, [[{ localAccounts: 0 }, '0'], [{ localAccounts: 1200 }, '1,200']]],
  ['adminAccounts', { adminAccounts: null }, [[{ adminAccounts: 0 }, '0'], [{ adminAccounts: 2 }, '2']]],
];

describe('the security columns', () => {
  it.each(CELLS)('%s: each column shows Not reported, Unknown, its value, and None reported for 0 threats', (id, unknown, values) => {
    // The escrowed keys are not part of the report: that column always knows.
    expect(text(id, row(notReportedFixture()))).toBe(id === 'recoveryKeyEscrowed' ? 'No' : 'Not reported');
    if (unknown) expect(text(id, reported(unknown))).toBe('Unknown');
    for (const [value, shown] of values) expect(text(id, reported(value))).toBe(shown);
  });

  it('these cases are every column', () => {
    expect(CELLS.map(([id]) => id).sort()).toEqual(columns.map((col) => col.id).sort());
    expect(columns).toHaveLength(11);
  });

  it('a key of a device without a report is escrowed all the same, and none is missing on Linux', () => {
    expect(text('recoveryKeyEscrowed', row(notReportedFixture(true)))).toBe('Escrowed');
    expect(text('recoveryKeyEscrowed', reported({ recoveryKeyEscrowed: false, encryptionStatus: 'encrypted' }, 'linux'))).toBe('No');
  });

  it('column ids are the ones people saved', () => {
    expect(columns.map((col) => [col.id, col.sortKey, col.exportProjection?.field])).toEqual([
      ['antivirusProvider', 'securityStatus.provider', 'provider'],
      ['antivirusStatus', 'securityStatus.antivirusStatus', 'antivirusStatus'],
      ['antivirusRealTime', 'securityStatus.realTimeProtection', 'realTimeProtection'],
      ['threatsDetected', 'securityStatus.threatsDetected', 'threatsDetected'],
      ['firewallEnabled', 'securityStatus.firewallEnabled', 'firewallEnabled'],
      ['encryptionStatus', 'securityStatus.encryptionStatus', 'encryptionStatus'],
      ['encryptionMethod', 'securityStatus.encryptionMethod', 'encryptionMethod'],
      ['recoveryKeyEscrowed', 'securityStatus.recoveryKeyEscrowed', 'recoveryKeyEscrowed'],
      ['passwordPolicyCompliant', 'securityStatus.passwordPolicyCompliant', 'passwordPolicyCompliant'],
      ['localAccounts', 'securityStatus.localAccounts', 'localAccounts'],
      ['adminAccounts', 'securityStatus.adminAccounts', 'adminAccounts'],
    ]);
    // Everything that sorts has its column, and the file holds the same projection's value.
    const sorts = [...DEVICE_FACTS.security.fields.flatMap((fact) => fact.sortKey ?? []), ...pageFieldsOf('security').map((field) => field.key)];
    expect(columns.map((col) => col.sortKey).sort()).toEqual([...new Set(sorts)].sort());
    expect(new Set(columns.map((col) => col.exportProjection?.projection))).toEqual(new Set(['securityStatus']));
  });

  it("no id is used by another list's column", () => {
    const ids = columns.map((col) => col.id);
    expect(ids.filter((id) => (DEVICE_LIST_COLUMN_IDS as readonly string[]).includes(id))).toEqual([]);
    // Any other column of a device list with one of these ids would be shown in its place.
    const root = join(__dirname, '..', '..');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) files.push(path);
      }
    };
    walk(root);
    const taken = files.filter((path) => {
      const source = readFileSync(path, 'utf8');
      return /ListColumn<DeviceRow>/.test(source) && ids.some((id) => new RegExp(`\\bid: ['"]${id}['"]`).test(source));
    }).map((path) => relative(root, path).replaceAll('\\', '/'));
    expect(taken).toEqual([]);
    // The search does find the columns of a list.
    expect(files.some((path) => /ListColumn<DeviceRow>/.test(readFileSync(path, 'utf8')) && /\bid: 'postureStatus'/.test(readFileSync(path, 'utf8')))).toBe(true);
  });

  it('every column has a place on a phone: a card draws one subtitle, and the Status column is it', () => {
    expect(columns.map((col) => col.card)).toEqual(columns.map(() => 'field'));
  });

  it('show=security switches on antivirus status, firewall, encryption and password policy', () => {
    expect(SECURITY_FACT_COLUMNS.defaultColumns).toEqual(['antivirusStatus', 'firewallEnabled', 'encryptionStatus', 'passwordPolicyCompliant']);
    for (const id of SECURITY_FACT_COLUMNS.defaultColumns) expect(column(id)).toBeDefined();
  });

  it.each([['offline', 'ProtectedOffline'], ['updating', 'ProtectedUpdating'], ['online', 'Protected']])('the antivirus status of a device that is %s reads %s (#14548)', (state, shown) => {
    const device = summary(1, { status: state as never, projections: { securityStatus: securityStatusFixture() } }) as DeviceRow;
    expect(text('antivirusStatus', device)).toBe(shown);
  });
});

describe('the security filter fields', () => {
  const LIST_ONLY: DeviceFactsAnswer = {
    families: { security: { list: true, group: false } }, searchAlso: [], limits: { projections: 3, exportProjectionColumns: 24, classAllSort: false },
  };
  const labels = SECURITY_FACT_COLUMNS.filterLabels(t);

  /** What a list can be filtered by: the shared facts, without those the web defines as page fields. */
  const defined = [...DEVICE_FACTS.security.fields.filter((fact) => !pageFieldOf(fact.key)), ...pageFieldsOf('security')];

  it('filter fields equal the shared definitions, and the page fields the web\'s own', () => {
    const fields = factFilterFields('security', { answer: LIST_ONLY }, labels, 'Security');
    expect(fields.map(({ key, type, operators, enumValues }) => ({ key, type, operators, values: enumValues })))
      .toEqual(defined.map(({ key, type, operators, values }) => ({ key, type, operators, values })));
    expect(Object.keys(labels).sort()).toEqual([...SECURITY_FILTER_KEYS].sort());
  });

  it('every value has a name', () => {
    for (const fact of defined) {
      for (const value of fact.values ?? []) expect(labels[fact.key]!.values?.[value]?.trim(), `${fact.key} = ${value}`).toBeTruthy();
    }
    expect(labels['securityStatus.provider']!.values).toMatchObject({ windows_defender: 'Microsoft Defender', unknown: 'Unknown' });
  });

  it('the filter names a value as the column shows it: On and Off, and the encryption methods', () => {
    for (const [key, id, value] of [
      ['securityStatus.firewallEnabled', 'firewallEnabled', (on: boolean) => ({ firewallEnabled: on })],
      ['securityStatus.realTimeProtection', 'antivirusRealTime', (on: boolean) => ({ realTimeProtection: on })],
    ] as const) {
      expect(labels[key]!.values).toEqual({ true: text(id, reported(value(true))), false: text(id, reported(value(false))) });
    }
    for (const encryptionMethod of pageFieldOf('securityStatus.encryptionMethod')!.values!) {
      expect(labels['securityStatus.encryptionMethod']!.values![encryptionMethod]).toBe(text('encryptionMethod', reported({ encryptionMethod })));
    }
    // A yes/no field has names for its values, and stays a yes/no field.
    const firewall = factFilterFields('security', { answer: LIST_ONLY }, labels, 'Security').find((field) => field.key === 'securityStatus.firewallEnabled')!;
    expect(firewall).toMatchObject({ type: 'boolean', enumLabels: { true: 'On', false: 'Off' } });
    expect(firewall).not.toHaveProperty('enumValues');
  });

  it('a filter and its column have one name', () => {
    for (const col of columns) expect(labels[col.sortKey!]!.label).toBe(col.label);
  });
});
