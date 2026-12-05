import { beforeEach, describe, expect, it, vi } from 'vitest';

const { redisState, keyRow, recipientsByPermission, createNotificationMock } = vi.hoisted(() => ({
  redisState: {
    available: true,
    held: new Set<string>(),
    failSet: false,
  },
  keyRow: { current: { name: 'Front desk', imageLabel: 'win11', expiresAt: new Date('2027-01-01T00:00:00Z') } as any },
  recipientsByPermission: { 'devices:write': [] as string[], 'organizations:write': [] as string[] },
  createNotificationMock: vi.fn(async () => 'notification-id' as string | null),
}));

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(() => ({
      from: () => ({ where: () => ({ limit: async () => (keyRow.current ? [keyRow.current] : []) }) }),
    })),
  },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../redis', () => ({
  getRedis: vi.fn(() => (redisState.available
    ? {
      set: vi.fn(async (key: string) => {
        if (redisState.failSet) throw new Error('redis down');
        if (redisState.held.has(key)) return null;
        redisState.held.add(key);
        return 'OK';
      }),
      del: vi.fn(async (key: string) => { redisState.held.delete(key); return 1; }),
    }
    : null)),
}));
vi.mock('../userNotifications', () => ({ createNotification: createNotificationMock }));
vi.mock('../usersWithPermission', () => ({
  resolvePartnerUsersWithPermission: vi.fn(async (_partnerId: string, p: { resource: string; action: string }) =>
    recipientsByPermission[`${p.resource}:${p.action}` as keyof typeof recipientsByPermission] ?? []),
}));
vi.mock('../sentry', () => ({ captureException: vi.fn() }));

import {
  DEPLOY_KEY_ALERT_LINK,
  deployKeyAlertDedupeKey,
  deployKeyAlertText,
  raiseDeployKeyAlert,
  resolveDeployKeyAlertRecipients,
  type DeployKeyAlert,
} from './alerts';

const PARTNER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KEY = '66666666-6666-4666-8666-666666666666';
const OTHER_KEY = '77777777-7777-4777-8777-777777777777';
const NOW = new Date('2026-12-04T15:00:00Z');
const facts = { name: 'Front desk', imageLabel: 'win11', expiresAt: new Date('2026-12-20T00:00:00Z') };

beforeEach(() => {
  vi.clearAllMocks();
  redisState.available = true;
  redisState.failSet = false;
  redisState.held.clear();
  keyRow.current = { ...facts };
  recipientsByPermission['devices:write'] = ['admin-1', 'admin-2', 'devices-only'];
  recipientsByPermission['organizations:write'] = ['admin-2', 'admin-1', 'orgs-only'];
  createNotificationMock.mockResolvedValue('notification-id');
});

describe('deployKeyAlertDedupeKey', () => {
  it('is per key per UTC day for the per-key refusals', () => {
    const rate: DeployKeyAlert = { kind: 'rate_exceeded', partnerId: PARTNER, deployKeyId: KEY, bucket: 'key' };
    expect(deployKeyAlertDedupeKey(rate, NOW)).toBe(`deploy-key:rate_exceeded:key:${KEY}:2026-12-04`);
    expect(deployKeyAlertDedupeKey(rate, new Date('2026-12-05T00:00:01Z'))).toBe(`deploy-key:rate_exceeded:key:${KEY}:2026-12-05`);
    expect(deployKeyAlertDedupeKey({ kind: 'key_parked_cap', partnerId: PARTNER, deployKeyId: KEY, parkedCount: 5, maxParked: 5 }, NOW))
      .toBe(`deploy-key:key_parked_cap:${KEY}:2026-12-04`);
  });

  it('is per partner for the partner bucket and the partner cap, whichever key hit them', () => {
    const viaKey = deployKeyAlertDedupeKey({ kind: 'partner_parked_cap', partnerId: PARTNER, deployKeyId: KEY, parkedCount: 50 }, NOW);
    const viaOther = deployKeyAlertDedupeKey({ kind: 'partner_parked_cap', partnerId: PARTNER, deployKeyId: OTHER_KEY, parkedCount: 50 }, NOW);
    expect(viaKey).toBe(viaOther);
    expect(deployKeyAlertDedupeKey({ kind: 'rate_exceeded', partnerId: PARTNER, deployKeyId: KEY, bucket: 'partner' }, NOW))
      .toBe(deployKeyAlertDedupeKey({ kind: 'rate_exceeded', partnerId: PARTNER, deployKeyId: OTHER_KEY, bucket: 'partner' }, NOW));
  });

  it('is once per key and expiry for the expiry warning, whatever the day', () => {
    const alert: DeployKeyAlert = { kind: 'expiring', partnerId: PARTNER, deployKeyId: KEY, expiresAt: facts.expiresAt };
    expect(deployKeyAlertDedupeKey(alert, NOW)).toBe(deployKeyAlertDedupeKey(alert, new Date('2026-12-10T00:00:00Z')));
    expect(deployKeyAlertDedupeKey(alert, NOW)).toBe(`deploy-key:expiring:${KEY}:${facts.expiresAt.getTime()}`);
  });
});

describe('deployKeyAlertText', () => {
  it('names the key and tells the admin what to do', () => {
    const rate = deployKeyAlertText({ kind: 'rate_exceeded', partnerId: PARTNER, deployKeyId: KEY, bucket: 'key' }, facts, NOW);
    expect(rate).toMatchObject({ type: 'security', priority: 'high' });
    expect(rate.message).toContain('"Front desk" (image win11)');
    expect(rate.message).toContain('10 in 10 minutes');
    expect(rate.message).toMatch(/revoke it/);

    const partnerRate = deployKeyAlertText({ kind: 'rate_exceeded', partnerId: PARTNER, deployKeyId: KEY, bucket: 'partner' }, facts, NOW);
    expect(partnerRate.message).toContain('25 in 10 minutes');

    const cap = deployKeyAlertText({ kind: 'key_parked_cap', partnerId: PARTNER, deployKeyId: KEY, parkedCount: 5, maxParked: 5 }, facts, NOW);
    expect(cap.message).toContain('5 of its 5 devices');

    const full = deployKeyAlertText({ kind: 'partner_parked_cap', partnerId: PARTNER, deployKeyId: KEY, parkedCount: 50 }, facts, NOW);
    expect(full.message).toContain('50 of 50 devices');

    const expiring = deployKeyAlertText({ kind: 'expiring', partnerId: PARTNER, deployKeyId: KEY, expiresAt: facts.expiresAt }, facts, NOW);
    expect(expiring).toMatchObject({ type: 'system', priority: 'normal' });
    expect(expiring.message).toContain('expires in 16 days (2026-12-20 UTC)');
    expect(expiring.message).toMatch(/Rotate it/);
  });
});

describe('resolveDeployKeyAlertRecipients', () => {
  it('is the full partner admins holding both permissions of the pre-assignment routes', async () => {
    expect(await resolveDeployKeyAlertRecipients(PARTNER)).toEqual(['admin-1', 'admin-2']);
  });
});

describe('raiseDeployKeyAlert', () => {
  const alert: DeployKeyAlert = { kind: 'key_parked_cap', partnerId: PARTNER, deployKeyId: KEY, parkedCount: 5, maxParked: 5 };

  it('notifies each recipient once, partner-wide, linking to the key tab', async () => {
    expect(await raiseDeployKeyAlert(alert, NOW)).toEqual({ status: 'sent', recipients: 2 });
    expect(createNotificationMock).toHaveBeenCalledTimes(2);
    expect(createNotificationMock).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'admin-1',
      orgId: null,
      link: DEPLOY_KEY_ALERT_LINK,
      dedupeKey: deployKeyAlertDedupeKey(alert, NOW),
      metadata: { kind: 'key_parked_cap', partnerId: PARTNER, deployKeyId: KEY },
    }));
  });

  it('a second alert of the same period stops at the Redis marker', async () => {
    await raiseDeployKeyAlert(alert, NOW);
    createNotificationMock.mockClear();
    expect(await raiseDeployKeyAlert(alert, NOW)).toEqual({ status: 'duplicate' });
    expect(createNotificationMock).not.toHaveBeenCalled();
  });

  it('without Redis, relies on the notification dedupe key', async () => {
    redisState.available = false;
    createNotificationMock.mockResolvedValue(null);
    expect(await raiseDeployKeyAlert(alert, NOW)).toEqual({ status: 'duplicate' });
    expect(createNotificationMock).toHaveBeenCalledTimes(2);
  });

  it('a Redis error does not stop the alert', async () => {
    redisState.failSet = true;
    expect(await raiseDeployKeyAlert(alert, NOW)).toEqual({ status: 'sent', recipients: 2 });
  });

  it('releases the marker when delivery fails, so the next refusal retries, and never throws', async () => {
    createNotificationMock.mockRejectedValueOnce(new Error('db down'));
    expect(await raiseDeployKeyAlert(alert, NOW)).toEqual({ status: 'failed' });
    expect(redisState.held.size).toBe(0);
    expect(await raiseDeployKeyAlert(alert, NOW)).toEqual({ status: 'sent', recipients: 2 });
  });

  it('a key of another partner (or a deleted one) is not found, and notifies nobody', async () => {
    keyRow.current = null;
    expect(await raiseDeployKeyAlert(alert, NOW)).toEqual({ status: 'key_not_found' });
    expect(createNotificationMock).not.toHaveBeenCalled();
    expect(redisState.held.size).toBe(0);
  });

  it('with no recipient, sends nothing and still counts as sent', async () => {
    recipientsByPermission['devices:write'] = [];
    expect(await raiseDeployKeyAlert(alert, NOW)).toEqual({ status: 'sent', recipients: 0 });
  });
});
