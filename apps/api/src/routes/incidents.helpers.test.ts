import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  severityRankToLabel,
  resolveFindingLinkOut,
  buildIncidentFeedQueries,
  buildIncidentFeed,
  foldLegs,
} from './incidents.helpers';
import type { AuthContext } from '../middleware/auth';
import { withHostTimeZone } from '../testUtils/hostTimeZone';

// Minimal org-scoped auth for the DB-less build guard. buildIncidentFeedQueries
// only reads auth.scope / auth.orgId via resolveOrgFilter, so the rest is unused.
const orgAuth = {
  scope: 'organization',
  orgId: '22222222-2222-4222-8222-222222222222',
} as unknown as AuthContext;

describe('severityRankToLabel', () => {
  it('maps rank 1..4 to p1..p4 and clamps unknown to p3', () => {
    expect(severityRankToLabel(1)).toBe('p1');
    expect(severityRankToLabel(2)).toBe('p2');
    expect(severityRankToLabel(3)).toBe('p3');
    expect(severityRankToLabel(4)).toBe('p4');
    expect(severityRankToLabel(99)).toBe('p3');
  });
});

describe('resolveFindingLinkOut', () => {
  it('returns the stored portal url when present', () => {
    expect(resolveFindingLinkOut({ portalUrl: 'https://huntress.io/x' })).toBe('https://huntress.io/x');
  });
  it('returns null when no url is derivable', () => {
    expect(resolveFindingLinkOut(null)).toBeNull();
  });
});

// DB-less build guard. This is the exact failure mode that made GET
// /incidents/feed non-functional: without `.as('<key>')` aliases on the union
// legs, drizzle throws synchronously at query-BUILD time ("you tried to
// reference 'kind' field from a subquery ... but it doesn't have an alias");
// and the old `.orderBy(sql`detected_at desc`)` referenced an unquoted
// identifier that Postgres folds to lowercase ("column 'detected_at' does not
// exist"). `.toSQL()` builds the statement synchronously without a DB
// connection, so this runs in the normal unit suite.
describe('buildIncidentFeedQueries (DB-less build guard)', () => {
  const params = { limit: 50, offset: 0, hasDevicesRead: true, allowedDeviceIds: null, allowedSiteIds: null } as const;

  it('builds the union feed query without throwing', () => {
    expect(() => buildIncidentFeedQueries(orgAuth, params)).not.toThrow();
    const built = buildIncidentFeedQueries(orgAuth, params);
    expect(built).not.toBeNull();
  });

  it('aliases every union-leg field (regression: missing .as() throws at build time)', () => {
    const built = buildIncidentFeedQueries(orgAuth, params)!;
    const { sql } = built.rowsQuery.toSQL();
    for (const key of [
      'kind',
      'source',
      'sourceId',
      'title',
      'rank',
      'edrStatus',
      'status',
      'deviceId',
      'detectedAt',
      'trackedIncidentId',
      'details',
    ]) {
      expect(sql).toContain(`as "${key}"`);
    }
  });

  it('orders by the quoted aliased columns, not unquoted detected_at', () => {
    const built = buildIncidentFeedQueries(orgAuth, params)!;
    const { sql } = built.rowsQuery.toSQL();
    expect(sql).toContain('order by');
    expect(sql).toContain('"rank"');
    expect(sql).toContain('"detectedAt"');
    // The pre-fix bug: an unquoted detected_at identifier in the ORDER BY.
    expect(sql).not.toMatch(/order by[^()]*\bdetected_at\b/);
  });

  it('returns null when kind/source filters exclude every leg', () => {
    // kind=tracked + source=huntress is contradictory → no legs.
    const built = buildIncidentFeedQueries(orgAuth, {
      ...params,
      kind: 'tracked',
      source: 'huntress',
    });
    expect(built).toBeNull();
  });

  // FIX 1 (CRITICAL): site-level RBAC. A site-restricted caller's allowed device
  // ids must be pushed onto the huntress + s1 legs as the same null-device-OR-
  // in-list predicate the dedicated EDR routes use, so they cannot read EDR
  // findings for devices outside their sites via the feed.
  it('applies the site-allowlist predicate to the huntress and s1 legs when site-restricted', () => {
    const built = buildIncidentFeedQueries(orgAuth, {
      ...params,
      hasDevicesRead: true,
      allowedDeviceIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    })!;
    const { sql } = built.rowsQuery.toSQL();
    // null-device carve-out + device-id IN (...) narrowing (mirrors EDR routes).
    expect(sql).toContain('"device_id" is null');
    expect(sql).toMatch(/"device_id" in \(/);
  });

  it('does not add a site predicate when the caller is not site-restricted', () => {
    const built = buildIncidentFeedQueries(orgAuth, {
      ...params,
      hasDevicesRead: true,
      allowedDeviceIds: null,
    })!;
    const { sql } = built.rowsQuery.toSQL();
    // The EDR legs still project device_id (select list), but no WHERE predicate
    // narrows on it — so the broad feed is not over-restricted.
    expect(sql).not.toContain('"device_id" is null');
    expect(sql).not.toMatch(/"device_id" in \(/);
  });

  // FIX 2: devices:read gate. A caller with alerts:read but not devices:read
  // sees only native tracked incidents — the raw EDR finding legs are omitted.
  it('omits the huntress and s1 legs entirely when the caller lacks devices:read', () => {
    const built = buildIncidentFeedQueries(orgAuth, {
      ...params,
      hasDevicesRead: false,
    })!;
    const { sql } = built.rowsQuery.toSQL();
    expect(sql).toContain('"incidents"');
    expect(sql).not.toContain('huntress_incidents');
    expect(sql).not.toContain('s1_threats');
  });

  it('yields an empty feed (null) when a no-devices-read caller filters to source=huntress', () => {
    const built = buildIncidentFeedQueries(orgAuth, {
      ...params,
      hasDevicesRead: false,
      source: 'huntress',
    });
    expect(built).toBeNull();
  });
});

// #8166 A3: the EDR-framework leg (edr_detections) with the D14 site rule.
// A Huntress finding keeps the device id it was reported against. After that
// device moves to another organization, the feed must not hand out that id for
// this organization's finding, and a site-restricted caller's allowlist must not
// match it through the stored link.
describe('buildIncidentFeedQueries — Huntress device link stays inside the finding org', () => {
  const params = { limit: 50, offset: 0, hasDevicesRead: true, allowedDeviceIds: null, allowedSiteIds: null } as const;
  const ORG_EQ = '"devices"."org_id" = "huntress_incidents"."org_id"';

  it('projects the device id only while the device is in the finding org', () => {
    const { sql } = buildIncidentFeedQueries(orgAuth, { ...params, source: 'huntress' })!.rowsQuery.toSQL();
    const projection = sql.slice(0, sql.indexOf(' as "deviceId"'));
    expect(projection).toContain(ORG_EQ);
  });

  it('matches the site allowlist only against a device in the finding org', () => {
    const { sql } = buildIncidentFeedQueries(orgAuth, {
      ...params,
      source: 'huntress',
      allowedDeviceIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    })!.rowsQuery.toSQL();
    const where = sql.slice(sql.indexOf(' where '));
    expect(where).toMatch(/"huntress_incidents"\."device_id" in \(/);
    expect(where).toContain(ORG_EQ);
  });
});

describe('buildIncidentFeedQueries — tracked leg site narrowing', () => {
  const params = { limit: 50, offset: 0, hasDevicesRead: true, allowedDeviceIds: null, allowedSiteIds: null } as const;
  const SITE = '55555555-5555-4555-8555-555555555555';

  it('a site-restricted caller sees only tracked incidents naming a device in its sites, or no device of the org', () => {
    const auth = { ...orgAuth, allowedSiteIds: [SITE] } as unknown as AuthContext;
    const { sql, params: bound } = buildIncidentFeedQueries(auth, { ...params, kind: 'tracked' })!.rowsQuery.toSQL();
    expect(sql).toContain('lower("incidents"."affected_devices"::text)::jsonb @> jsonb_build_array');
    expect(sql).toContain('"devices"."site_id" in');
    expect(sql).toMatch(/not exists \(select 1 from "devices" where \("devices"."org_id" = "incidents"."org_id" and lower/);
    // The row's device id is the first named device in the caller's sites.
    expect(sql).toContain('jsonb_array_elements_text("incidents"."affected_devices")');
    expect(bound).toContain(SITE);
  });

  it('an unrestricted caller gets no device predicate on the tracked leg', () => {
    const { sql } = buildIncidentFeedQueries(orgAuth, { ...params, kind: 'tracked' })!.rowsQuery.toSQL();
    expect(sql).not.toContain('"devices"');
  });
});

describe('buildIncidentFeedQueries — EDR provider framework leg (#8166)', () => {
  const base = { limit: 50, offset: 0, hasDevicesRead: true, allowedDeviceIds: null, allowedSiteIds: null } as const;
  const sqlOf = (p: Record<string, unknown>) => buildIncidentFeedQueries(orgAuth, { ...base, ...p } as never)!.rowsQuery.toSQL();

  it('includes the EDR leg by default, live rows only, deduped against promoted incidents', () => {
    const { sql } = sqlOf({});
    expect(sql).toContain('"edr_detections"');
    expect(sql).toContain('"detached_at" is null');
    expect(sql).toMatch(/source_type = 'edr_detection' AND i\.source_ref = "edr_detections"\."id"::text/);
    // Vendor jsonb never reaches the feed.
    expect(sql).not.toMatch(/"edr_detections"\."details"/);
  });

  it('source=<provider key> includes only the EDR leg, filtered to that provider', () => {
    const { sql, params } = sqlOf({ source: 'bitdefender' });
    expect(sql).toContain('"edr_detections"');
    expect(sql).not.toContain('from "incidents"');
    expect(sql).not.toContain('huntress_incidents');
    expect(sql).not.toContain('s1_threats');
    expect(sql).toContain('"edr_detections"."provider" = $');
    expect(params).toContain('bitdefender');
  });

  it('source=huntress, source=breeze and kind=tracked exclude the EDR leg', () => {
    for (const p of [{ source: 'huntress' }, { source: 'breeze' }, { kind: 'tracked' }]) {
      expect(sqlOf(p).sql).not.toContain('"edr_detections"');
    }
  });

  it('omits the EDR leg without devices:read', () => {
    expect(sqlOf({ hasDevicesRead: false }).sql).not.toContain('"edr_detections"');
    expect(buildIncidentFeedQueries(orgAuth, { ...base, hasDevicesRead: false, source: 'bitdefender' } as never)).toBeNull();
  });

  it('unrestricted caller: no site predicate on the EDR leg', () => {
    const { sql } = sqlOf({});
    expect(sql).not.toContain('"device_detached_at"');
    expect(sql).not.toContain('"last_site_id"');
  });

  it('site-restricted caller: device branch, never-linked branch and detached-last-site branch', () => {
    const { sql } = sqlOf({
      allowedDeviceIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
      allowedSiteIds: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'],
    });
    expect(sql).toMatch(/"edr_detections"\."breeze_device_id" in \(/);
    expect(sql).toMatch(/"edr_detections"\."breeze_device_id" is null and "edr_detections"\."device_detached_at" is null/);
    expect(sql).toMatch(/"edr_detections"\."device_detached_at" is not null and "edr_detections"\."last_site_id" in \(/);
  });

  it('site-restricted caller with empty allowlists: never-linked rows only, no empty IN ()', () => {
    const { sql } = sqlOf({ allowedDeviceIds: [], allowedSiteIds: [] });
    expect(sql).toMatch(/"edr_detections"\."breeze_device_id" is null and "edr_detections"\."device_detached_at" is null/);
    expect(sql).not.toMatch(/"edr_detections"\."breeze_device_id" in \(/);
    expect(sql).not.toMatch(/"last_site_id" in \(/);
    expect(sql).not.toMatch(/in \(\)/);
  });
});

// #8166 A2: the per-combination ternary became a leg list. Every one of the
// 2^5 include combinations must keep the included legs, in order, and drop
// none; zero legs is an empty feed (null).
describe('foldLegs', () => {
  const KEYS = ['tracked', 'huntress', 's1', 'edr', 'defender'] as const;
  it.each(Array.from({ length: 32 }, (_, m) => m))('include mask %i', (mask) => {
    const legs = KEYS.map((key, i) => ({ key, include: !!(mask & (1 << i)), query: { __leg: key } }));
    const included = legs.filter((l) => l.include).map((l) => l.query);
    const out = foldLegs(legs, (queries: unknown[]) => ({ union: queries }));
    if (included.length === 0) expect(out).toBeNull();
    else if (included.length === 1) expect(out).toBe(included[0]);
    else expect(out).toEqual({ union: included });
  });
});

describe('buildIncidentFeed detectedAt parsing', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(['America/Denver', 'Asia/Tokyo'] as const)(
    'reads offsetless detectedAt text as UTC on a %s host',
    async (zone) => {
      const feedParams = { limit: 50, offset: 0, hasDevicesRead: true, allowedDeviceIds: null, allowedSiteIds: null } as const;
      const built = buildIncidentFeedQueries(orgAuth, feedParams)!;
      // Stand in for the driver: the union feed hands back detectedAt as raw
      // offsetless text (the leg columns are timestamp WITHOUT time zone).
      const proto = Object.getPrototypeOf(built.rowsQuery);
      vi.spyOn(proto, '_prepare').mockImplementation(function (this: { toSQL(): { sql: string } }) {
        const isCount = this.toSQL().sql.includes('count(*)');
        return {
          execute: async () =>
            isCount
              ? [{ count: 1 }]
              : [
                  {
                    kind: 'tracked',
                    source: 'breeze',
                    sourceId: 'inc-1',
                    title: 't',
                    rank: 1,
                    edrStatus: null,
                    status: 'new',
                    deviceId: null,
                    detectedAt: '2026-08-25 18:34:15.123',
                    trackedIncidentId: null,
                    details: null,
                  },
                ],
        };
      });

      await withHostTimeZone(zone, async () => {
        const feed = await buildIncidentFeed(orgAuth, feedParams);
        expect(feed.rows[0]!.detectedAt).toBe('2026-08-25T18:34:15.123Z');
      });
    }
  );
});
