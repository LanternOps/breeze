import { describe, expect, it } from 'vitest';
import type { FilterFieldDefinition } from '@breeze/shared';
import { FILTER_FIELDS } from './filterFields';
import { holdsOneValue, ONE_VALUE_FIELDS, SEVERAL_VALUE_FIELDS } from './oneValueFields';

const field = (key: string, baseKey?: string): FilterFieldDefinition => ({ key, baseKey, label: key, category: 'core', type: 'string', operators: ['equals', 'in'] });

describe('fields with one value for each device', () => {
  it('names every field of the device registry, once', () => {
    expect([...ONE_VALUE_FIELDS, ...SEVERAL_VALUE_FIELDS].sort()).toEqual(FILTER_FIELDS.map((f) => f.key).sort());
  });

  it.each(['groupId', 'software.installed', 'software.notInstalled', 'software.version', 'software.vendor', 'network.ipAddress', 'network.publicIp', 'network.macAddress', 'tags', 'workloadRuntimes'])(
    'a device can hold several values of %s',
    (key) => {
      expect(holdsOneValue(field(key))).toBe(false);
      expect(holdsOneValue(field(`device.${key}`, key))).toBe(false);
    },
  );

  it.each(['status', 'siteId', 'orgId', 'osType', 'hardware.model'])('a device holds one value of %s', (key) => {
    expect(holdsOneValue(field(key))).toBe(true);
    expect(holdsOneValue(field(`device.${key}`, key))).toBe(true);
  });

  it('a custom field and a field of the page itself hold one', () => {
    expect(holdsOneValue(field('custom.rack_no'))).toBe(true);
    expect(holdsOneValue(field('device.custom.rack_no', 'custom.rack_no'))).toBe(true);
    expect(holdsOneValue(field('severity'))).toBe(true);
  });

  it('a field of the page itself can say that a row holds several', () => {
    expect(holdsOneValue({ ...field('osTypes'), severalValues: true })).toBe(false);
  });
});
