import { describe, expect, it } from 'vitest';
import { encodeListFilter, parseListHash } from '../shared/list/useListHashState';
import {
  PATCHES_TABS,
  encodeMissingPatchHash,
  encodePatchListHash,
  encodePatchesHash,
  orgAgnosticPatchesHash,
  parsePatchesHash,
  withoutMissingPatch,
} from './patchesHash';

describe('parsePatchesHash', () => {
  it('reads the compliance status with or without the tab token', () => {
    expect(parsePatchesHash('#compliance&status=failed')).toMatchObject({ tab: 'compliance', status: 'failed' });
    expect(parsePatchesHash('status=failed')).toMatchObject({ tab: null, status: 'failed' });
  });

  it.each(['needs-patches', 'compliant', 'failed', 'critical', 'reboot', 'third-party'] as const)(
    'accepts status=%s',
    (status) => {
      expect(parsePatchesHash(`#compliance&status=${status}`).status).toBe(status);
    },
  );

  it('ignores an unknown status and unknown keys', () => {
    expect(parsePatchesHash('#compliance&status=bogus&foo=1').status).toBeNull();
    expect(parsePatchesHash('#status=all').status).toBeNull();
  });

  it('keeps the legacy tab hashes resolving', () => {
    expect(parsePatchesHash('#patches')).toMatchObject({ tab: 'patches', selection: null, status: null });
    expect(parsePatchesHash('#patches/abc')).toMatchObject({ tab: 'patches', selection: 'abc' });
    expect(parsePatchesHash('#rings').tab).toBe('rings');
    expect(parsePatchesHash('#jobs').tab).toBe('jobs');
    expect(parsePatchesHash('').tab).toBeNull();
  });
});

describe('the ring and the search text', () => {
  const RING = '11111111-1111-4111-8111-111111111111';

  it('reads the ring on the two tabs it narrows, and the search text on the patches tab', () => {
    expect(parsePatchesHash(`#patches&ring=${RING}&q=Edge%2C%20stable%20%26%20beta`)).toMatchObject({ ringId: RING, search: 'Edge, stable & beta' });
    expect(parsePatchesHash(`#compliance&ring=${RING}&q=x`)).toMatchObject({ ringId: RING, search: '' });
    expect(parsePatchesHash(`#ring=${RING}`).ringId).toBe(RING);
    expect(parsePatchesHash(`#jobs&ring=${RING}`).ringId).toBeNull();
    expect(parsePatchesHash('#patches&ring=not-a-ring').ringId).toBeNull();
  });

  it('a held link names its ring', () => {
    expect(parsePatchesHash(`#patches&held=${RING}`)).toMatchObject({ ringId: RING, heldRingId: RING });
  });

  it('writes both beside the open patch, and the held ring only once', () => {
    expect(encodePatchListHash({ patchId: 'p1', ringId: RING, search: 'a,b' })).toBe(`#patches/p1&ring=${RING}&q=a%2Cb`);
    expect(encodePatchListHash({ ringId: RING, heldRingId: RING })).toBe(`#patches&held=${RING}`);
    expect(encodePatchListHash({})).toBe('#patches');
  });

  it('keeps the partner-level ring across an organization switch, not the search text', () => {
    expect(orgAgnosticPatchesHash(`#patches/p1&ring=${RING}&q=edge`)).toBe(`patches&ring=${RING}`);
    expect(orgAgnosticPatchesHash(`#compliance&ring=${RING}&status=failed`)).toBe(`compliance&status=failed&ring=${RING}`);
    expect(orgAgnosticPatchesHash(`#ring=${RING}`)).toBe(`compliance&ring=${RING}`);
  });
});

describe('the patch whose devices the compliance list shows', () => {
  const RING = '11111111-1111-4111-8111-111111111111';
  const PATCH = '22222222-2222-4222-8222-222222222222';

  it('is read on the compliance tab only', () => {
    expect(parsePatchesHash(`#compliance&patch=${PATCH}`).missingPatch).toEqual({ id: PATCH });
    expect(parsePatchesHash(`#patch=${PATCH}`).missingPatch).toEqual({ id: PATCH });
    expect(parsePatchesHash(`#patches&patch=${PATCH}`).missingPatch).toBeNull();
    expect(parsePatchesHash('#compliance').missingPatch).toBeNull();
  });

  it.each(['patch=KB5034441', 'patch=22222222-2222', `patch=${PATCH},${PATCH}`, 'patch=', 'patch'])(
    'a value that names no patch (%s) is not "no filter"',
    (part) => {
      expect(parsePatchesHash(`#compliance&${part}`).missingPatch).toEqual({ id: null });
    },
  );

  it('is written with the chosen ring, and removing it keeps the rest of the address', () => {
    expect(encodeMissingPatchHash({ patchId: PATCH })).toBe(`#compliance&patch=${PATCH}`);
    const hash = encodeMissingPatchHash({ patchId: PATCH, ringId: RING });
    expect(parsePatchesHash(hash)).toMatchObject({ tab: 'compliance', ringId: RING, missingPatch: { id: PATCH } });
    expect(withoutMissingPatch(`${hash}&devices.sort=hostname:asc`)).toBe(`#compliance&ring=${RING}&devices.sort=hostname:asc`);
    expect(withoutMissingPatch('#compliance&patch')).toBe('#compliance');
  });

  it('is kept across an organization switch, with the ring and patch-state filters, and also when it cannot be read', () => {
    expect(parsePatchesHash(orgAgnosticPatchesHash(`#compliance&patch=${PATCH}&ring=${RING}&status=failed`)!))
      .toMatchObject({ tab: 'compliance', ringId: RING, status: 'failed', missingPatch: { id: PATCH } });
    expect(parsePatchesHash(orgAgnosticPatchesHash(`#patch=${PATCH}`)!)).toMatchObject({ tab: 'compliance', missingPatch: { id: PATCH } });
    expect(parsePatchesHash(orgAgnosticPatchesHash('#compliance&patch=KB1')!).missingPatch).toEqual({ id: null });
  });
});

describe('encodePatchesHash', () => {
  it('builds the compliance tab hash with a status', () => {
    expect(encodePatchesHash({ status: 'compliant' })).toBe('#compliance&status=compliant');
    expect(encodePatchesHash({ status: 'needs-patches' })).toBe('#compliance&status=needs-patches');
  });

  it('round-trips through the parser', () => {
    expect(parsePatchesHash(encodePatchesHash({ status: 'critical' }))).toMatchObject({ tab: 'compliance', status: 'critical' });
  });

  it('is the bare compliance tab without a status', () => {
    expect(encodePatchesHash({})).toBe('#compliance');
  });
});

// #10083: what the Patches page keeps across a header org switch — the tab and
// the compliance status filter, never a patch id or a key it does not own.
describe('orgAgnosticPatchesHash', () => {
  it.each([
    ['#compliance&status=critical', 'compliance&status=critical'],
    ['status=critical', 'compliance&status=critical'],
    ['#compliance', 'compliance'],
    ['#rings', 'rings'],
    ['#jobs', 'jobs'],
    ['#patches', 'patches'],
  ])('keeps %s as %s', (hash, kept) => {
    expect(orgAgnosticPatchesHash(hash)).toBe(kept);
  });

  it('drops the patch id a details drawer selected', () => {
    expect(orgAgnosticPatchesHash('#patches/3f0c2b7e-1111-4111-8111-111111111111')).toBe('patches');
  });

  it('drops keys it does not own', () => {
    expect(orgAgnosticPatchesHash('#compliance&status=failed&device=dev-1')).toBe('compliance&status=failed');
  });

  it.each([['#compliance&devices.filters=', 'devices'], ['#vendor-updates&vendor.filters=', 'vendor']])(
    'a filter held for a condition without a value goes on holding, without what it names (%s)',
    (start, hashPrefix) => {
      const site = '11111111-1111-4111-8111-111111111111';
      const held = encodeListFilter({ operator: 'AND', conditions: [{ field: 'siteId', operator: 'equals', value: site }, { field: 'hostname', operator: 'contains', value: '' }] });
      const next = orgAgnosticPatchesHash(start + held)!;
      expect(parseListHash(`#${next}`, { hashPrefix, knownTabs: PATCHES_TABS }).unreadableFilter).toBeTruthy();
      expect(next).not.toContain(held);
    },
  );

  it('keeps a status it does not know, so the list goes on holding', () => {
    expect(orgAgnosticPatchesHash('#compliance&status=bogus')).toBe('compliance&status=bogus');
    expect(orgAgnosticPatchesHash('#status=bogus')).toBe('compliance&status=bogus');
    expect(orgAgnosticPatchesHash('#compliance&status=all')).toBe('compliance');
  });

  it('keeps the status only on the compliance tab, where it is a filter', () => {
    expect(orgAgnosticPatchesHash('#patches/abc-123&status=failed')).toBe('patches');
    expect(orgAgnosticPatchesHash('#rings&status=failed')).toBe('rings');
  });

  it('keeps nothing for an empty or unrecognised hash', () => {
    expect(orgAgnosticPatchesHash('')).toBeNull();
    expect(orgAgnosticPatchesHash('#')).toBeNull();
    expect(orgAgnosticPatchesHash('#dev-1')).toBeNull();
  });
});

describe('the Vendor updates tab (#11074)', () => {
  it('reads the tab, its state filter and its vendor filter', () => {
    expect(parsePatchesHash('#vendor-updates')).toMatchObject({ tab: 'vendor-updates', vendorState: null, vendorLane: null });
    expect(parsePatchesHash('#vendor-updates&state=reboot_overdue&lane=hp')).toMatchObject({
      tab: 'vendor-updates',
      vendorState: 'reboot_overdue',
      vendorLane: 'hp',
    });
  });

  it('ignores a value outside the vocabulary', () => {
    expect(parsePatchesHash('#vendor-updates&state=bogus&lane=acer')).toMatchObject({ vendorState: null, vendorLane: null });
  });

  it('keeps the tab and a link not adopted yet across an org switch: a fixed vocabulary means the same in every org', () => {
    expect(orgAgnosticPatchesHash('#vendor-updates&state=overdue&lane=dell')).toBe('vendor-updates&state=overdue&lane=dell');
    expect(orgAgnosticPatchesHash('#vendor-updates')).toBe('vendor-updates');
    expect(orgAgnosticPatchesHash('#vendor-updates&foo=1')).toBe('vendor-updates');
  });

  it('its filters mean nothing on another tab', () => {
    expect(orgAgnosticPatchesHash('#compliance&state=overdue')).toBe('compliance');
  });

  it('leaves the compliance status alone', () => {
    expect(parsePatchesHash('#compliance&status=failed').vendorState).toBeNull();
  });
});

describe('orgAgnosticPatchesHash with the compliance device list’s filter', () => {
  const hashOf = (conditions: unknown[], rest = '') =>
    `#compliance&devices.filters=${encodeListFilter({ operator: 'AND', conditions } as never)}${rest}`;
  const failed = { field: 'patch.failed', operator: 'greaterThan', value: 0 };

  it('keeps a filter on patch state, and drops the page and sort', () => {
    const hash = hashOf([failed, { field: 'system.rebootRequired', operator: 'equals', value: true }], '&devices.page=3&devices.sort=hostname.asc');
    expect(orgAgnosticPatchesHash(hash)).toBe(hash.slice(1, hash.indexOf('&devices.page')));
  });

  it('keeps it when the hash names no tab', () => {
    const hash = hashOf([failed]).replace('compliance&', '');
    expect(orgAgnosticPatchesHash(hash)).toBe(`compliance&${hash.slice(1)}`);
  });

  it('drops a filter that names something of the organization being left', () => {
    expect(orgAgnosticPatchesHash(hashOf([failed, { field: 'siteId', operator: 'equals', value: 's1' }]))).toBe('compliance');
  });

  it('does not carry the filter to another tab', () => {
    expect(orgAgnosticPatchesHash(hashOf([failed]).replace('compliance', 'jobs'))).toBe('jobs');
  });
});

describe('orgAgnosticPatchesHash with a filter that cannot be read', () => {
  it.each([['compliance', 'devices'], ['vendor-updates', 'vendor']])('keeps it as it is on %s', (tab, prefix) => {
    for (const raw of ['broken', 'old:state=bogus&lane=x', 'a b,c']) {
      const kept = orgAgnosticPatchesHash(`#${tab}&${prefix}.filters=${encodeURIComponent(raw)}&${prefix}.page=3`)!;
      expect(kept.startsWith(`${tab}&`)).toBe(true);
      expect(kept).not.toContain('page');
      expect(parseListHash(kept, { hashPrefix: prefix, knownTabs: PATCHES_TABS }).unreadableFilter).toBe(raw);
    }
    expect(orgAgnosticPatchesHash(`#jobs&${prefix}.filters=broken`)).toBe('jobs');
  });

  it('keeps a vendor state it does not know, for the tab to hold on', () => {
    expect(orgAgnosticPatchesHash('#vendor-updates&state=bogus&lane=dell')).toBe('vendor-updates&state=bogus&lane=dell');
  });
});

describe('orgAgnosticPatchesHash with the Vendor updates list’s filter', () => {
  const hashOf = (conditions: unknown[], rest = '') =>
    `#vendor-updates&vendor.filters=${encodeListFilter({ operator: 'AND', conditions } as never)}${rest}`;
  const failing = { field: 'oemUpdate.state', operator: 'equals', value: 'failing' };
  const dell = { field: 'oemUpdate.lane', operator: 'equals', value: 'dell' };

  it('keeps a filter on the projection’s fields, and drops the page and sort', () => {
    const hash = hashOf([failing, dell], '&vendor.page=2&vendor.sort=hostname.asc');
    expect(orgAgnosticPatchesHash(hash)).toBe(hash.slice(1, hash.indexOf('&vendor.page')));
  });

  it('drops a filter that names something of the organization being left', () => {
    expect(orgAgnosticPatchesHash(hashOf([failing, { field: 'siteId', operator: 'equals', value: 's1' }]))).toBe('vendor-updates');
  });

  it('does not carry the filter to another tab', () => {
    expect(orgAgnosticPatchesHash(hashOf([failing]).replace('vendor-updates', 'jobs'))).toBe('jobs');
  });

  it('is not the compliance list’s filter', () => {
    expect(orgAgnosticPatchesHash(hashOf([failing]).replace('vendor-updates', 'compliance'))).toBe('compliance');
  });
});

describe('the Missing apps tab (#14132)', () => {
  it('reads the tab and keeps it across an org switch', () => {
    expect(parsePatchesHash('#missing-apps')).toMatchObject({ tab: 'missing-apps' });
    expect(orgAgnosticPatchesHash('#missing-apps')).toBe('missing-apps');
  });
});

describe('the Held versions tab (#14134)', () => {
  it('reads the tab and keeps it across an org switch', () => {
    expect(parsePatchesHash('#held-versions')).toMatchObject({ tab: 'held-versions' });
    expect(orgAgnosticPatchesHash('#held-versions')).toBe('held-versions');
  });

  it('is not mistaken for the patches tab and takes no selection', () => {
    expect(parsePatchesHash('#patches')).toMatchObject({ tab: 'patches' });
    expect(parsePatchesHash('#held-versions')).toMatchObject({ tab: 'held-versions', selection: null });
  });
});

describe('the held filter (#13079)', () => {
  const ring = '11111111-1111-4111-8111-111111111111';

  it('round-trips the ring, with and without an open patch', () => {
    expect(encodePatchListHash({ heldRingId: ring })).toBe(`#patches&held=${ring}`);
    expect(parsePatchesHash(encodePatchListHash({ heldRingId: ring, patchId: 'p1' })))
      .toMatchObject({ tab: 'patches', selection: 'p1', heldRingId: ring });
    expect(encodePatchListHash({})).toBe('#patches');
  });

  it('is only a filter of the patches tab, and only for a ring id', () => {
    expect(parsePatchesHash(`#compliance&held=${ring}`).heldRingId).toBeNull();
    expect(parsePatchesHash('#patches&held=../devices').heldRingId).toBeNull();
    expect(parsePatchesHash('#patches').heldRingId).toBeNull();
  });

  it('does not follow an organization switch', () => {
    expect(orgAgnosticPatchesHash(`#patches&held=${ring}`)).toBe(`patches&ring=${ring}`);
  });
});
