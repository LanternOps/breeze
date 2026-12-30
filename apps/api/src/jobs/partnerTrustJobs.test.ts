import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  update, select, runOutside, withSystem, classify, tryAutoPromote,
  restrictOnHardDeny, partnerForDevice, ipClassifyProvider, runIpClassifyBackfill, offlineDataRefreshedAt,
  runBillingFraudFlagSweep, createSuspendedAbuseSetCache, getSuspendedSet,
} = vi.hoisted(() => ({
  createSuspendedAbuseSetCache: vi.fn(),
  getSuspendedSet: vi.fn(),
  offlineDataRefreshedAt: vi.fn(),
  runIpClassifyBackfill: vi.fn(),
  update: vi.fn(),
  select: vi.fn(),
  runOutside: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withSystem: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  classify: vi.fn(),
  tryAutoPromote: vi.fn(),
  restrictOnHardDeny: vi.fn(),
  partnerForDevice: vi.fn(),
  ipClassifyProvider: vi.fn(),
  runBillingFraudFlagSweep: vi.fn(),
}));

vi.mock('../db', () => ({
  db: { update, select },
  runOutsideDbContext: runOutside,
  withSystemDbAccessContext: withSystem,
}));
vi.mock('../db/schema', () => ({
  partners: {
    id: 'partners.id',
    trustState: 'partners.trustState',
    signupIp: 'partners.signupIp',
    signupIpClass: 'partners.signupIpClass',
    signupIpClassifiedAt: 'partners.signupIpClassifiedAt',
    signupIpClassSource: 'partners.signupIpClassSource',
  },
  devices: { id: 'devices.id', enrollmentIp: 'devices.enrollmentIp' },
}));
vi.mock('../services/ipClassify', () => ({ classifyIp: classify }));
vi.mock('../services/ipClassifyOffline', () => ({ offlineDataRefreshedAt, offlineBaselineComplete: () => true }));
vi.mock('../config/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/env')>()),
  ipClassifyProvider,
}));
vi.mock('../services/partnerTrustPromotion', () => ({ tryAutoPromote, restrictOnHardDeny, createSuspendedAbuseSetCache }));

const SHARED_SET = { loadedAt: new Date(0), cardsJson: '[]', recentJson: '[]', ipsJson: '[]' };
vi.mock('../services/partnerTrust.repo', () => ({ partnerForDevice }));
vi.mock('../services/partnerTrustFraudFlags', () => ({ runBillingFraudFlagSweep }));
vi.mock('./ipClassifyBackfill', () => ({
  IP_CLASSIFY_BACKFILL_JOB: 'ip-classify-backfill',
  runIpClassifyBackfill,
  scheduleIpClassifyBackfill: vi.fn(),
}));

import { PARTNER_TRUST_FRAUD_FLAGS_JOB, processPartnerTrustJob, schedulePartnerTrustJobs } from './partnerTrustJobs';

type ProbationRow = {
  id: string;
  signupIp: string | null;
  signupIpClass: string;
  signupIpClassifiedAt: Date | null;
  signupIpClassSource: string | null;
};

const probationRow = (overrides: Partial<ProbationRow> = {}): ProbationRow => ({
  id: 'partner-1',
  signupIp: '198.51.100.7',
  signupIpClass: 'unknown',
  signupIpClassifiedAt: null,
  signupIpClassSource: null,
  ...overrides,
});

describe('processPartnerTrustJob', () => {
  const set = vi.fn();
  const where = vi.fn(async () => undefined);

  const withBatch = (...batches: ProbationRow[][]) => {
    const limit = vi.fn();
    for (const batch of batches) limit.mockResolvedValueOnce(batch);
    limit.mockResolvedValue([]);
    select.mockReturnValue({
      from: () => ({ where: () => ({ orderBy: () => ({ limit }) }) }),
    });
    return limit;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.IS_HOSTED = 'true';
    process.env.PARTNER_TRUST_MODE = 'shadow';
    classify.mockResolvedValue({ ipClass: 'hosting', asn: 64500, provider: 'ipinfo' });
    tryAutoPromote.mockResolvedValue(false);
    restrictOnHardDeny.mockResolvedValue(false);
    partnerForDevice.mockResolvedValue('partner-for-device');
    ipClassifyProvider.mockReturnValue('none');
    offlineDataRefreshedAt.mockReturnValue(null);
    set.mockReturnValue({ where });
    update.mockReturnValue({ set });
    getSuspendedSet.mockResolvedValue(SHARED_SET);
    createSuspendedAbuseSetCache.mockReturnValue({ get: getSuspendedSet });
  });

  it('iterates probation partners in batches and attempts promotion for each', async () => {
    const first = Array.from({ length: 200 }, (_, i) => probationRow({ id: `partner-${String(i).padStart(3, '0')}` }));
    const second = [probationRow({ id: 'partner-200' })];
    const limit = withBatch(first, second);
    tryAutoPromote.mockImplementation(async (id: string) => id === 'partner-200');

    await expect(processPartnerTrustJob({ name: 'partner-trust-promote', data: {} }))
      .resolves.toEqual({ processed: 201, promoted: 1 });

    expect(tryAutoPromote).toHaveBeenCalledTimes(201);
    expect(tryAutoPromote).toHaveBeenLastCalledWith('partner-200', { suspendedSet: SHARED_SET });
    // Two batches from the start point to the end, then the part before it (empty here).
    expect(limit).toHaveBeenCalledTimes(3);
  });

  it('shares one suspended-set cache across the whole run (#11560)', async () => {
    withBatch(Array.from({ length: 200 }, (_, i) => probationRow({ id: `p-${i}` })), [probationRow({ id: 'p-200' })]);

    await processPartnerTrustJob({ name: 'partner-trust-promote', data: {} });

    expect(createSuspendedAbuseSetCache).toHaveBeenCalledTimes(1);
    expect(getSuspendedSet).toHaveBeenCalledTimes(201);
    for (const [, options] of tryAutoPromote.mock.calls) {
      expect(options).toEqual({ suspendedSet: SHARED_SET });
    }
  });

  it('skips (never promotes) a partner when the suspended set cannot be built, and keeps going', async () => {
    withBatch([probationRow({ id: 'partner-1' }), probationRow({ id: 'partner-2' })]);
    getSuspendedSet.mockRejectedValueOnce(new Error('db exploded'));
    tryAutoPromote.mockResolvedValue(true);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(processPartnerTrustJob({ name: 'partner-trust-promote', data: {} }))
      .resolves.toEqual({ processed: 2, promoted: 1 });

    expect(tryAutoPromote).toHaveBeenCalledTimes(1);
    expect(tryAutoPromote).toHaveBeenCalledWith('partner-2', { suspendedSet: SHARED_SET });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('partner-1'), expect.any(Error));
    warnSpy.mockRestore();
  });

  it('skips a partner whose promotion evaluation throws, without stopping the batch', async () => {
    withBatch([probationRow({ id: 'partner-1' }), probationRow({ id: 'partner-2' })]);
    tryAutoPromote.mockImplementation(async (id: string) => {
      if (id === 'partner-1') throw new Error('db exploded');
      return true;
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(processPartnerTrustJob({ name: 'partner-trust-promote', data: {} }))
      .resolves.toEqual({ processed: 2, promoted: 1 });

    expect(tryAutoPromote).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('partner-1'), expect.any(Error));
    warnSpy.mockRestore();
  });

  it('never evaluates hard denies twice — tryAutoPromote owns that call now', async () => {
    withBatch([probationRow()]);

    await processPartnerTrustJob({ name: 'partner-trust-promote', data: {} });

    expect(restrictOnHardDeny).not.toHaveBeenCalled();
  });

  describe('signup-IP backfill', () => {
    it('classifies and persists an unclassified signup IP before promotion is attempted', async () => {
      ipClassifyProvider.mockReturnValue('ipinfo');
      withBatch([probationRow({ id: 'partner-1', signupIp: '198.51.100.7' })]);
      const order: string[] = [];
      classify.mockImplementation(async () => {
        order.push('classify');
        return { ipClass: 'residential', asn: 64500, provider: 'ipinfo' };
      });
      tryAutoPromote.mockImplementation(async () => {
        order.push('promote');
        return false;
      });

      await processPartnerTrustJob({ name: 'partner-trust-promote', data: {} });

      expect(classify).toHaveBeenCalledWith('198.51.100.7');
      expect(set).toHaveBeenCalledWith({
        signupIpClass: 'residential',
        signupIpAsn: 64500,
        signupIpClassifiedAt: expect.any(Date),
        signupIpClassSource: 'ipinfo',
      });
      expect(order).toEqual(['classify', 'promote']);
    });

    it('persists the unknown result so a provider outage does not retry every run', async () => {
      ipClassifyProvider.mockReturnValue('ipinfo');
      withBatch([probationRow()]);
      classify.mockResolvedValue({ ipClass: 'unknown', asn: null, provider: 'ipinfo' });

      await processPartnerTrustJob({ name: 'partner-trust-promote', data: {} });

      expect(set).toHaveBeenCalledWith({
        signupIpClass: 'unknown',
        signupIpAsn: null,
        signupIpClassifiedAt: expect.any(Date),
        signupIpClassSource: 'ipinfo',
      });
    });

    describe('with the offline baseline (no provider configured)', () => {
      beforeEach(() => ipClassifyProvider.mockReturnValue('none'));

      it('classifies a signup IP that was never checked by the baseline', async () => {
        // A row classified before the source column existed (source NULL):
        // the old offline path wrote `unknown` without checking anything.
        withBatch([probationRow({ signupIpClassifiedAt: new Date(Date.now() - 2 * 60 * 60 * 1_000) })]);
        classify.mockResolvedValue({ ipClass: 'unknown', asn: 64501, provider: 'offline' });

        await processPartnerTrustJob({ name: 'partner-trust-promote', data: {} });

        expect(classify).toHaveBeenCalledWith('198.51.100.7');
        expect(set).toHaveBeenCalledWith({
          signupIpClass: 'unknown', signupIpAsn: 64501, signupIpClassifiedAt: expect.any(Date), signupIpClassSource: 'offline',
        });
      });

      it('does not re-check an address the full baseline already cleared', async () => {
        withBatch([probationRow({ signupIpClassSource: 'offline', signupIpClassifiedAt: new Date(Date.now() - 2 * 60 * 60 * 1_000) })]);

        await processPartnerTrustJob({ name: 'partner-trust-promote', data: {} });

        expect(classify).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
      });

      it('re-checks a clear made before the offline data was last refreshed', async () => {
        const classifiedAt = new Date(Date.now() - 2 * 60 * 60 * 1_000);
        offlineDataRefreshedAt.mockReturnValue(new Date(classifiedAt.getTime() + 60_000));
        withBatch([probationRow({ signupIpClassSource: 'offline', signupIpClassifiedAt: classifiedAt })]);
        classify.mockResolvedValue({ ipClass: 'tor', asn: 64501, provider: 'offline' });

        await processPartnerTrustJob({ name: 'partner-trust-promote', data: {} });

        expect(set).toHaveBeenCalledWith(expect.objectContaining({ signupIpClass: 'tor', signupIpClassSource: 'offline' }));
      });

      it('re-checks a clear older than its maximum age', async () => {
        withBatch([probationRow({ signupIpClassSource: 'offline', signupIpClassifiedAt: new Date(Date.now() - 49 * 60 * 60 * 1_000) })]);
        classify.mockResolvedValue({ ipClass: 'unknown', asn: 64501, provider: 'offline' });

        await processPartnerTrustJob({ name: 'partner-trust-promote', data: {} });

        expect(classify).toHaveBeenCalledWith('198.51.100.7');
      });

      it('retries a partial (Tor-only) result once the retry window has passed', async () => {
        withBatch([probationRow({ signupIpClassSource: 'offline-partial', signupIpClassifiedAt: new Date(Date.now() - 2 * 60 * 60 * 1_000) })]);
        classify.mockResolvedValue({ ipClass: 'hosting', asn: 64500, provider: 'offline' });

        await processPartnerTrustJob({ name: 'partner-trust-promote', data: {} });

        expect(set).toHaveBeenCalledWith(expect.objectContaining({ signupIpClass: 'hosting', signupIpClassSource: 'offline' }));
      });
    });

    it('re-classifies an offline-cleared row once a keyed provider is configured', async () => {
      ipClassifyProvider.mockReturnValue('ipinfo');
      withBatch([probationRow({ signupIpClassSource: 'offline', signupIpClassifiedAt: new Date(Date.now() - 2 * 60 * 60 * 1_000) })]);
      classify.mockResolvedValue({ ipClass: 'residential', asn: 64501, provider: 'ipinfo' });

      await processPartnerTrustJob({ name: 'partner-trust-promote', data: {} });

      expect(set).toHaveBeenCalledWith(expect.objectContaining({ signupIpClass: 'residential', signupIpClassSource: 'ipinfo' }));
    });

    it('does not classify a partner with no signup IP recorded', async () => {
      ipClassifyProvider.mockReturnValue('ipinfo');
      withBatch([probationRow({ signupIp: null })]);

      await processPartnerTrustJob({ name: 'partner-trust-promote', data: {} });

      expect(classify).not.toHaveBeenCalled();
      expect(tryAutoPromote).toHaveBeenCalledWith('partner-1', { suspendedSet: SHARED_SET });
    });

    it('does not re-classify a partner that already has a class', async () => {
      ipClassifyProvider.mockReturnValue('ipinfo');
      withBatch([probationRow({ signupIpClass: 'residential' })]);

      await processPartnerTrustJob({ name: 'partner-trust-promote', data: {} });

      expect(classify).not.toHaveBeenCalled();
    });

    it('skips a retry attempted within the last hour', async () => {
      ipClassifyProvider.mockReturnValue('ipinfo');
      withBatch([probationRow({ signupIpClassifiedAt: new Date(Date.now() - 30 * 60 * 1_000) })]);

      await processPartnerTrustJob({ name: 'partner-trust-promote', data: {} });

      expect(classify).not.toHaveBeenCalled();
    });

    it('retries once the previous attempt is older than an hour', async () => {
      ipClassifyProvider.mockReturnValue('ipinfo');
      withBatch([probationRow({ signupIpClassifiedAt: new Date(Date.now() - 2 * 60 * 60 * 1_000) })]);

      await processPartnerTrustJob({ name: 'partner-trust-promote', data: {} });

      expect(classify).toHaveBeenCalledWith('198.51.100.7');
    });

    it('still attempts promotion when the backfill lookup throws', async () => {
      ipClassifyProvider.mockReturnValue('ipinfo');
      withBatch([probationRow()]);
      classify.mockRejectedValue(new Error('provider exploded'));
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      await expect(processPartnerTrustJob({ name: 'partner-trust-promote', data: {} }))
        .resolves.toEqual({ processed: 1, promoted: 0 });

      expect(tryAutoPromote).toHaveBeenCalledWith('partner-1', { suspendedSet: SHARED_SET });
      warnSpy.mockRestore();
    });
  });

  describe('ip-classify job', () => {
    const PARTNER_ID = '11111111-1111-4111-8111-111111111111';
    const DEVICE_ID = '22222222-2222-4222-8222-222222222222';
    const returning = vi.fn();
    const storedRow = (row: Record<string, unknown> | undefined) => {
      select.mockReturnValue({
        from: () => ({ where: () => ({ limit: vi.fn(async () => (row ? [row] : [])) }) }),
      });
    };

    beforeEach(() => {
      returning.mockResolvedValue([{ id: 'updated' }]);
      set.mockReturnValue({ where: vi.fn(() => ({ returning })) });
    });

    it('classifies the partner\'s stored signup IP and writes it in a system DB context', async () => {
      storedRow({ signupIp: '198.51.100.1', signupIpClass: 'unknown' });
      await processPartnerTrustJob({
        name: 'ip-classify',
        data: { kind: 'partner', partnerId: PARTNER_ID, ip: '198.51.100.1' },
      });
      expect(classify).toHaveBeenCalledWith('198.51.100.1');
      expect(set).toHaveBeenCalledWith(expect.objectContaining({
        signupIpClass: 'hosting', signupIpAsn: 64500, signupIpClassifiedAt: expect.any(Date), signupIpClassSource: 'ipinfo',
      }));
      expect(withSystem).toHaveBeenCalled();
      expect(restrictOnHardDeny).toHaveBeenCalledWith(PARTNER_ID);
    });

    it('ignores a job naming an IP that is not the partner\'s stored signup IP', async () => {
      storedRow({ signupIp: '198.51.100.1', signupIpClass: 'unknown' });
      const result = await processPartnerTrustJob({
        name: 'ip-classify',
        data: { kind: 'partner', partnerId: PARTNER_ID, ip: '203.0.113.9' },
      });
      expect(result).toMatchObject({ skipped: true });
      expect(classify).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      expect(restrictOnHardDeny).not.toHaveBeenCalled();
    });

    it('never re-classifies a partner whose signup IP already has a class', async () => {
      storedRow({ signupIp: '198.51.100.1', signupIpClass: 'residential' });
      const result = await processPartnerTrustJob({
        name: 'ip-classify',
        data: { kind: 'partner', partnerId: PARTNER_ID, ip: '198.51.100.1' },
      });
      expect(result).toMatchObject({ skipped: true });
      expect(classify).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      expect(restrictOnHardDeny).not.toHaveBeenCalled();
    });

    it('skips a partner that does not exist', async () => {
      storedRow(undefined);
      const result = await processPartnerTrustJob({
        name: 'ip-classify',
        data: { kind: 'partner', partnerId: PARTNER_ID, ip: '198.51.100.1' },
      });
      expect(result).toMatchObject({ skipped: true });
      expect(update).not.toHaveBeenCalled();
    });

    it('does not evaluate hard denies when another writer classified the partner first', async () => {
      storedRow({ signupIp: '198.51.100.1', signupIpClass: 'unknown' });
      returning.mockResolvedValue([]);
      await processPartnerTrustJob({
        name: 'ip-classify',
        data: { kind: 'partner', partnerId: PARTNER_ID, ip: '198.51.100.1' },
      });
      expect(update).toHaveBeenCalled();
      expect(restrictOnHardDeny).not.toHaveBeenCalled();
    });

    it('classifies the device\'s stored enrollment IP', async () => {
      storedRow({ enrollmentIp: '198.51.100.2' });
      await processPartnerTrustJob({
        name: 'ip-classify',
        data: { kind: 'device', deviceId: DEVICE_ID, ip: '198.51.100.2' },
      });
      expect(classify).toHaveBeenCalledWith('198.51.100.2');
      expect(set).toHaveBeenCalledWith(expect.objectContaining({
        enrollmentIpClass: 'hosting', enrollmentIpAsn: 64500, enrollmentIpClassifiedAt: expect.any(Date),
      }));
      expect(partnerForDevice).toHaveBeenCalledWith(DEVICE_ID);
      expect(restrictOnHardDeny).toHaveBeenCalledWith('partner-for-device');
    });

    it('leaves the device unjudged when the classifier gave no answer', async () => {
      storedRow({ enrollmentIp: '198.51.100.2' });
      classify.mockResolvedValueOnce({ ipClass: 'unknown', asn: null, provider: 'none' });
      await processPartnerTrustJob({
        name: 'ip-classify',
        data: { kind: 'device', deviceId: DEVICE_ID, ip: '198.51.100.2' },
      });
      expect(update).not.toHaveBeenCalled();
      expect(restrictOnHardDeny).not.toHaveBeenCalled();
    });

    it('stores a private address as judged: there is nothing to look up', async () => {
      storedRow({ enrollmentIp: '10.1.2.3' });
      classify.mockResolvedValueOnce({ ipClass: 'unknown', asn: null, provider: 'none' });
      await processPartnerTrustJob({
        name: 'ip-classify',
        data: { kind: 'device', deviceId: DEVICE_ID, ip: '10.1.2.3' },
      });
      expect(set).toHaveBeenCalledWith(expect.objectContaining({
        enrollmentIpClass: 'unknown', enrollmentIpClassifiedAt: expect.any(Date),
      }));
    });

    it('ignores a job naming an IP that is not the device\'s stored enrollment IP', async () => {
      storedRow({ enrollmentIp: '198.51.100.2' });
      const result = await processPartnerTrustJob({
        name: 'ip-classify',
        data: { kind: 'device', deviceId: DEVICE_ID, ip: '203.0.113.9' },
      });
      expect(result).toMatchObject({ skipped: true });
      expect(classify).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      expect(restrictOnHardDeny).not.toHaveBeenCalled();
    });

    it('ignores a malformed job without reading the database', async () => {
      for (const data of [{}, { kind: 'partner', partnerId: 'not-a-uuid', ip: '198.51.100.1' }, { kind: 'other', ip: 'x' }, null]) {
        await expect(processPartnerTrustJob({ name: 'ip-classify', data })).resolves.toMatchObject({ skipped: true });
      }
      expect(select).not.toHaveBeenCalled();
      expect(classify).not.toHaveBeenCalled();
    });

    it('does not throw out of the ip-classify job when hard-deny evaluation fails', async () => {
      storedRow({ signupIp: '198.51.100.1', signupIpClass: 'unknown' });
      restrictOnHardDeny.mockRejectedValue(new Error('db exploded'));
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      await expect(processPartnerTrustJob({
        name: 'ip-classify',
        data: { kind: 'partner', partnerId: PARTNER_ID, ip: '198.51.100.1' },
      })).resolves.toEqual({ ipClass: 'hosting', asn: 64500, provider: 'ipinfo' });

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(PARTNER_ID), expect.any(Error));
      warnSpy.mockRestore();
    });
  });

  it('runs the one-off IP-classification backfill job', async () => {
    runIpClassifyBackfill.mockResolvedValue({ partners: 2, devices: 3, complete: true });

    await expect(processPartnerTrustJob({ name: 'ip-classify-backfill', data: {} }))
      .resolves.toEqual({ partners: 2, devices: 3, complete: true });
  });

  it('does nothing when partner trust is off', async () => {
    process.env.PARTNER_TRUST_MODE = 'off';
    await processPartnerTrustJob({
      name: 'ip-classify',
      data: { kind: 'partner', partnerId: 'partner-1', ip: '198.51.100.1' },
    });
    expect(classify).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });
});

describe('billing fraud flag job', () => {
  const savedMode = process.env.PARTNER_TRUST_MODE;
  const savedFlag = process.env.PARTNER_TRUST_FRAUD_FLAGS_ENABLED;

  beforeEach(() => {
    process.env.PARTNER_TRUST_MODE = 'enforce';
    runBillingFraudFlagSweep.mockReset();
  });

  afterEach(() => {
    if (savedMode === undefined) delete process.env.PARTNER_TRUST_MODE;
    else process.env.PARTNER_TRUST_MODE = savedMode;
    if (savedFlag === undefined) delete process.env.PARTNER_TRUST_FRAUD_FLAGS_ENABLED;
    else process.env.PARTNER_TRUST_FRAUD_FLAGS_ENABLED = savedFlag;
  });

  function fakeQueue(existing: Array<{ name: string; key: string }> = []) {
    return {
      getRepeatableJobs: vi.fn().mockResolvedValue(existing),
      removeRepeatableByKey: vi.fn().mockResolvedValue(true),
      add: vi.fn().mockResolvedValue(undefined),
    };
  }

  it('runs the sweep and returns its result', async () => {
    runBillingFraudFlagSweep.mockResolvedValue({ restricted: 1, consumed: 1, leftPending: 0, malformed: 0 });

    await expect(processPartnerTrustJob({ name: PARTNER_TRUST_FRAUD_FLAGS_JOB, data: {} }))
      .resolves.toEqual({ restricted: 1, consumed: 1, leftPending: 0, malformed: 0 });
  });

  it('schedules the repeatable only when the flag is on, replacing any earlier one', async () => {
    process.env.PARTNER_TRUST_FRAUD_FLAGS_ENABLED = 'true';
    const queue = fakeQueue([{ name: PARTNER_TRUST_FRAUD_FLAGS_JOB, key: 'old-key' }]);

    await schedulePartnerTrustJobs(queue as never);

    expect(queue.removeRepeatableByKey).toHaveBeenCalledWith('old-key');
    expect(queue.add).toHaveBeenCalledWith(
      PARTNER_TRUST_FRAUD_FLAGS_JOB,
      {},
      expect.objectContaining({ repeat: { every: 120_000 } }),
    );
  });

  it('removes a leftover repeatable and schedules nothing when the flag is off', async () => {
    delete process.env.PARTNER_TRUST_FRAUD_FLAGS_ENABLED;
    const queue = fakeQueue([{ name: PARTNER_TRUST_FRAUD_FLAGS_JOB, key: 'old-key' }]);

    await schedulePartnerTrustJobs(queue as never);

    expect(queue.removeRepeatableByKey).toHaveBeenCalledWith('old-key');
    expect(queue.add).not.toHaveBeenCalledWith(PARTNER_TRUST_FRAUD_FLAGS_JOB, expect.anything(), expect.anything());
  });
});
