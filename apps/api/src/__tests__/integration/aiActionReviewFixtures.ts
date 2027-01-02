/**
 * #11990: a technician's chat with decided tool calls, written with the
 * privileged test connection. Synthetic data only.
 */
import { randomUUID } from 'node:crypto';
import { actionIntents, aiMessages, aiSessions, aiToolExecutions, approvalRequests } from '../../db/schema';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;
export const ago = (ms: number) => new Date(Date.now() - ms);

export interface Tenant { partnerId: string; orgId: string; siteId: string; userId: string }

export async function seedTenant(): Promise<Tenant> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const user = await createUser({ partnerId: partner.id, email: `action-review-${randomUUID()}@example.test` });
  return { partnerId: partner.id, orgId: org.id, siteId: site.id, userId: user.id };
}

export const seedDevice = async (t: { orgId: string; siteId: string }, hostname: string) =>
  (await createDevice({ orgId: t.orgId, siteId: t.siteId, hostname })).id;

export async function seedSession(t: Tenant, extra: Partial<typeof aiSessions.$inferInsert> = {}): Promise<string> {
  const [row] = await getTestDb().insert(aiSessions)
    .values({ orgId: t.orgId, userId: t.userId, model: 'claude-test', type: 'general', ...extra })
    .returning({ id: aiSessions.id });
  return row!.id;
}

export async function say(sessionId: string, content: string, createdAt: Date, role: 'user' | 'assistant' | 'system' | 'tool_result' = 'user') {
  await getTestDb().insert(aiMessages).values({ sessionId, role, content, createdAt });
}

interface CallOptions {
  at?: Date;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  errorMessage?: string | null;
}

export async function seedExecution(sessionId: string, o: CallOptions & { intentId?: string } = {}): Promise<string> {
  const [row] = await getTestDb().insert(aiToolExecutions).values({
    sessionId, toolName: o.toolName ?? 'manage_services', toolInput: o.toolInput ?? { action: 'restart' },
    status: 'completed', errorMessage: o.errorMessage ?? null, createdAt: o.at ?? ago(MINUTE), intentId: o.intentId ?? null,
  }).returning({ id: aiToolExecutions.id });
  return row!.id;
}

/** A Tier 2 call: its card is an approval request on the execution. */
export async function seedCard(
  t: Tenant,
  sessionId: string,
  status: 'pending' | 'approved' | 'denied' | 'expired' | 'reported',
  o: CallOptions & { refusalReason?: string } = {},
): Promise<string> {
  const executionId = await seedExecution(sessionId, o);
  const decided = status === 'approved' || status === 'denied';
  await getTestDb().insert(approvalRequests).values({
    userId: t.userId, executionId, requestingClientLabel: 'Breeze AI', actionLabel: 'Restart a service',
    actionToolName: 'manage_services', riskTier: 'medium', riskSummary: 'x', status,
    refusalReason: o.refusalReason ?? null, expiresAt: ago(-MINUTE), decidedAt: status === 'pending' ? null : ago(MINUTE / 2),
    ...(decided ? { decidedVia: 'session_tap' as const, decidedAssuranceLevel: 1 as const } : {}),
  });
  return executionId;
}

/** A Tier 3 call: its decision is on the action intent. */
export async function seedIntentCall(
  t: Tenant,
  sessionId: string,
  decision: Pick<typeof actionIntents.$inferInsert, 'status'> & Partial<typeof actionIntents.$inferInsert>,
  o: CallOptions = {},
): Promise<string> {
  const [intent] = await getTestDb().insert(actionIntents).values({
    orgId: t.orgId, partnerId: t.partnerId, requestedByUserId: t.userId, source: 'chat',
    originPrincipalKind: 'user_session', originPrincipalId: t.userId, requestingClientLabel: 'Breeze AI',
    actionName: 'run_script', argumentDigest: 'a'.repeat(64), idempotencyKey: randomUUID(),
    targetSummary: 'one device', impactSummary: 'runs a script', riskTier: 3,
    correlationId: randomUUID(), expiresAt: ago(-DAY), createdAt: o.at ?? ago(MINUTE), ...decision,
  }).returning({ id: actionIntents.id });
  return seedExecution(sessionId, { toolName: 'run_script', toolInput: {}, ...o, intentId: intent!.id });
}
