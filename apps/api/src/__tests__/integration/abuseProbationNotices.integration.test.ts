/**
 * Real-DB test for the probation notices of the abuse sweep: the selection SQL,
 * one notice per episode through the real persistSignals, and the property that
 * matters most, that an open notice is not an unresolved alert (which would
 * block the partner's promotion out of probation).
 */
import './setup';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { and, eq, isNull } from 'drizzle-orm';
import { withSystemDbAccessContext } from '../../db';
import { auditLogs, partnerAbuseSignals, partners } from '../../db/schema';
import { runAbuseDigest } from '../../services/abuseSignals';
import { computeProbationNotices } from '../../services/abuseSignals/probationNotices';
import { markDelivered, persistSignals } from '../../services/abuseSignals/persistence';
import { createPartner } from './db-utils';
import { getTestDb } from './setup';

const { sendOpsAlert } = vi.hoisted(() => ({ sendOpsAlert: vi.fn() }));
vi.mock('../../services/opsAlerts', async (orig) => ({
  ...(await orig<typeof import('../../services/opsAlerts')>()),
  isOpsAlertingConfigured: () => true,
  sendOpsAlert,
}));

const DAY_MS = 24 * 60 * 60 * 1000;
const ACTOR = '00000000-0000-0000-0000-000000000000';

type PartnerPatch = Partial<typeof partners.$inferInsert>;
async function seedPartner(patch: PartnerPatch): Promise<string> {
  const partner = await createPartner({ status: 'active' });
  await getTestDb().update(partners).set({ trustState: 'probation', ...patch }).where(eq(partners.id, partner.id));
  return partner.id;
}

async function seedDenial(partnerId: string, over: { capability?: string; result?: 'denied' | 'success'; ageDays?: number } = {}) {
  await getTestDb().insert(auditLogs).values({
    actorType: 'system',
    actorId: ACTOR,
    action: 'partner.trust.capability_denied',
    resourceType: 'partner',
    resourceId: partnerId,
    result: over.result ?? 'denied',
    details: { capability: over.capability ?? 'installer_distribute' },
    timestamp: new Date(Date.now() - (over.ageDays ?? 0) * DAY_MS),
  });
}

const compute = () => withSystemDbAccessContext(() => computeProbationNotices());
const keysFor = async (id: string) => (await compute()).filter((s) => s.partnerId === id).map((s) => s.signalKey);

beforeEach(() => {
  vi.stubEnv('IS_HOSTED', 'true');
  vi.stubEnv('PARTNER_TRUST_MODE', 'enforce');
});
afterEach(() => vi.unstubAllEnvs());

describe('computeProbationNotices (real DB)', () => {
  it('fires for a paying probation partner only', async () => {
    const paying = await seedPartner({ billingSubscriptionStatus: 'active' });
    const unpaid = await seedPartner({ billingSubscriptionStatus: 'incomplete' });
    const trusted = await seedPartner({ billingSubscriptionStatus: 'active', trustState: 'trusted' });
    const restricted = await seedPartner({ billingSubscriptionStatus: 'active', trustState: 'restricted' });

    expect(await keysFor(paying)).toEqual(['trust.probation_paid']);
    for (const id of [unpaid, trusted, restricted]) expect(await keysFor(id)).toEqual([]);
  });

  it('fires for a recent refused installer only', async () => {
    const refused = await seedPartner({});
    await seedDenial(refused);
    await seedDenial(refused);
    const old = await seedPartner({});
    await seedDenial(old, { ageDays: 8 });
    const otherCapability = await seedPartner({});
    await seedDenial(otherCapability, { capability: 'device_execute' });
    const shadow = await seedPartner({});
    await seedDenial(shadow, { result: 'success' });

    const mine = (await compute()).filter((s) => s.partnerId === refused);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ signalKey: 'trust.probation_installer_refused', evidence: { refusedAttempts: 2 } });
    for (const id of [old, otherCapability, shadow]) expect(await keysFor(id)).toEqual([]);
  });

  it('notifies once, leaves no open alert, and resolves when the partner leaves probation', async () => {
    const id = await seedPartner({ billingSubscriptionStatus: 'active' });
    const sweep = () => withSystemDbAccessContext(async () => persistSignals(await computeProbationNotices(), new Date(), new Set()));

    const first = await sweep();
    expect(first.toNotify.map((s) => s.partnerId)).toEqual([id]);
    await withSystemDbAccessContext(() => markDelivered(first.toNotify.map((s) => s.rowId), new Date()));
    expect((await sweep()).toNotify).toEqual([]);

    const open = () => getTestDb().select().from(partnerAbuseSignals)
      .where(and(eq(partnerAbuseSignals.partnerId, id), isNull(partnerAbuseSignals.resolvedAt)));
    expect((await open()).map((r) => r.severity)).toEqual(['info']);

    await getTestDb().update(partners).set({ trustState: 'trusted' }).where(eq(partners.id, id));
    await sweep();
    expect(await open()).toEqual([]);
  });
});

describe('runAbuseDigest (real DB)', () => {
  it('lists a watch signal first fired this week and leaves out a higher-scored old one', async () => {
    sendOpsAlert.mockReset().mockResolvedValue(true);
    const fresh = await seedPartner({ name: 'Fresh Co' });
    const stale = await seedPartner({ name: 'Stale Co' });
    const row = (partnerId: string, score: number, ageDays: number) => ({
      partnerId, signalKey: 'billing.cardholder_name_mismatch', severity: 'watch' as const, score, evidence: {},
      firstFiredAt: new Date(Date.now() - ageDays * DAY_MS), computedAt: new Date(),
    });
    await getTestDb().insert(partnerAbuseSignals).values([row(fresh, 55, 1), row(stale, 65, 30)]);

    await runAbuseDigest();

    const { body } = sendOpsAlert.mock.calls[0]![0] as { body: string };
    expect(body).toContain('watch: 2');
    expect(body).toContain('Fresh Co');
    expect(body).not.toContain('Stale Co');
  });
});
