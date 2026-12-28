import { describe, expect, it } from 'vitest';

import { normalizePatch, normalizeRing } from './patchHelpers';

// #13529: the details drawer needs the category to keep a macOS major upgrade
// out of its auto-approval projection.
describe('normalizePatch — decisions', () => {
  it('carries the deferral date and the ring\'s own approval', () => {
    expect(normalizePatch({ id: 'p1', title: 'KB1', approvalStatus: 'deferred', deferUntil: '2099-01-02T03:04:00.000Z' }, 0))
      .toMatchObject({ approvalStatus: 'deferred', deferUntil: '2099-01-02T03:04:00.000Z' });
    expect(normalizePatch({ id: 'p1', title: 'KB1', approvalStatus: 'pending', approvedByRing: true }, 0).approvedByRing).toBe(true);
    expect(normalizePatch({ id: 'p1', title: 'KB1' }, 0)).toMatchObject({ deferUntil: null, approvedByRing: false });
  });
});

describe('normalizePatch — category', () => {
  it('keeps a non-blank category string and drops anything else', () => {
    expect(normalizePatch({ id: 'p1', title: 'macOS Tahoe 26', category: 'feature' }, 0).category).toBe('feature');
    expect(normalizePatch({ id: 'p1', title: 'KB1', category: '  ' }, 0).category).toBeNull();
    expect(normalizePatch({ id: 'p1', title: 'KB1', category: 3 }, 0).category).toBeNull();
    expect(normalizePatch({ id: 'p1', title: 'KB1' }, 0).category).toBeNull();
  });
});

// #2215: rows from endpoints that omit the derived scalar `os` (historically
// the ring-scoped patches endpoint) must fall back to the raw osTypes[] array
// instead of rendering every row as "Unknown".
describe('normalizePatch — os resolution (#2215)', () => {
  it('prefers the scalar os field when present', () => {
    const patch = normalizePatch({ id: 'p1', title: 'KB1', os: 'windows', osTypes: ['linux'] }, 0);
    expect(patch.os).toBe('Windows');
  });

  it('falls back to osTypes[0] when no scalar os field is present', () => {
    const patch = normalizePatch({ id: 'p1', title: 'KB1', osTypes: ['macos'] }, 0);
    expect(patch.os).toBe('macOS');
  });

  it('falls back to snake_case os_types[0] as well', () => {
    const patch = normalizePatch({ id: 'p1', title: 'KB1', os_types: ['linux'] }, 0);
    expect(patch.os).toBe('Linux');
  });

  it('renders Unknown when osTypes is empty and no scalar os exists', () => {
    expect(normalizePatch({ id: 'p1', title: 'KB1', osTypes: [] }, 0).os).toBe('Unknown');
    expect(normalizePatch({ id: 'p1', title: 'KB1' }, 0).os).toBe('Unknown');
  });

  it("renders the API's literal 'unknown' with Unknown casing", () => {
    // inferPatchOs returns the literal string 'unknown' when it can't resolve
    // an OS — it must not leak through lowercase.
    expect(normalizePatch({ id: 'p1', title: 'KB1', os: 'unknown' }, 0).os).toBe('Unknown');
  });
});

// #3758: normalizeSeverity must not silently coerce a missing/unrecognized
// severity to 'low' — that actively mislabels unrated patches instead of
// just failing to label them.
describe('normalizePatch severity (#3758)', () => {
  it('maps a null severity to "unrated", not "low"', () => {
    const patch = normalizePatch({ id: 'p1', title: 'KB123', severity: null }, 0);
    expect(patch.severity).toBe('unrated');
  });

  it('maps a missing severity field to "unrated"', () => {
    const patch = normalizePatch({ id: 'p1', title: 'KB123' }, 0);
    expect(patch.severity).toBe('unrated');
  });

  it('maps the literal "unknown" severity to "unrated"', () => {
    const patch = normalizePatch({ id: 'p1', title: 'KB123', severity: 'unknown' }, 0);
    expect(patch.severity).toBe('unrated');
  });

  it('maps "unknown" case-insensitively (e.g. "UNKNOWN") to "unrated"', () => {
    const patch = normalizePatch({ id: 'p1', title: 'KB123', severity: 'UNKNOWN' }, 0);
    expect(patch.severity).toBe('unrated');
  });

  it('maps any other unrecognized severity string to "unrated", not "low"', () => {
    const patch = normalizePatch({ id: 'p1', title: 'KB123', severity: 'urgent' }, 0);
    expect(patch.severity).toBe('unrated');
  });

  it('still maps recognized severities correctly', () => {
    expect(normalizePatch({ id: 'p1', title: 't', severity: 'critical' }, 0).severity).toBe('critical');
    expect(normalizePatch({ id: 'p1', title: 't', severity: 'high' }, 0).severity).toBe('important');
    expect(normalizePatch({ id: 'p1', title: 't', severity: 'medium' }, 0).severity).toBe('moderate');
    expect(normalizePatch({ id: 'p1', title: 't', severity: 'low' }, 0).severity).toBe('low');
  });
});

// #1317: normalizeRing must coerce the ring's stored autoApprove JSONB into the
// typed editor shape, tolerant of legacy values the API may still return.
describe('normalizeRing — autoApprove normalization (#1317)', () => {
  it('defaults a missing autoApprove to disabled', () => {
    const ring = normalizeRing({ id: 'r1', name: 'Default' });
    expect(ring.autoApprove).toEqual({
      enabled: false,
      severities: [],
      deferralDays: 0,
      thirdPartyApps: false,
      thirdPartyDeferralDays: null,
      autoApproveUnrated: false,
    });
  });

  it('coerces a legacy {} autoApprove to disabled', () => {
    const ring = normalizeRing({ id: 'r1', name: 'Default', autoApprove: {} });
    expect(ring.autoApprove).toEqual({
      enabled: false,
      severities: [],
      deferralDays: 0,
      thirdPartyApps: false,
      thirdPartyDeferralDays: null,
      autoApproveUnrated: false,
    });
  });

  it('coerces a legacy boolean true to enabled with no severity filter', () => {
    const ring = normalizeRing({ id: 'r1', name: 'Default', autoApprove: true });
    expect(ring.autoApprove).toEqual({
      enabled: true,
      severities: [],
      deferralDays: 0,
      thirdPartyApps: false,
      thirdPartyDeferralDays: null,
      autoApproveUnrated: false,
    });
  });

  it('passes through a typed autoApprove gate and drops unknown severities', () => {
    const ring = normalizeRing({
      id: 'r1',
      name: 'Broad',
      autoApprove: {
        enabled: true,
        severities: ['critical', 'bogus', 'low'],
        deferralDays: 5,
        thirdPartyApps: false,
        thirdPartyDeferralDays: null,
      },
    });
    expect(ring.autoApprove).toEqual({
      enabled: true,
      severities: ['critical', 'low'],
      deferralDays: 5,
      thirdPartyApps: false,
      thirdPartyDeferralDays: null,
      autoApproveUnrated: false,
    });
  });

  it('treats a present-but-invalid deferralDays as disabled (mirrors the API fail-closed parse)', () => {
    // The evaluator disables such a row entirely; showing it as an enabled
    // 0-day hold would let a save silently resurrect config the API refused.
    expect(
      normalizeRing({ id: 'r1', name: 'x', autoApprove: { enabled: true, severities: ['low'], deferralDays: -3, thirdPartyApps: false } })
        .autoApprove
    ).toEqual({ enabled: false, severities: [], deferralDays: 0, thirdPartyApps: false, thirdPartyDeferralDays: null, autoApproveUnrated: false });
    expect(
      normalizeRing({ id: 'r1', name: 'x', autoApprove: { enabled: true, severities: ['low'], deferralDays: 1.5, thirdPartyApps: false } })
        .autoApprove
    ).toEqual({ enabled: false, severities: [], deferralDays: 0, thirdPartyApps: false, thirdPartyDeferralDays: null, autoApproveUnrated: false });
    // Absent stays fine (0 = no hold).
    expect(
      normalizeRing({ id: 'r1', name: 'x', autoApprove: { enabled: true, severities: ['low'], thirdPartyApps: false } })
        .autoApprove
    ).toMatchObject({ enabled: true, severities: ['low'], deferralDays: 0 });
  });

  it('preserves parked severities on a well-formed DISABLED row (editor divergence from the evaluator)', () => {
    expect(
      normalizeRing({ id: 'r1', name: 'x', autoApprove: { enabled: false, severities: ['critical'], deferralDays: 3 } })
        .autoApprove
    ).toMatchObject({ enabled: false, severities: ['critical'], deferralDays: 3 });
  });

  // The editor round-trips this object straight back into the ring PATCH body,
  // so a dropped field is a silently reverted policy (#spec 2026-08-04).
  it('round-trips an explicit third-party gate in both states', () => {
    expect(
      normalizeRing({
        id: 'r1',
        name: 'Apps',
        autoApprove: {
          enabled: true,
          severities: [],
          deferralDays: 0,
          thirdPartyApps: true,
          thirdPartyDeferralDays: 3,
        },
      }).autoApprove
    ).toEqual({
      enabled: true,
      severities: [],
      deferralDays: 0,
      thirdPartyApps: true,
      thirdPartyDeferralDays: 3,
      autoApproveUnrated: false,
    });

    expect(
      normalizeRing({
        id: 'r1',
        name: 'OS only',
        autoApprove: {
          enabled: true,
          severities: ['critical'],
          deferralDays: 2,
          thirdPartyApps: false,
          thirdPartyDeferralDays: 0,
        },
      }).autoApprove
    ).toEqual({
      enabled: true,
      severities: ['critical'],
      deferralDays: 2,
      thirdPartyApps: false,
      thirdPartyDeferralDays: 0,
      autoApproveUnrated: false,
    });
  });

  // Mirrors parseRingAutoApprove: a pre-gate ring auto-approved third-party
  // updates whenever it auto-approved anything, so an absent key derives from
  // the (filtered) severity list rather than defaulting to off.
  it('derives thirdPartyApps from severities when the key is absent (legacy rows)', () => {
    expect(
      normalizeRing({
        id: 'r1',
        name: 'Legacy on',
        autoApprove: { enabled: true, severities: ['critical'], deferralDays: 0 },
      }).autoApprove
    ).toMatchObject({ thirdPartyApps: true, thirdPartyDeferralDays: null });

    expect(
      normalizeRing({
        id: 'r1',
        name: 'Legacy off',
        autoApprove: { enabled: true, severities: [], deferralDays: 0 },
      }).autoApprove
    ).toMatchObject({ thirdPartyApps: false });

    // Only recognized severities count — an all-bogus list derives off.
    expect(
      normalizeRing({
        id: 'r1',
        name: 'Legacy bogus',
        autoApprove: { enabled: true, severities: ['bogus'], deferralDays: 0 },
      }).autoApprove
    ).toMatchObject({ thirdPartyApps: false });
  });

  it('coerces a non-boolean thirdPartyApps to false, but a present-but-invalid hold disables the row', () => {
    // A non-boolean thirdPartyApps is present-but-invalid → false (never derived).
    expect(
      normalizeRing({
        id: 'r1',
        name: 'x',
        autoApprove: { enabled: true, severities: ['critical'], deferralDays: 0, thirdPartyApps: 'yes' },
      }).autoApprove
    ).toMatchObject({ thirdPartyApps: false });

    // Present-but-invalid holds disable the row (mirrors the API fail-closed
    // parse — coercing to "inherit" would show a valid-looking editor state
    // for config the evaluator refuses). Explicit null stays inherit.
    for (const bad of [-1, 366, 1.5, '3']) {
      expect(
        normalizeRing({
          id: 'r1',
          name: 'x',
          autoApprove: {
            enabled: true,
            severities: [],
            deferralDays: 0,
            thirdPartyApps: true,
            thirdPartyDeferralDays: bad,
          },
        }).autoApprove
      ).toEqual({ enabled: false, severities: [], deferralDays: 0, thirdPartyApps: false, thirdPartyDeferralDays: null, autoApproveUnrated: false });
    }
    expect(
      normalizeRing({
        id: 'r1',
        name: 'x',
        autoApprove: { enabled: true, severities: [], deferralDays: 0, thirdPartyApps: true, thirdPartyDeferralDays: null },
      }).autoApprove
    ).toEqual({ enabled: true, severities: [], deferralDays: 0, thirdPartyApps: true, thirdPartyDeferralDays: null, autoApproveUnrated: false });
  });
});

describe('normalizeRing autoApprove.autoApproveUnrated (#3758)', () => {
  it('defaults to false when absent from the stored auto_approve object', () => {
    const ring = normalizeRing({ id: 'r1', name: 'Ring 1', autoApprove: { enabled: true, severities: ['critical'] } });
    expect(ring.autoApprove?.autoApproveUnrated).toBe(false);
  });

  it('passes through an explicit true', () => {
    const ring = normalizeRing({
      id: 'r1', name: 'Ring 1',
      autoApprove: { enabled: true, severities: ['critical'], autoApproveUnrated: true },
    });
    expect(ring.autoApprove?.autoApproveUnrated).toBe(true);
  });
});

describe('normalizePatch — install failure overlay (#4223)', () => {
  it('carries a well-formed installFailure through', () => {
    const failure = { deviceCount: 2, error: 'preflight check "battery" failed', failedAt: '2026-08-29T18:00:00.000Z' };
    expect(normalizePatch({ id: 'p1', installFailure: failure }, 0).installFailure).toEqual(failure);
  });

  it('drops a null or malformed installFailure', () => {
    expect(normalizePatch({ id: 'p1', installFailure: null }, 0).installFailure).toBeUndefined();
    expect(normalizePatch({ id: 'p1', installFailure: { error: 'x' } }, 0).installFailure).toBeUndefined();
  });
});

// #7800: APT patches carry no release date. The row's createdAt is when the
// catalog first imported the patch, not when the vendor released it, so it
// must never stand in for the release date.
describe('normalizePatch releaseDate (#7800)', () => {
  it('leaves releaseDate empty when it is null, instead of using the import date', () => {
    const patch = normalizePatch(
      { id: 'p1', title: 'libssl3', releaseDate: null, createdAt: '2026-10-02T08:00:00.000Z' },
      0,
    );
    expect(patch.releaseDate).toBe('');
  });

  it('leaves releaseDate empty when it is absent, even with a createdAt present', () => {
    expect(normalizePatch({ id: 'p1', createdAt: '2026-09-30T08:00:00.000Z' }, 0).releaseDate).toBe('');
  });

  it('still uses a real release date from any of the accepted field names', () => {
    expect(normalizePatch({ id: 'p1', releaseDate: '2026-09-01', createdAt: '2026-10-02' }, 0).releaseDate).toBe('2026-09-01');
    expect(normalizePatch({ id: 'p1', releasedAt: '2026-09-02' }, 0).releaseDate).toBe('2026-09-02');
    expect(normalizePatch({ id: 'p1', release_date: '2026-09-03' }, 0).releaseDate).toBe('2026-09-03');
  });
});

// #8187: rings own application rules. The editor round-trips normalizeRing's
// output, so a malformed stored value must not reach the form.
describe('normalizeRing — appRules (#8187)', () => {
  it('passes a stored rule list through', () => {
    const appRules = [{ source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' }];
    expect(normalizeRing({ id: 'r1', name: 'Pilot', appRules }).appRules).toEqual(appRules);
  });

  it('coerces a missing or non-array value to []', () => {
    expect(normalizeRing({ id: 'r1', name: 'Pilot' }).appRules).toEqual([]);
    expect(normalizeRing({ id: 'r1', name: 'Pilot', appRules: 'x' }).appRules).toEqual([]);
    expect(normalizeRing({ id: 'r1', name: 'Pilot', appRules: { a: 1 } }).appRules).toEqual([]);
  });
});

describe('normalizePatch — outstanding device count (#8728)', () => {
  it('reads outstandingDeviceCount, including 0', () => {
    expect(normalizePatch({ id: 'p1', title: 'KB1', outstandingDeviceCount: 4 }, 0).outstandingDeviceCount).toBe(4);
    expect(normalizePatch({ id: 'p1', title: 'KB1', outstandingDeviceCount: 0 }, 0).outstandingDeviceCount).toBe(0);
  });

  it('leaves it undefined when the endpoint does not supply a number (e.g. the ring list)', () => {
    expect(normalizePatch({ id: 'p1', title: 'KB1' }, 0).outstandingDeviceCount).toBeUndefined();
    expect(normalizePatch({ id: 'p1', title: 'KB1', outstandingDeviceCount: '3' }, 0).outstandingDeviceCount).toBeUndefined();
  });
});

describe('normalizePatch — severitySource (#9387)', () => {
  it('carries a derived severity source through', () => {
    const patch = normalizePatch({ id: 'p1', title: 'KB1', severity: 'important', severitySource: 'derived' }, 0);
    expect(patch.severitySource).toBe('derived');
  });

  it('carries a vendor severity source through', () => {
    expect(normalizePatch({ id: 'p1', title: 'KB1', severity: 'critical', severitySource: 'vendor' }, 0).severitySource).toBe('vendor');
  });

  it('drops a missing or unrecognised source', () => {
    expect(normalizePatch({ id: 'p1', title: 'KB1', severity: 'important' }, 0).severitySource).toBeUndefined();
    expect(normalizePatch({ id: 'p1', title: 'KB1', severity: 'important', severitySource: null }, 0).severitySource).toBeUndefined();
    expect(normalizePatch({ id: 'p1', title: 'KB1', severity: 'important', severitySource: 'guess' }, 0).severitySource).toBeUndefined();
  });

  it('never marks an unrated patch as derived', () => {
    expect(normalizePatch({ id: 'p1', title: 'KB1', severity: 'unknown', severitySource: 'derived' }, 0).severitySource).toBeUndefined();
  });
});

describe('normalizePatch — catalog identity (#9533)', () => {
  it('carries externalId and version so same-title rows can be told apart', () => {
    const patch = normalizePatch({ id: 'p1', title: 'KB1', externalId: 'guid-1', version: '1.2' }, 0);
    expect(patch.externalId).toBe('guid-1');
    expect(patch.version).toBe('1.2');
    const bare = normalizePatch({ id: 'p2', title: 'KB2' }, 1);
    expect(bare.externalId).toBeUndefined();
    expect(bare.version).toBeNull();
  });
});
