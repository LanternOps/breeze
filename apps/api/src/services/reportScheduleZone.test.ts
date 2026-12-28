import { describe, expect, it } from 'vitest';
import { reportScheduleZone, type ReportZoneRow } from './reportScheduleZone';

const row = (over: Partial<ReportZoneRow>): ReportZoneRow => ({
  orgId: 'org-1', zoneOrgId: 'org-1', zoneOrg: null, zonePartnerId: 'p-1', zonePartner: null, zonePartnerSetting: null, ...over,
});

describe('reportScheduleZone', () => {
  it('takes the organization, then its partner, then UTC, as the schedule worker does', () => {
    expect(reportScheduleZone(row({ zoneOrg: 'Asia/Tokyo', zonePartner: 'Europe/Berlin' }))).toBe('Asia/Tokyo');
    expect(reportScheduleZone(row({ zonePartner: 'Europe/Berlin' }))).toBe('Europe/Berlin');
    expect(reportScheduleZone(row({ zonePartner: 'UTC', zonePartnerSetting: 'Europe/Paris' }))).toBe('Europe/Paris');
    expect(reportScheduleZone(row({}))).toBe('UTC');
    expect(reportScheduleZone(row({ zoneOrg: 'Nowhere/Else', zonePartner: 'Europe/Berlin' }))).toBe('Europe/Berlin');
  });

  it('a report the partner owns runs in the partner\'s zone', () => {
    expect(reportScheduleZone(row({ orgId: null, zoneOrgId: null, zonePartner: 'Europe/Berlin' }))).toBe('Europe/Berlin');
  });

  it('is not known when the row that decides it cannot be read', () => {
    expect(reportScheduleZone(row({ zonePartnerId: null }))).toBeNull();
    expect(reportScheduleZone(row({ zoneOrgId: null, zonePartner: 'Europe/Berlin' }))).toBeNull();
    expect(reportScheduleZone(row({ zonePartnerId: null, zoneOrg: 'Asia/Tokyo' }))).toBe('Asia/Tokyo');
  });
});
