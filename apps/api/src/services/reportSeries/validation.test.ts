import { describe, expect, it } from 'vitest';
import { REPORT_TYPES } from '@breeze/shared';
import { INTERNAL_REPORT_TYPES, PARTNER_ONLY_DELIVERY_REPORT_TYPES } from '../../routes/reports/schemas';
import { ReportSeriesError } from './errors';
import { assertSeriesConfigOrgAgnostic, assertSeriesTypeSupported, seriesConfigGroupIds } from './validation';

function codeOf(fn: () => void): string | null {
  try {
    fn();
    return null;
  } catch (err) {
    return err instanceof ReportSeriesError ? err.code : `unexpected:${String(err)}`;
  }
}

describe('assertSeriesTypeSupported', () => {
  it('admits exactly the org-executable, user-authored, non-business types', () => {
    const supported = REPORT_TYPES.filter((type) => codeOf(() => assertSeriesTypeSupported(type)) === null);
    expect([...supported].sort()).toEqual([
      'alert_summary',
      'backup_status',
      'compliance',
      'device_inventory',
      'executive_summary',
      'hardware_lifecycle',
      'performance',
      'security_compliance_posture',
      'software_inventory',
    ]);
  });

  it('refuses every system-authored type the routes treat as internal', () => {
    for (const type of INTERNAL_REPORT_TYPES) {
      expect(codeOf(() => assertSeriesTypeSupported(type))).toBe('series_type_unsupported');
    }
  });

  it('refuses every business (partner-only delivery) type', () => {
    for (const type of PARTNER_ONLY_DELIVERY_REPORT_TYPES) {
      expect(codeOf(() => assertSeriesTypeSupported(type))).toBe('series_type_unsupported');
    }
  });

  it('series refuses ticket_sla_performance (managed_evidence)', () => {
    let body: unknown;
    try {
      assertSeriesTypeSupported('ticket_sla_performance');
    } catch (err) {
      body = (err as { body?: unknown }).body;
    }
    expect(codeOf(() => assertSeriesTypeSupported('ticket_sla_performance'))).toBe('series_type_unsupported');
    expect(body).toEqual({ type: 'ticket_sla_performance', reason: 'managed_evidence' });
  });

  it('refuses managed-evidence types and unknown strings', () => {
    for (const type of ['threat_detection_review', 'endpoint_management_review', 'vulnerability_management', 'identity_access_review', 'nope']) {
      expect(codeOf(() => assertSeriesTypeSupported(type))).toBe('series_type_unsupported');
    }
  });
});

describe('assertSeriesConfigOrgAgnostic', () => {
  it.each([
    [{ filters: { siteIds: ['11111111-1111-4111-8111-111111111111'] } }, 'filters.siteIds'],
    [{ filters: { deviceIds: ['11111111-1111-4111-8111-111111111111'] } }, 'filters.deviceIds'],
    [{ filters: { groupIds: ['g'] } }, 'filters.groupIds'],
    [{ sites: ['11111111-1111-4111-8111-111111111111'] }, 'sites'],
    [{ siteIds: ['s'] }, 'siteIds'],
    [{ deviceIds: ['d'] }, 'deviceIds'],
    [{ deviceGroupIds: ['g'] }, 'deviceGroupIds'],
    [{ orgId: '11111111-1111-4111-8111-111111111111' }, 'orgId'],
    [{ orgIds: ['o'] }, 'orgIds'],
    // W04 Review Focus #3: the builder's legacy filter round-trip and its
    // per-condition site field also name one org's objects.
    [{ legacyFilters: { deviceIds: ['d'] } }, 'legacyFilters.deviceIds'],
    [{ legacyFilters: { siteIds: ['s'] } }, 'legacyFilters.siteIds'],
    [{ filterConditions: [{ id: 'f1', logic: 'and', field: 'siteId', operator: 'is', value: 's' }] }, 'filterConditions.siteId'],
    [{ filterConditions: [{ id: 'f1', logic: 'and', field: 'site', operator: 'equals', value: 'HQ' }] }, 'filterConditions.site'],
  ])('refuses %j naming %s', (config, key) => {
    try {
      assertSeriesConfigOrgAgnostic(config);
      throw new Error('expected a refusal');
    } catch (err) {
      expect(err).toBeInstanceOf(ReportSeriesError);
      expect((err as ReportSeriesError).code).toBe('series_config_org_specific');
      expect((err as ReportSeriesError).status).toBe(400);
      expect((err as ReportSeriesError).body).toEqual({ key });
    }
  });

  it.each([
    [undefined],
    [{}],
    [{ filters: {} }],
    [{ filters: { siteIds: [] } }],
    [{ sites: [] }],
    [{ filters: { osTypes: ['windows'], severity: ['critical'] }, dateRange: { preset: 'last_30_days' }, columns: ['hostname'] }],
    [{ legacyFilters: {} , filterConditions: [{ id: 'f1', logic: 'and', field: 'severity', operator: 'is', value: 'critical' }] }],
  ])('admits an org-agnostic config %j', (config) => {
    expect(() => assertSeriesConfigOrgAgnostic(config)).not.toThrow();
  });

  it('refuses a non-object config', () => {
    expect(codeOf(() => assertSeriesConfigOrgAgnostic(['x']))).toBe('series_config_org_specific');
  });
});

describe('filters.groupIds and partner-wide groups (#13138 ruling R1)', () => {
  const PARTNER_GROUP = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const PARTNER_GROUP_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const ORG_GROUP = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const partnerGroupIds = new Set([PARTNER_GROUP, PARTNER_GROUP_2]);
  const keyOf = (fn: () => void): unknown => {
    try {
      fn();
      return null;
    } catch (err) {
      expect((err as ReportSeriesError).code).toBe('series_config_org_specific');
      return (err as ReportSeriesError).body;
    }
  };

  it('filters.groupIds passes when every id is in partnerGroupIds, else series_config_org_specific', () => {
    expect(keyOf(() => assertSeriesConfigOrgAgnostic({ filters: { groupIds: [PARTNER_GROUP, PARTNER_GROUP_2] } }, { partnerGroupIds }))).toBeNull();
    // Ids compare case-insensitively.
    expect(keyOf(() => assertSeriesConfigOrgAgnostic({ filters: { groupIds: [PARTNER_GROUP.toUpperCase()] } }, { partnerGroupIds }))).toBeNull();
    expect(keyOf(() => assertSeriesConfigOrgAgnostic({ filters: { groupIds: [PARTNER_GROUP, ORG_GROUP] } }, { partnerGroupIds })))
      .toEqual({ key: 'filters.groupIds' });
    // No set: every group is refused, as before.
    expect(keyOf(() => assertSeriesConfigOrgAgnostic({ filters: { groupIds: [PARTNER_GROUP] } }))).toEqual({ key: 'filters.groupIds' });
    // A malformed value is refused rather than read as an empty list.
    expect(keyOf(() => assertSeriesConfigOrgAgnostic({ filters: { groupIds: 'x' } }, { partnerGroupIds }))).toEqual({ key: 'filters.groupIds' });
  });

  it('legacyFilters.groupIds follows the same rule', () => {
    expect(keyOf(() => assertSeriesConfigOrgAgnostic({ legacyFilters: { groupIds: [PARTNER_GROUP] } }, { partnerGroupIds }))).toBeNull();
    expect(keyOf(() => assertSeriesConfigOrgAgnostic({ legacyFilters: { groupIds: [ORG_GROUP] } }, { partnerGroupIds })))
      .toEqual({ key: 'legacyFilters.groupIds' });
  });

  it('top-level groupIds, deviceGroupIds and a groupId condition stay refused even for a partner group', () => {
    expect(keyOf(() => assertSeriesConfigOrgAgnostic({ groupIds: [PARTNER_GROUP] }, { partnerGroupIds }))).toEqual({ key: 'groupIds' });
    expect(keyOf(() => assertSeriesConfigOrgAgnostic({ deviceGroupIds: [PARTNER_GROUP] }, { partnerGroupIds }))).toEqual({ key: 'deviceGroupIds' });
    expect(keyOf(() => assertSeriesConfigOrgAgnostic({ filters: { deviceGroupIds: [PARTNER_GROUP] } }, { partnerGroupIds })))
      .toEqual({ key: 'filters.deviceGroupIds' });
    expect(keyOf(() => assertSeriesConfigOrgAgnostic(
      { filterConditions: [{ id: 'f1', logic: 'and', field: 'groupId', operator: 'is', value: PARTNER_GROUP }] },
      { partnerGroupIds },
    ))).toEqual({ key: 'filterConditions.groupId' });
  });

  it('seriesConfigGroupIds lists the filters and legacyFilters group ids, lower-cased and distinct', () => {
    expect(seriesConfigGroupIds({
      filters: { groupIds: [PARTNER_GROUP.toUpperCase(), ORG_GROUP] },
      legacyFilters: { groupIds: [PARTNER_GROUP, 7] },
    }).sort()).toEqual([PARTNER_GROUP, ORG_GROUP].sort());
    expect(seriesConfigGroupIds(undefined)).toEqual([]);
    expect(seriesConfigGroupIds({ filters: { groupIds: 'x' } })).toEqual([]);
  });
});
