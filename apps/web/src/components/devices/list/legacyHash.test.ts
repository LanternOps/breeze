import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';

const replaceUrlMock = vi.fn();
vi.mock('../../../lib/replaceUrl', () => ({ replaceUrl: (url: string) => replaceUrlMock(url) }));

import { encodeFilterToHash } from '../filterUrl';
import {
  adoptLegacyDeviceHash,
  mirrorLegacyDeviceHash,
  readDeviceListHashState,
  rewriteLegacyDeviceHash,
} from './legacyHash';

const GROUP: FilterConditionGroup = {
  operator: 'AND',
  conditions: [{ field: 'status', operator: 'equals', value: 'online' }],
};
const ENC = encodeFilterToHash(GROUP).split('=')[1]!;
const ORG = '0b9f1a52-3c4d-4e5f-8a6b-7c8d9e0f1a2b';

beforeEach(() => replaceUrlMock.mockReset());
afterEach(() => {
  window.history.replaceState(null, '', '/');
});

describe('rewriteLegacyDeviceHash without a prefix', () => {
  it('renames filtersV2 to filters, carrying the value as-is', () => {
    expect(rewriteLegacyDeviceHash(`#filtersV2=${ENC}`)).toBe(`#filters=${ENC}`);
  });

  it('removes an undecodable filtersV2 value', () => {
    expect(rewriteLegacyDeviceHash('#filtersV2=!!!&add-device')).toBe('#add-device');
  });

  it('removes a filtersV2 value that decodes to something that is not a filter group', () => {
    const notAGroup = btoa(JSON.stringify({ foo: 1 })).replace(/=+$/, '');
    expect(rewriteLegacyDeviceHash(`#filtersV2=${notAGroup}`)).toBe('');
  });

  it('removes an empty filtersV2', () => {
    expect(rewriteLegacyDeviceHash('#filtersV2=')).toBe('');
    expect(rewriteLegacyDeviceHash('#filtersV2')).toBe('');
  });

  it('renames deviceClass to class for a valid class', () => {
    for (const c of ['agent', 'network', 'manual', 'all']) {
      expect(rewriteLegacyDeviceHash(`#deviceClass=${c}`)).toBe(`#class=${c}`);
    }
  });

  it('removes an invalid deviceClass', () => {
    expect(rewriteLegacyDeviceHash('#deviceClass=bogus&x=1')).toBe('#x=1');
  });

  it('leaves a valid sort untouched', () => {
    expect(rewriteLegacyDeviceHash('#sort=cpu.desc')).toBeNull();
    expect(rewriteLegacyDeviceHash('#sort=lastSeen.asc&add-device')).toBeNull();
  });

  it('removes sorts the server cannot order by, and malformed ones', () => {
    for (const bad of ['attention.asc', 'diskUsage.desc', 'vpn.asc', '.', 'cpu', 'cpu.up', 'nope.asc', '']) {
      expect(rewriteLegacyDeviceHash(`#sort=${bad}&keep`)).toBe('#keep');
    }
  });

  it('preserves every other fragment in order and drops empty parts', () => {
    const out = rewriteLegacyDeviceHash(`#add-device&&filtersV2Flag=off&filtersV2=${ENC}&devices.q=x&bare&add-network-asset`);
    expect(out).toBe(`#add-device&filtersV2Flag=off&filters=${ENC}&devices.q=x&bare&add-network-asset`);
  });

  it('returns null when nothing needs rewriting', () => {
    expect(rewriteLegacyDeviceHash('')).toBeNull();
    expect(rewriteLegacyDeviceHash('#')).toBeNull();
    expect(rewriteLegacyDeviceHash('#add-device&filtersV2Flag=off')).toBeNull();
    expect(rewriteLegacyDeviceHash('#a=b&&c')).toBeNull();
  });

  it('returns an empty string when nothing remains', () => {
    expect(rewriteLegacyDeviceHash('#deviceClass=zzz')).toBe('');
  });

  it('never removes or changes orgId', () => {
    expect(rewriteLegacyDeviceHash(`#orgId=${ORG}`)).toBeNull();
    expect(rewriteLegacyDeviceHash('#orgId=not-a-uuid')).toBeNull();
    expect(rewriteLegacyDeviceHash(`#deviceClass=manual&orgId=${ORG}`)).toBe(`#class=manual&orgId=${ORG}`);
  });

  it('a C8 key already present wins and the legacy key is removed', () => {
    expect(rewriteLegacyDeviceHash(`#filters=${ENC}&filtersV2=${ENC}x`)).toBe(`#filters=${ENC}`);
    expect(rewriteLegacyDeviceHash('#class=network&deviceClass=manual')).toBe('#class=network');
  });

  it('keeps only the first valid sort', () => {
    expect(rewriteLegacyDeviceHash('#sort=cpu.asc&sort=ram.desc')).toBe('#sort=cpu.asc');
  });

  it('never throws on malformed input', () => {
    const junk = ['%E0%A4%A', '=', '&&&', 'filtersV2=', 'filtersV2=!!!', 'sort=.', `filtersV2=${'A'.repeat(10_000)}`,
      `sort=${'z'.repeat(10_000)}`, '#', ''];
    for (const h of junk) {
      for (const hh of [h, `#${h}`]) {
        expect(() => rewriteLegacyDeviceHash(hh)).not.toThrow();
        expect(() => rewriteLegacyDeviceHash(hh, { prefix: 'devices' })).not.toThrow();
        expect(() => readDeviceListHashState(hh)).not.toThrow();
      }
    }
  });
});

describe('rewriteLegacyDeviceHash with prefix "devices"', () => {
  const opts = { prefix: 'devices' };

  it('writes the prefixed keys', () => {
    expect(rewriteLegacyDeviceHash(`#filtersV2=${ENC}&deviceClass=network&sort=cpu.desc`, opts))
      .toBe(`#devices.filters=${ENC}&devices.class=network&devices.sort=cpu.desc`);
  });

  it('removes invalid legacy values', () => {
    expect(rewriteLegacyDeviceHash('#filtersV2=!!!&deviceClass=x&sort=vpn.asc&add-device', opts)).toBe('#add-device');
  });

  it('prefixed C8 keys win over legacy keys', () => {
    expect(rewriteLegacyDeviceHash(`#devices.filters=${ENC}&filtersV2=${ENC}`, opts)).toBe(`#devices.filters=${ENC}`);
    expect(rewriteLegacyDeviceHash('#devices.class=all&deviceClass=agent', opts)).toBe('#devices.class=all');
    expect(rewriteLegacyDeviceHash('#devices.sort=ram.asc&sort=cpu.desc', opts)).toBe('#devices.sort=ram.asc');
  });

  it('leaves a sibling list prefixed keys and orgId alone', () => {
    expect(rewriteLegacyDeviceHash(`#org.devices.filters=${ENC}&devices.page=2&orgId=${ORG}`, opts)).toBeNull();
  });

  it('does not touch an unprefixed C8 key that has no legacy meaning', () => {
    expect(rewriteLegacyDeviceHash('#filters=abc&class=agent', opts)).toBeNull();
  });
});

describe('readDeviceListHashState', () => {
  it('is empty for an empty hash', () => {
    expect(readDeviceListHashState('')).toEqual({ filter: null, sort: null, cls: null, orgId: null });
  });

  it('reads legacy keys without writing', () => {
    const s = readDeviceListHashState(`#filtersV2=${ENC}&deviceClass=manual&sort=lastSeen.desc&orgId=${ORG}`);
    expect(s).toEqual({ filter: GROUP, sort: { key: 'lastSeen', dir: 'desc' }, cls: 'manual', orgId: ORG });
    expect(replaceUrlMock).not.toHaveBeenCalled();
  });

  it('reads C8 keys first', () => {
    const s = readDeviceListHashState(`#devices.class=network&deviceClass=manual&devices.sort=custom.region.asc`, { prefix: 'devices' });
    expect(s.cls).toBe('network');
    expect(s.sort).toEqual({ key: 'custom.region', dir: 'asc' });
  });

  it('adopts a valid legacy value when the C8 key is present but malformed', () => {
    const opts = { prefix: 'devices' };
    expect(readDeviceListHashState('#devices.class=bogus&deviceClass=manual', opts).cls).toBe('manual');
    expect(readDeviceListHashState(`#devices.filters=!!!&filtersV2=${ENC}`, opts).filter).toEqual(GROUP);
    expect(rewriteLegacyDeviceHash('#devices.class=bogus&deviceClass=manual', opts))
      .toBe('#devices.class=bogus&devices.class=manual');
  });

  it('reads a prefixed filter, and a legacy filter under a prefix', () => {
    const opts = { prefix: 'devices' };
    expect(readDeviceListHashState(`#devices.filters=${ENC}`, opts).filter).toEqual(GROUP);
    expect(readDeviceListHashState(`#filtersV2=${ENC}`, opts).filter).toEqual(GROUP);
    // A sibling list's filter is not ours.
    expect(readDeviceListHashState(`#other.filters=${ENC}`, opts).filter).toBeNull();
  });

  it('round-trips a nested filter with non-ASCII values', () => {
    const nested: FilterConditionGroup = {
      operator: 'AND',
      conditions: [
        { field: 'hostname', operator: 'contains', value: 'café-ü' },
        {
          operator: 'OR',
          conditions: [
            { field: 'status', operator: 'equals', value: 'online' },
            { field: 'os', operator: 'equals', value: 'windows' },
          ],
        },
      ],
    };
    const enc = encodeFilterToHash(nested).split('=')[1]!;
    expect(rewriteLegacyDeviceHash(`#filtersV2=${enc}`)).toBe(`#filters=${enc}`);
    expect(readDeviceListHashState(`#filtersV2=${enc}`).filter).toEqual(nested);
  });

  it('ignores an invalid orgId', () => {
    expect(readDeviceListHashState('#orgId=nope').orgId).toBeNull();
  });

  it('ignores invalid values', () => {
    const s = readDeviceListHashState('#filtersV2=!!!&deviceClass=x&sort=vpn.asc');
    expect(s).toEqual({ filter: null, sort: null, cls: null, orgId: null });
  });
});

describe('adoptLegacyDeviceHash', () => {
  it('rewrites the hash once, keeping pathname and search, and returns the state', () => {
    window.history.replaceState(null, '', `/devices?x=1#filtersV2=${ENC}&add-device`);
    const s = adoptLegacyDeviceHash({ prefix: 'devices' });
    expect(replaceUrlMock).toHaveBeenCalledTimes(1);
    expect(replaceUrlMock).toHaveBeenCalledWith(`/devices?x=1#devices.filters=${ENC}&add-device`);
    expect(s.filter).toEqual(GROUP);
  });

  it('does not write when there is nothing to rewrite', () => {
    window.history.replaceState(null, '', `/devices#add-device&orgId=${ORG}`);
    const s = adoptLegacyDeviceHash();
    expect(replaceUrlMock).not.toHaveBeenCalled();
    expect(s.orgId).toBe(ORG);
  });

  it('writes an empty hash when nothing remains', () => {
    window.history.replaceState(null, '', '/devices?q=1#deviceClass=zzz');
    adoptLegacyDeviceHash();
    expect(replaceUrlMock).toHaveBeenCalledWith('/devices?q=1');
  });
});

describe('mirrorLegacyDeviceHash: the new keys written to the old ones too (C8)', () => {
  it('adds filtersV2 with the same value as filters', () => {
    expect(mirrorLegacyDeviceHash(`#filters=${ENC}&q=web`)).toBe(`#filters=${ENC}&q=web&filtersV2=${ENC}`);
  });

  it('replaces a filtersV2 that differs from filters, in place', () => {
    expect(mirrorLegacyDeviceHash(`#filtersV2=old&filters=${ENC}`)).toBe(`#filtersV2=${ENC}&filters=${ENC}`);
  });

  it('removes filtersV2 and deviceClass when the new keys are gone', () => {
    expect(mirrorLegacyDeviceHash(`#filtersV2=${ENC}&deviceClass=agent&add-device`)).toBe('#add-device');
    expect(mirrorLegacyDeviceHash(`#filtersV2=${ENC}`)).toBe('');
  });

  it('mirrors class into deviceClass', () => {
    expect(mirrorLegacyDeviceHash('#class=network')).toBe('#class=network&deviceClass=network');
  });

  it('reads the prefixed keys when a prefix is set and leaves bare sort alone', () => {
    expect(mirrorLegacyDeviceHash(`#devices.filters=${ENC}&sort=hostname.asc`, { prefix: 'devices' })).toBe(
      `#devices.filters=${ENC}&sort=hostname.asc&filtersV2=${ENC}`,
    );
  });

  it('returns null when the hash already carries both', () => {
    expect(mirrorLegacyDeviceHash(`#filters=${ENC}&filtersV2=${ENC}`)).toBeNull();
    expect(mirrorLegacyDeviceHash('#add-device')).toBeNull();
    expect(mirrorLegacyDeviceHash('')).toBeNull();
  });

  it('a mirrored hash adopts back to the same state', () => {
    const mirrored = mirrorLegacyDeviceHash(`#filters=${ENC}&class=agent`)!;
    expect(readDeviceListHashState(mirrored)).toMatchObject({ filter: GROUP, cls: 'agent' });
  });
});
