import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const { dbExecute, partnerTrustMode } = vi.hoisted(() => ({ dbExecute: vi.fn(), partnerTrustMode: vi.fn() }));
vi.mock('../../db', () => ({ db: { execute: dbExecute } }));
vi.mock('../../config/partnerTrustMode', () => ({ partnerTrustMode }));

import { computeProbationNotices, formatProbationNotice } from './probationNotices';
import { opsText } from '../opsAlerts';

const HOSTILE = '[click](http://evil.example) `x`\n@everyone';

beforeEach(() => {
  vi.clearAllMocks();
  dbExecute.mockResolvedValue([]);
  partnerTrustMode.mockReturnValue('enforce');
});
afterEach(() => vi.unstubAllEnvs());

describe('computeProbationNotices', () => {
  it('reads nothing when partner trust is off', async () => {
    partnerTrustMode.mockReturnValue('off');
    await expect(computeProbationNotices()).resolves.toEqual([]);
    expect(dbExecute).not.toHaveBeenCalled();
  });

  it('emits both notices as info-grade, notify-once signals', async () => {
    dbExecute
      .mockResolvedValueOnce([{ id: 'p1', name: 'Payer', created_at: '2027-01-01', plan: 'community', billing_cardholder_name: 'A Person' }])
      .mockResolvedValueOnce([{ id: 'p2', name: 'Installer', created_at: '2027-01-02', refused_count: '3', last_refused_at: '2027-01-03' }]);

    const signals = await computeProbationNotices();

    // `info`, never `alert`: an open alert-severity row is the
    // `unresolved_alert` promotion blocker, so an alert here would keep every
    // paying partner on probation.
    expect(signals).toEqual([
      expect.objectContaining({
        partnerId: 'p1', signalKey: 'trust.probation_paid', severity: 'info', notifyOnce: true,
        evidence: { partnerName: 'Payer', partnerCreatedAt: '2027-01-01', plan: 'community', cardholderName: 'A Person' },
      }),
      expect.objectContaining({
        partnerId: 'p2', signalKey: 'trust.probation_installer_refused', severity: 'info', notifyOnce: true,
        evidence: { partnerName: 'Installer', partnerCreatedAt: '2027-01-02', refusedAttempts: 3, lastRefusedAt: '2027-01-03' },
      }),
    ]);
  });
});

describe('formatProbationNotice', () => {
  const paid = (partnerName: string) => ({
    partnerId: '11111111-2222-3333-4444-555555555555', signalKey: 'trust.probation_paid',
    score: 0, severity: 'info' as const, notifyOnce: true, evidence: { partnerName, plan: 'community' },
  });

  it('says what happened and links the trust queue', () => {
    vi.stubEnv('PUBLIC_APP_URL', 'https://app.example.test/');
    const msg = formatProbationNotice(paid('Acme'));
    expect(msg.title).toBe('Probation partner paid: Acme');
    expect(msg.body).toContain('Partner id: 11111111-2222-3333-4444-555555555555');
    expect(msg.body).toContain('Trust queue: https://app.example.test/admin/trust-queue');
  });

  it('names a refused installer', () => {
    const msg = formatProbationNotice({ ...paid('Acme'), signalKey: 'trust.probation_installer_refused' });
    expect(msg.title).toBe('Probation partner tried an installer: Acme');
  });

  it('escapes the tenant-controlled name in the title and the body', () => {
    const msg = formatProbationNotice(paid(HOSTILE));
    expect(msg.title).toContain(opsText(HOSTILE));
    for (const text of [msg.title, msg.body]) {
      expect(text).not.toContain('](http');
      expect(text).not.toContain('\n@everyone');
    }
  });
});
