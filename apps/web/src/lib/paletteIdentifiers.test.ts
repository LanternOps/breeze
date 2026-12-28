import { describe, expect, it } from 'vitest';
import { identifierLookup } from './paletteIdentifiers';

describe('identifierLookup', () => {
  it.each(['', 'a', 'pc', 'abc', '10', '10.', '10.1', '...', '00:1', '1:2'])('asks for no identifier for %j', (text) => {
    expect(identifierLookup(text)).toBe('none');
  });

  it.each([
    'C02X', 'reception', 'srv-02', 'dc-01', '2024', 'cafe', 'VMware-56 4d',
    '10.1.2.3', '192.168.100.200',
    '00:1a:2b:3c:4d:5e', '00-1A-2B-3C-4D-5E', '001a.2b3c.4d5e', '001a2b-3c4d5e', '001A2B3C4D5E',
  ])('asks at once for %s: a serial number or a whole address', (text) => {
    expect(identifierLookup(text)).toBe('at-once');
    expect(identifierLookup(` ${text} `)).toBe('at-once');
  });

  it.each(['10.1.2', '10.1.', '.4.17', '1a:2b', '00:1a:2b', '00-1a-2b', '001a.2b3c', '001a2b', 'fe80::1c', '::1c', '2001:abcd:1234', '00.1a.2b', '10.11.12'])(
    'asks after the names for %s: a part of an address',
    (text) => {
      expect(identifierLookup(text)).toBe('after-names');
    },
  );
});
