import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  executeMock: vi.fn(),
  appendUserRiskSignalEventMock: vi.fn(),
  resolveMlFeatureFlagForOrgMock: vi.fn(),
}));

vi.mock('../db', () => ({
  db: {
    execute: mocks.executeMock,
  },
}));

vi.mock('./userRiskScoring', () => ({
  appendUserRiskSignalEvent: mocks.appendUserRiskSignalEventMock,
}));

vi.mock('./mlFeatureFlags', () => ({
  resolveMlFeatureFlagForOrg: mocks.resolveMlFeatureFlagForOrgMock,
}));

import { evaluateUserRiskSignalsForOrg } from './userRiskSignals';
import { withHostTimeZone } from '../testUtils/hostTimeZone';

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const USER_ID = '00000000-0000-4000-8000-000000000010';

describe('userRiskSignals', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-18T12:00:00.000Z'));
    mocks.executeMock.mockReset();
    mocks.appendUserRiskSignalEventMock.mockReset();
    mocks.resolveMlFeatureFlagForOrgMock.mockReset();
    mocks.resolveMlFeatureFlagForOrgMock.mockResolvedValue({
      flag: 'ml.user_risk_v0.enabled',
      enabled: true,
      defaultEnabled: true,
      source: 'default',
    });
    mocks.appendUserRiskSignalEventMock.mockResolvedValue('event-1');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('skips scanning when user-risk v0 is disabled', async () => {
    mocks.resolveMlFeatureFlagForOrgMock.mockResolvedValue({
      flag: 'ml.user_risk_v0.enabled',
      enabled: false,
      defaultEnabled: true,
      source: 'org_settings',
    });

    const result = await evaluateUserRiskSignalsForOrg(ORG_ID);

    expect(result.skipped).toBe(true);
    expect(result.appended).toBe(0);
    expect(mocks.executeMock).not.toHaveBeenCalled();
    expect(mocks.appendUserRiskSignalEventMock).not.toHaveBeenCalled();
  });

  it('counts a signal the insert refuses as refused, not appended', async () => {
    mocks.executeMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { user_id: USER_ID, session_count: 6, latest_at: new Date('2026-06-18T11:00:00.000Z') },
      ])
      .mockResolvedValueOnce([
        { user_id: USER_ID, request_count: 3, approved_count: 2, latest_at: new Date('2026-06-18T10:00:00.000Z') },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    mocks.appendUserRiskSignalEventMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce('event-2');

    const result = await evaluateUserRiskSignalsForOrg(ORG_ID, { lookbackHours: 24 });

    expect(result).toMatchObject({ appended: 1, refused: 1, deduped: 0, failed: 0 });
  });

  it('appends off-hours script, remote-session, and elevation burst signals', async () => {
    mocks.executeMock
      .mockResolvedValueOnce([
        {
          batch_id: '00000000-0000-4000-8000-000000000111',
          user_id: USER_ID,
          script_id: '00000000-0000-4000-8000-000000000222',
          devices_targeted: 14,
          created_at: new Date('2026-06-18T03:00:00.000Z'),
        },
      ])
      .mockResolvedValueOnce([
        {
          user_id: USER_ID,
          session_count: 6,
          latest_at: new Date('2026-06-18T11:00:00.000Z'),
        },
      ])
      .mockResolvedValueOnce([
        {
          user_id: USER_ID,
          request_count: 3,
          approved_count: 2,
          latest_at: new Date('2026-06-18T10:00:00.000Z'),
        },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const result = await evaluateUserRiskSignalsForOrg(ORG_ID, { lookbackHours: 24 });

    expect(result).toMatchObject({
      orgId: ORG_ID,
      skipped: false,
      appended: 3,
      deduped: 0,
      candidates: {
        offHoursMassScripts: 1,
        remoteSessionBursts: 1,
        privilegeElevationBursts: 1,
        newGeographyLogins: 0,
      },
    });
    expect(mocks.appendUserRiskSignalEventMock).toHaveBeenCalledTimes(3);
    expect(mocks.appendUserRiskSignalEventMock).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'script.off_hours_mass_execution',
      severity: 'high',
      userId: USER_ID,
      details: expect.objectContaining({
        batchId: '00000000-0000-4000-8000-000000000111',
        devicesTargeted: 14,
      }),
    }));
    expect(mocks.appendUserRiskSignalEventMock).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'remote_session_burst',
      severity: 'medium',
      userId: USER_ID,
    }));
    expect(mocks.appendUserRiskSignalEventMock).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'privilege_elevation_burst',
      severity: 'medium',
      userId: USER_ID,
    }));
  });

  it.each(['America/Denver', 'Asia/Tokyo'] as const)(
    'reads offsetless timestamp text as UTC for occurredAt and window keys on a %s host',
    async (zone) => {
      // offsetless `timestamp` text from a raw query; read as UTC
      mocks.executeMock
        .mockResolvedValueOnce([
          { batch_id: 'b1', user_id: USER_ID, script_id: 's1', devices_targeted: 14, created_at: '2026-06-18 03:00:00.500' },
        ])
        .mockResolvedValueOnce([
          { user_id: USER_ID, session_count: 6, latest_at: '2026-06-18 02:00:00.250' },
        ])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          { user_id: USER_ID, country: 'NL', login_count: 1, latest_at: '2026-06-18 02:30:00', previous_countries: ['US'] },
        ])
        .mockResolvedValue([]);

      await withHostTimeZone(zone, async () => {
        await evaluateUserRiskSignalsForOrg(ORG_ID, { lookbackHours: 24 });
      });

      const calls = mocks.appendUserRiskSignalEventMock.mock.calls.map((c) => c[0]);
      const byType = (t: string) => calls.find((c) => c.eventType === t);
      expect(byType('script.off_hours_mass_execution').occurredAt.toISOString()).toBe('2026-06-18T03:00:00.500Z');
      const remote = byType('remote_session_burst');
      expect(remote.occurredAt.toISOString()).toBe('2026-06-18T02:00:00.250Z');
      expect(remote.details.fingerprint).toBe(`remote-session-burst:${ORG_ID}:${USER_ID}:2026-06-18T00:00:00.000Z`);
      const geo = byType('auth.login.new_geography');
      expect(geo.occurredAt.toISOString()).toBe('2026-06-18T02:30:00.000Z');
      expect(geo.details.fingerprint).toBe(`cf-access-new-country:${ORG_ID}:${USER_ID}:NL:2026-06-18T00:00:00.000Z`);
    },
  );

  it('does not append an event when the same fingerprint already exists', async () => {
    mocks.executeMock
      .mockResolvedValueOnce([
        {
          batch_id: '00000000-0000-4000-8000-000000000111',
          user_id: USER_ID,
          script_id: '00000000-0000-4000-8000-000000000222',
          devices_targeted: 20,
          created_at: new Date('2026-06-18T02:00:00.000Z'),
        },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'existing-event' }]);

    const result = await evaluateUserRiskSignalsForOrg(ORG_ID);

    expect(result.appended).toBe(0);
    expect(result.deduped).toBe(1);
    expect(mocks.appendUserRiskSignalEventMock).not.toHaveBeenCalled();
  });

  it('appends a new-geography login signal when Cloudflare Access country changes', async () => {
    mocks.executeMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          user_id: USER_ID,
          country: 'CA',
          login_count: 1,
          latest_at: new Date('2026-06-18T09:00:00.000Z'),
          previous_countries: ['US'],
        },
      ])
      .mockResolvedValueOnce([]);

    const result = await evaluateUserRiskSignalsForOrg(ORG_ID);

    expect(result).toMatchObject({
      appended: 1,
      candidates: expect.objectContaining({
        newGeographyLogins: 1,
      }),
    });
    expect(mocks.appendUserRiskSignalEventMock).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'auth.login.new_geography',
      severity: 'medium',
      userId: USER_ID,
      description: 'Cloudflare Access login from new country CA',
      details: expect.objectContaining({
        country: 'CA',
        previousCountries: ['US'],
        method: 'cf_access_jwt',
      }),
    }));
  });
});
