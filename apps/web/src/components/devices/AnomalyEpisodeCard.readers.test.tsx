import '@/lib/i18n';

import { act, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MetricAnomalyEpisodeDto } from '@breeze/shared';

import AnomalyEpisodeCard from './AnomalyEpisodeCard';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

const signIn = (...grants: Array<[string, string]>) =>
  useAuthStore.setState({
    user: {
      id: 'u1', email: 'reader@example.com', name: 'Reader', mfaEnabled: true,
      permissions: grants.length ? grants.map(([resource, action]) => ({ resource, action })) : undefined,
    } as never,
  });

const episode = (over: Partial<MetricAnomalyEpisodeDto> = {}) => ({
  id: 'episode-1', orgId: 'org-1', deviceId: 'dev-1', episodeKey: 'device_metrics:spike:disk_write', sourceTable: 'device_metrics',
  anomalyType: 'spike', metricFamily: 'disk_write', metricNames: ['disk_write_bps'], status: 'open', closeReason: null,
  firstSeenAt: '2026-06-18T22:35:00.000Z', lastSeenAt: '2026-06-18T23:55:00.000Z', bucketCount: 17, peakValue: 153_000_000,
  peakMetricName: 'disk_write_bps', peakBaselineValue: 6_000_000, peakScore: 9.1, peakAt: '2026-06-18T23:50:00.000Z', recurrenceCount: 0,
  attribution: null, linkedAlertId: null, snoozedUntil: null, resolvedAt: null, resolvedByUserId: null, note: null,
  createdAt: '2026-06-18T22:35:00.000Z', updatedAt: '2026-06-18T23:55:00.000Z', durationSeconds: 4800, ongoing: true, promoted: false,
  snoozed: false, rangeMin: 86_000_000, rangeMax: 153_000_000, peakAnomalyId: null, deviceLastSeenAt: null, ...over,
}) as MetricAnomalyEpisodeDto;

const draw = (over?: Partial<MetricAnomalyEpisodeDto>) => render(<AnomalyEpisodeCard deviceId="dev-1" episode={episode(over)} onChanged={vi.fn()} />);
/** What the card's buttons say. */
const buttons = () => within(screen.getByTestId('anomaly-episode-episode-1')).getAllByRole('button').map((button) => button.textContent);

const SNOOZED = { status: 'dismissed', ongoing: false, snoozed: true, snoozedUntil: '2026-06-25T00:00:00.000Z' } as const;

beforeEach(() => {
  vi.mocked(fetchWithAuth).mockImplementation(async () => Response.json({}, { status: 404 }));
});

describe('the card of an anomaly by permission', () => {
  it('offers its actions with alerts:write', () => {
    signIn(['devices', 'read'], ['alerts', 'write']);
    draw();
    expect(buttons()).toEqual(['17 detections', 'Dismiss for 7 days', 'Resolve', 'Promote to alert']);
  });

  it('offers to stop snoozing with alerts:write', () => {
    signIn(['devices', 'read'], ['alerts', 'write']);
    draw(SNOOZED);
    expect(buttons()).toEqual(['17 detections', 'Stop snoozing']);
  });

  // A technician acknowledges alerts and may not change them.
  it.each([['open', undefined], ['snoozed', SNOOZED]])('leaves a person without alerts:write the detections of an %s one', (_state, over) => {
    signIn(['devices', 'read'], ['alerts', 'read'], ['alerts', 'acknowledge']);
    draw(over);
    expect(buttons()).toEqual(['17 detections']);
  });

  it('offers nothing while the permissions are not known', () => {
    signIn();
    draw();
    expect(buttons()).toEqual(['17 detections']);
    act(() => signIn(['alerts', 'write']));
    expect(buttons()).toHaveLength(4);
  });

  it.each([['alerts', true], ['devices', false]])('leads to its alert with %s:read: %s', (resource, opens) => {
    signIn(['devices', 'read'], [resource, 'read']);
    draw({ status: 'open', promoted: true, linkedAlertId: 'alert-1' });
    expect(screen.queryByRole('link', { name: /Open alert/ }) !== null).toBe(opens);
    // That it became an alert is a fact about the anomaly, and stays.
    expect(screen.queryByText('Anomaly promoted to alert') !== null).toBe(!opens);
  });

  it('says nothing of an alert where there is none, nor while the permissions are not known', () => {
    signIn(['devices', 'read']);
    const { unmount } = draw();
    expect(screen.queryByText('Anomaly promoted to alert')).toBeNull();
    unmount();
    signIn();
    draw({ promoted: true, linkedAlertId: 'alert-1' });
    expect(screen.queryByText('Anomaly promoted to alert')).toBeNull();
  });
});
