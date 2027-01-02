import { describe, expect, it } from 'vitest';
import { parseListHash } from '../../shared/list/useListHashState';
import { devicesListHash, devicesListHref, deviceGroupDevicesHref } from './devicesHref';
import { groupReference, referencedGroupId } from '../deviceGroupMenuData';

const ONLINE = { operator: 'AND' as const, conditions: [{ field: 'status', operator: 'equals' as const, value: 'online' }] };

// Links into the Devices list in the new list's keys (C8, #13862).
describe('devicesListHref', () => {
  it('an empty link is the bare page', () => {
    expect(devicesListHash({})).toBe('');
    expect(devicesListHref({})).toBe('/devices');
  });

  it('writes orgId first, then the list keys, then the extra keys; never the old keys', () => {
    const href = devicesListHref({ orgId: 'o-1', cls: 'agent', filter: ONLINE, extra: { admission: 'proposed' } });
    expect(href).toMatch(/^\/devices#orgId=o-1&filters=[\w-]+&class=agent&admission=proposed$/);
    expect(href).not.toMatch(/filtersV2=|deviceClass=/);
    const parsed = parseListHash(href.slice('/devices'.length));
    expect(parsed.filter).toEqual(ONLINE);
    expect(parsed.cls).toBe('agent');
  });

  it('leaves out what is not given: no orgId, no empty filter, no class', () => {
    expect(devicesListHref({ cls: 'network' })).toBe('/devices#class=network');
    expect(devicesListHref({ filter: { operator: 'AND', conditions: [] } })).toBe('/devices');
    expect(devicesListHref({ orgId: null, filter: ONLINE })).toMatch(/^\/devices#filters=[\w-]+$/);
  });

  it('encodes key values', () => {
    expect(devicesListHref({ extra: { admission: 'a&b' } })).toBe('/devices#admission=a%26b');
  });
});

// One producer for a link to a group's devices (#14679). It is written as the
// reference the Devices page Groups menu recognises, and read back by the
// destination's own hash parser.
describe('deviceGroupDevicesHref', () => {
  it('parses back to the group reference, class agent, no orgId, no group= key', () => {
    const href = deviceGroupDevicesHref('group-1');
    expect(href.startsWith('/devices#')).toBe(true);
    expect(href).not.toMatch(/orgId=|group=/);
    const parsed = parseListHash(href.slice('/devices'.length));
    expect(parsed.cls).toBe('agent');
    expect(parsed.filter).toEqual(groupReference('group-1'));
    expect(parsed.groupIds).toEqual([]);
    expect(referencedGroupId(parsed.filter)).toBe('group-1');
  });
});
