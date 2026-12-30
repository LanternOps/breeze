import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_FACT_KEYS, DEVICE_FACTS, deviceFactField, deviceFactFamilyOf } from '@breeze/shared';

const { ready } = vi.hoisted(() => ({ ready: new Set<string>() }));
vi.mock('./deviceFacts/ready', () => ({
  readyDeviceFactField: (key: string) => (ready.has(deviceFactFamilyOf(key) ?? '') ? deviceFactField(key) : undefined),
}));

import { FILTER_FIELDS, getAllFilterableFields, getFieldDefinition, getFieldsByCategory, validateFilterDefinition } from './filterFieldCatalog';

describe('device facts in the filter catalog', () => {
  beforeEach(() => ready.clear());

  it('a ready fact has a definition, an unready one is unknown', () => {
    ready.add('security');
    expect(getFieldDefinition('securityStatus.antivirusStatus')).toEqual({
      key: 'securityStatus.antivirusStatus', label: 'Antivirus status', category: 'computed', type: 'enum',
      operators: ['equals', 'notEquals', 'in', 'notIn'], enumValues: ['protected', 'unprotected', 'unknown'],
    });
    expect(getFieldDefinition('securityStatus.firewallEnabled')).toEqual({
      key: 'securityStatus.firewallEnabled', label: 'Firewall', category: 'computed', type: 'boolean',
      operators: ['equals', 'notEquals', 'isNull', 'isNotNull'],
    });
    expect(getFieldDefinition('onedrive.signedIn')).toBeUndefined();
    const errors = (field: string) => validateFilterDefinition({ field, operator: 'equals', value: true }).errors;
    expect(errors('securityStatus.firewallEnabled')).toEqual([]);
    expect(errors('onedrive.signedIn')).toEqual(['Unknown field: onedrive.signedIn']);
  });

  it('lists the ready facts after the built-in fields, and nothing else changes', () => {
    expect(getAllFilterableFields()).toEqual(FILTER_FIELDS);
    const computed = getFieldsByCategory('computed');
    ready.add('security').add('onedrive');
    expect(getAllFilterableFields().map((field) => field.key)).toEqual([...FILTER_FIELDS.map((field) => field.key), ...DEVICE_FACT_KEYS]);
    expect(getFieldsByCategory('computed')).toEqual([...computed, ...DEVICE_FACT_KEYS.map((key) => getFieldDefinition(key))]);
    expect(getFieldsByCategory('core')).toEqual(FILTER_FIELDS.filter((field) => field.category === 'core'));
  });

  it('a fact never takes the key of a built-in field, and a page field is no fact', () => {
    ready.add('security').add('onedrive');
    expect(FILTER_FIELDS.filter((field) => deviceFactField(field.key))).toEqual([]);
    for (const key of ['securityStatus.status', 'securityStatus.riskLevel', 'securityStatus.lastScanAt', 'securityStatus.definitionsUpdatedAt', 'securityStatus.encryptionStatus', 'onedrive.kfmShare']) {
      expect(getFieldDefinition(key), key).toBeUndefined();
    }
  });

  it('hands out copies: a caller cannot change the shared definition', () => {
    ready.add('security');
    const definition = getFieldDefinition('securityStatus.provider')!;
    definition.operators.pop();
    definition.enumValues!.pop();
    expect(getFieldDefinition('securityStatus.provider')!.operators).toEqual(DEVICE_FACTS.security.fields[1]!.operators);
    expect(getFieldDefinition('securityStatus.provider')!.enumValues).toEqual(DEVICE_FACTS.security.fields[1]!.values);
  });
});
