import { describe, expect, it } from 'vitest';
import { DEVICE_LIST_PROJECTION_SORT_KEYS } from '../constants/deviceListColumns';
import { DEVICE_LIST_SECURITY_STATUS_SORT_KEYS } from '../constants/deviceListSecurityStatus';
import * as root from '../index';
import {
  DEVICE_FACT_FAMILIES,
  DEVICE_FACT_KEYS,
  DEVICE_FACTS,
  deviceFactFamilyOf,
  deviceFactFamilyOfSort,
  deviceFactField,
  type DeviceFactField,
} from './index';
import { ONEDRIVE_FACT_SORT_KEYS } from './onedrive';

const fieldsOf = (family: keyof typeof DEVICE_FACTS): readonly DeviceFactField[] => DEVICE_FACTS[family].fields;
const allFields = DEVICE_FACT_FAMILIES.flatMap((family) => [...fieldsOf(family)]);

const IS = ['equals', 'notEquals'];
const KNOWN = ['isNull', 'isNotNull'];
const ENUM = [...IS, 'in', 'notIn'];
const NUMBER = [...IS, 'greaterThan', 'greaterThanOrEquals', 'lessThan', 'lessThanOrEquals'];

describe('device facts', () => {
  it('lists the published keys of each family', () => {
    // Stored rules, links and saved columns name these keys: one may be added, none renamed or removed.
    expect(Object.fromEntries(DEVICE_FACT_FAMILIES.map((family) => [family, fieldsOf(family).map((field) => field.key)]))).toEqual({
      security: [
        'securityStatus.reported',
        'securityStatus.provider',
        'securityStatus.antivirusStatus',
        'securityStatus.realTimeProtection',
        'securityStatus.firewallEnabled',
        'securityStatus.passwordPolicyCompliant',
        'securityStatus.threatsDetected',
        'securityStatus.encryptionStatus',
        'securityStatus.encryptionMethod',
        'securityStatus.recoveryKeyEscrowed',
        'securityStatus.localAccounts',
        'securityStatus.adminAccounts',
      ],
      onedrive: [
        'onedrive.reported',
        'onedrive.signedIn',
        'onedrive.filesOnDemandOn',
        'onedrive.kfmProtected',
        'onedrive.kfmFolders',
        'onedrive.kfmRedirected',
        'onedrive.mountedCount',
        'onedrive.entitledCount',
        'onedrive.driftCount',
        'onedrive.lastReportedAt',
      ],
      time: [],
      baseline: [],
      cis: [],
    });
    expect(DEVICE_FACT_KEYS).toEqual(allFields.map((field) => field.key));
  });

  it('gives each fact its type and operators', () => {
    const table: Record<string, [string, string[]]> = {
      'securityStatus.reported': ['boolean', IS],
      'securityStatus.provider': ['enum', ENUM],
      'securityStatus.antivirusStatus': ['enum', ENUM],
      'securityStatus.realTimeProtection': ['boolean', [...IS, ...KNOWN]],
      'securityStatus.firewallEnabled': ['boolean', [...IS, ...KNOWN]],
      'securityStatus.passwordPolicyCompliant': ['boolean', [...IS, ...KNOWN]],
      'securityStatus.threatsDetected': ['number', NUMBER],
      'securityStatus.encryptionStatus': ['enum', ENUM],
      'securityStatus.encryptionMethod': ['string', ENUM],
      'securityStatus.recoveryKeyEscrowed': ['boolean', IS],
      'securityStatus.localAccounts': ['number', [...NUMBER, ...KNOWN]],
      'securityStatus.adminAccounts': ['number', [...NUMBER, ...KNOWN]],
      'onedrive.reported': ['boolean', IS],
      'onedrive.signedIn': ['boolean', IS],
      'onedrive.filesOnDemandOn': ['boolean', IS],
      'onedrive.kfmProtected': ['boolean', [...IS, ...KNOWN]],
      'onedrive.kfmFolders': ['number', [...NUMBER, ...KNOWN]],
      'onedrive.kfmRedirected': ['number', [...NUMBER, ...KNOWN]],
      'onedrive.mountedCount': ['number', [...NUMBER, ...KNOWN]],
      'onedrive.entitledCount': ['number', [...NUMBER, ...KNOWN]],
      'onedrive.driftCount': ['number', [...NUMBER, ...KNOWN]],
      'onedrive.lastReportedAt': ['datetime', ['withinLast', 'notWithinLast', 'before', 'after', ...KNOWN]],
    };
    expect(Object.fromEntries(allFields.map((field) => [field.key, [field.type, [...field.operators]]]))).toEqual(table);
  });

  it('marks as new exactly the operators that servers before this release refuse', () => {
    const marked = allFields.filter((field) => field.newOperators);
    expect(marked.map((field) => field.key)).toEqual([
      'securityStatus.localAccounts',
      'securityStatus.adminAccounts',
      'onedrive.kfmProtected',
      'onedrive.kfmFolders',
      'onedrive.kfmRedirected',
      'onedrive.mountedCount',
      'onedrive.entitledCount',
      'onedrive.driftCount',
    ]);
    for (const field of marked) {
      expect(field.newOperators, field.key).toEqual(KNOWN);
      for (const operator of field.newOperators!) expect(field.operators, field.key).toContain(operator);
    }
  });

  it('marks the facts that have a value on a device without a report', () => {
    expect(allFields.filter((field) => field.alwaysKnown).map((field) => field.key))
      .toEqual(['securityStatus.reported', 'securityStatus.recoveryKeyEscrowed', 'onedrive.reported']);
    // Such a fact is never blank, so it is never asked whether it is known.
    for (const field of allFields.filter((entry) => entry.alwaysKnown)) expect(field.operators, field.key).not.toContain('isNull');
  });

  it('every enum has values and no other type does', () => {
    for (const field of allFields) {
      if (field.type === 'enum') {
        expect(field.values?.length, field.key).toBeGreaterThan(0);
        expect(new Set(field.values).size, field.key).toBe(field.values!.length);
      } else {
        expect(field.values, field.key).toBeUndefined();
      }
    }
    expect(deviceFactField('securityStatus.antivirusStatus')?.values).toEqual(['protected', 'unprotected', 'unknown']);
    expect(deviceFactField('securityStatus.encryptionStatus')?.values).toEqual(['encrypted', 'partial', 'unencrypted', 'unknown']);
  });

  it("every group operator is one of the field's operators", () => {
    for (const field of allFields) {
      for (const operator of field.groupOperators ?? []) expect(field.operators, field.key).toContain(operator);
    }
    // In a group's rule a date only takes what the time sweep reads.
    expect(allFields.filter((field) => field.groupOperators).map((field) => [field.key, field.groupOperators]))
      .toEqual([['onedrive.lastReportedAt', ['withinLast', 'notWithinLast']]]);
  });

  it('no key is in two families', () => {
    expect(new Set(DEVICE_FACT_KEYS).size).toBe(DEVICE_FACT_KEYS.length);
    for (const family of DEVICE_FACT_FAMILIES) {
      for (const { key } of fieldsOf(family)) expect(deviceFactFamilyOf(key), key).toBe(family);
    }
  });

  it('every sort key is registered', () => {
    for (const field of allFields) {
      if (field.sortKey === undefined) continue;
      expect(field.sortKey).toBe(field.key);
      expect(DEVICE_LIST_PROJECTION_SORT_KEYS as readonly string[], field.key).toContain(field.sortKey);
    }
    expect(allFields.filter((field) => field.sortKey === undefined).map((field) => field.key))
      .toEqual(['securityStatus.reported', 'onedrive.reported', 'onedrive.kfmProtected', 'onedrive.kfmFolders']);
  });

  it("every key of a family's sort list belongs to that family, also one that is no fact", () => {
    expect(DEVICE_FACTS.onedrive.sortKeys).toBe(ONEDRIVE_FACT_SORT_KEYS);
    expect(DEVICE_FACTS.security.sortKeys).toBe(DEVICE_LIST_SECURITY_STATUS_SORT_KEYS);
    for (const family of DEVICE_FACT_FAMILIES) {
      const { sortKeys, projection } = DEVICE_FACTS[family];
      for (const key of sortKeys) expect(deviceFactFamilyOfSort(key), key).toBe(family);
      // A sort key registered for the projection cannot be left out of the family.
      expect(DEVICE_LIST_PROJECTION_SORT_KEYS.filter((key) => key.startsWith(`${projection}.`)), family).toEqual([...sortKeys]);
      for (const field of fieldsOf(family)) if (field.sortKey) expect(sortKeys, field.key).toContain(field.sortKey);
    }
    expect(deviceFactFamilyOfSort('onedrive.kfmShare')).toBe('onedrive');
    expect(deviceFactFamilyOfSort('securityStatus.riskLevel')).toBe('security');
  });

  it('a sort key of no family has none', () => {
    const listed = DEVICE_FACT_FAMILIES.flatMap((family) => [...DEVICE_FACTS[family].sortKeys]);
    const others = DEVICE_LIST_PROJECTION_SORT_KEYS.filter((key) => !listed.includes(key));
    expect(others).toContain('patch.pending');
    for (const key of [...others, 'hostname', 'custom.cost_center', 'onedrive.reported', 'onedrive.kfmProtected', 'constructor', '__proto__', '']) {
      expect(deviceFactFamilyOfSort(key), key).toBeUndefined();
    }
  });

  it('each family names itself, its projection and its keys alike', () => {
    for (const family of DEVICE_FACT_FAMILIES) {
      const definition = DEVICE_FACTS[family];
      expect(definition.family).toBe(family);
      for (const field of definition.fields) {
        expect(field.key.startsWith(`${definition.projection}.`), field.key).toBe(true);
        expect(field.label.trim().length, field.key).toBeGreaterThan(0);
      }
    }
    expect(DEVICE_FACTS.security.projection).toBe('securityStatus');
    expect(DEVICE_FACTS.onedrive.projection).toBe('onedrive');
  });

  it('groups may use every family but baselines, and no family needs a permission of its own yet', () => {
    expect(DEVICE_FACT_FAMILIES.filter((family) => !DEVICE_FACTS[family].groupUse)).toEqual(['baseline']);
    expect(DEVICE_FACT_FAMILIES.filter((family) => DEVICE_FACTS[family].permission)).toEqual([]);
  });

  it('knows no other key, a page field and an object member included', () => {
    for (const key of ['securityStatus.status', 'securityStatus.riskLevel', 'hostname', 'constructor', '__proto__', '']) {
      expect(deviceFactField(key), key).toBeUndefined();
      expect(deviceFactFamilyOf(key), key).toBeUndefined();
    }
  });

  it('is part of the shared root', () => {
    expect(root.DEVICE_FACTS).toBe(DEVICE_FACTS);
    expect(root.deviceFactField).toBe(deviceFactField);
  });
});
