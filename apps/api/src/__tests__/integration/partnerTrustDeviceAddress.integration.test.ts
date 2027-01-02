/**
 * The promotion run judges the enrolment addresses of a probation partner's
 * devices itself and promotes nobody before each one is judged. No
 * `ip-classify` job runs in any of these tests.
 *
 * Mocked: the classifier's answer and the billing client. The sweep, the
 * promotion decision, setTrustState and the audit writes run on real Postgres.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { classifyIp, sendOpsAlert } = vi.hoisted(() => ({ classifyIp: vi.fn(), sendOpsAlert: vi.fn(async () => true) }));

vi.mock('../../services/ipClassify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/ipClassify')>()),
  classifyIp,
}));
vi.mock('../../services/opsAlerts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/opsAlerts')>()),
  sendOpsAlert,
}));
vi.mock('../../services/breezeBillingClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/breezeBillingClient')>()),
  getBreezeBillingClient: () => ({
    closeOpenCheckouts: async () => ({ status: 'closed', expiredCheckoutSessionIds: [], canceledSubscriptionIds: [] }),
    hasFraudulentRefundMatch: async () => false,
    getSettledCardCharge: async () => ({
      chargeId: 'ch_test', settledAt: new Date(Date.now() - 3 * 86_400_000), disputed: false, refunded: false,
      paymentMethodType: 'card', threeDsAuthenticated: true, cardholderName: 'Synthetic Holder',
    }),
    getSignupRiskHold: async () => ({ status: 'pass' }),
  }),
}));

import { auditLogs, devices, partners } from '../../db/schema';
import { runPartnerTrustPromote } from '../../jobs/partnerTrustJobs';
import { readPromotionBlockers } from '../../services/partnerTrustBlockers';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const TOR = '198.51.100.23';
const OFFICE = '203.0.113.40';
const answer = (ipClass: string, provider = 'offline') => ({ ipClass, asn: null, provider });

const savedEnv = { IS_HOSTED: process.env.IS_HOSTED, PARTNER_TRUST_MODE: process.env.PARTNER_TRUST_MODE };

beforeEach(() => {
  process.env.IS_HOSTED = 'true';
  process.env.PARTNER_TRUST_MODE = 'enforce';
  classifyIp.mockReset();
  sendOpsAlert.mockClear();
  classifyIp.mockImplementation(async (ip: string) => answer(ip === TOR ? 'tor' : 'unknown'));
});
afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** A partner that passes every other promotion gate, with one device per address. */
async function eligiblePartner(addresses: string[], trustState: 'probation' | 'trusted' = 'probation') {
  const partner = (await createPartner())!;
  await getTestDb().update(partners).set({
    trustState,
    createdAt: new Date(Date.now() - 5 * 86_400_000),
    emailVerifiedAt: new Date(),
    signupIp: OFFICE,
    signupIpClass: 'business',
    signupIpClassifiedAt: new Date(),
    signupIpClassSource: 'ipinfo',
  }).where(eq(partners.id, partner.id));
  const org = (await createOrganization({ partnerId: partner.id }))!;
  const site = (await createSite({ orgId: org.id }))!;
  const rows = addresses.length === 0 ? [] : await getTestDb().insert(devices).values(addresses.map((ip) => ({
    orgId: org.id, siteId: site.id, agentId: `enrol-ip-${randomUUID()}`, hostname: `enrol-${randomUUID().slice(0, 8)}`,
    osType: 'windows' as const, osVersion: 'test', architecture: 'x64', agentVersion: 'test', status: 'online' as const,
    enrollmentIp: ip,
  }))).returning({ id: devices.id });
  return { partnerId: partner.id, deviceIds: rows.map((row) => row.id) };
}

const trustOf = async (partnerId: string) => (await getTestDb().select({ state: partners.trustState })
  .from(partners).where(eq(partners.id, partnerId)))[0]!.state;
const address = async (deviceId: string) => (await getTestDb().select({
  ipClass: devices.enrollmentIpClass, classifiedAt: devices.enrollmentIpClassifiedAt,
}).from(devices).where(eq(devices.id, deviceId)))[0]!;

describe('promotion judges the enrolment addresses itself', () => {
  runDb('an address with a finding keeps the partner on probation without a classification job', async () => {
    const { partnerId, deviceIds } = await eligiblePartner([OFFICE, TOR]);

    await runPartnerTrustPromote();

    expect(await trustOf(partnerId)).toBe('probation');
    expect(await address(deviceIds[1]!)).toEqual({ ipClass: 'tor', classifiedAt: expect.any(Date) });
    expect(await address(deviceIds[0]!)).toEqual({ ipClass: 'unknown', classifiedAt: expect.any(Date) });
  });

  runDb('a partner whose addresses are all clear is promoted in the same run, once', async () => {
    const { partnerId } = await eligiblePartner([OFFICE]);

    await runPartnerTrustPromote();
    await runPartnerTrustPromote();

    expect(await trustOf(partnerId)).toBe('trusted');
    const changes = await getTestDb().select({ id: auditLogs.id }).from(auditLogs).where(and(
      eq(auditLogs.resourceId, partnerId), eq(auditLogs.action, 'partner.trust.promoted'),
    ));
    expect(changes).toHaveLength(1);
    expect(classifyIp).toHaveBeenCalledTimes(1);
  });

  runDb('nobody is promoted on an address the classifier could not judge; the next run asks again', async () => {
    const { partnerId, deviceIds } = await eligiblePartner([TOR]);
    classifyIp.mockResolvedValueOnce(answer('unknown', 'none'));

    await runPartnerTrustPromote();
    expect(await trustOf(partnerId)).toBe('probation');
    expect((await address(deviceIds[0]!)).classifiedAt).toBeNull();

    await runPartnerTrustPromote();
    expect(await trustOf(partnerId)).toBe('probation');
    expect((await address(deviceIds[0]!)).ipClass).toBe('tor');
  });

  runDb('a classifier that is away is asked for three partners per run, three times each', async () => {
    const addresses = Array.from({ length: 5 }, (_, i) => `198.51.100.${100 + i}`);
    const partnersOnProbation = await Promise.all(Array.from({ length: 6 }, () => eligiblePartner(addresses)));
    classifyIp.mockResolvedValue(answer('unknown', 'none'));
    await runPartnerTrustPromote();
    expect(classifyIp).toHaveBeenCalledTimes(9);
    for (const { partnerId } of partnersOnProbation) expect(await trustOf(partnerId)).toBe('probation');
  });

  runDb('a slow classifier is asked for five minutes per run; the rest of the partners stay on probation until the next one', async () => {
    const onProbation = await Promise.all(Array.from({ length: 4 }, () => eligiblePartner([OFFICE])));
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    classifyIp.mockImplementation(async () => { now += 3 * 60_000; return answer('unknown'); });
    const trusted = async () => (await Promise.all(onProbation.map(({ partnerId }) => trustOf(partnerId)))).filter((state) => state === 'trusted').length;
    try {
      await runPartnerTrustPromote();
      expect(classifyIp).toHaveBeenCalledTimes(2);
      expect(await trusted()).toBe(2);
      await runPartnerTrustPromote();
      expect(await trusted()).toBe(4);
    } finally {
      vi.restoreAllMocks();
    }
  });

  runDb('partners whose addresses never get an answer do not keep the others waiting, wherever the run starts', async () => {
    const dead = (i: number) => [`198.51.100.${10 + i}`, `198.51.100.${20 + i}`, `198.51.100.${30 + i}`, `198.51.100.${40 + i}`];
    const held = [await eligiblePartner(dead(0)), await eligiblePartner(dead(1))];
    const clear = [await eligiblePartner([OFFICE]), await eligiblePartner([OFFICE])];
    classifyIp.mockImplementation(async (ip: string) => (ip === OFFICE ? answer('unknown') : answer('unknown', 'none')));
    await runPartnerTrustPromote();
    expect(await Promise.all(clear.map(({ partnerId }) => trustOf(partnerId)))).toEqual(['trusted', 'trusted']);
    expect(await Promise.all(held.map(({ partnerId }) => trustOf(partnerId)))).toEqual(['probation', 'probation']);
  });

  runDb('a run starts behind any partner and still takes each one exactly once', async () => {
    const addressOf = new Map<string, string>();
    for (let i = 0; i < 5; i += 1) {
      const ip = `203.0.113.${60 + i}`;
      addressOf.set((await eligiblePartner([ip])).partnerId, ip);
    }
    const ids = [...addressOf.keys()].sort();
    await runPartnerTrustPromote({ startAfter: ids[2]! });
    expect(classifyIp.mock.calls.map(([ip]) => ip))
      .toEqual([ids[3], ids[4], ids[0], ids[1], ids[2]].map((id) => addressOf.get(id!)));
  });

  runDb('staff hear, once, about a partner that only an unanswered address holds back', async () => {
    const waiting = await eligiblePartner(['198.51.100.99']);
    const recent = await eligiblePartner(['198.51.100.98']);
    const alsoOther = await eligiblePartner(['198.51.100.97']);
    const dayAgo = new Date(Date.now() - 25 * 3_600_000);
    await getTestDb().update(devices).set({ installEnrolledAt: dayAgo })
      .where(inArray(devices.id, [...waiting.deviceIds, ...alsoOther.deviceIds]));
    await getTestDb().update(partners).set({ emailVerifiedAt: null }).where(eq(partners.id, alsoOther.partnerId));
    classifyIp.mockResolvedValue(answer('unknown', 'none'));

    await runPartnerTrustPromote();
    await runPartnerTrustPromote();

    expect(sendOpsAlert).toHaveBeenCalledTimes(1);
    expect(sendOpsAlert).toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringContaining(waiting.partnerId) }));
    const blockers = await readPromotionBlockers([waiting.partnerId, recent.partnerId]);
    expect(blockers.get(waiting.partnerId)?.blockers).toEqual(['device_ip_unclassified']);
    expect(blockers.get(recent.partnerId)?.blockers).toEqual(['device_ip_unclassified']);
  });

  runDb('one address that never gets an answer holds its own partner only', async () => {
    const stuck = '198.51.100.99';
    const partnersOnProbation = [
      await eligiblePartner([stuck, OFFICE]), await eligiblePartner([OFFICE]), await eligiblePartner([OFFICE]),
    ];
    classifyIp.mockImplementation(async (ip: string) => (ip === stuck ? answer('unknown', 'none') : answer('unknown')));
    await runPartnerTrustPromote();
    expect(await Promise.all(partnersOnProbation.map(({ partnerId }) => trustOf(partnerId))))
      .toEqual(['probation', 'trusted', 'trusted']);
  });

  runDb('"nothing found" from offline lists that are not current does not settle an address', async () => {
    const { partnerId, deviceIds } = await eligiblePartner([TOR]);
    classifyIp.mockResolvedValue(answer('unknown', 'offline-partial'));
    await runPartnerTrustPromote();
    expect(await trustOf(partnerId)).toBe('probation');
    expect((await address(deviceIds[0]!)).classifiedAt).toBeNull();
  });

  runDb('a partner with more open addresses than one run takes waits for the rest', async () => {
    const { partnerId } = await eligiblePartner(Array.from({ length: 26 }, (_, i) => `203.0.113.${100 + i}`));
    await runPartnerTrustPromote();
    expect(await trustOf(partnerId)).toBe('probation');
    await runPartnerTrustPromote();
    expect(await trustOf(partnerId)).toBe('trusted');
  });

  runDb('a trusted partner is left alone', async () => {
    const { partnerId, deviceIds } = await eligiblePartner([TOR], 'trusted');
    await runPartnerTrustPromote();
    expect(await trustOf(partnerId)).toBe('trusted');
    expect((await address(deviceIds[0]!)).classifiedAt).toBeNull();
    expect(classifyIp).not.toHaveBeenCalled();
  });
});
