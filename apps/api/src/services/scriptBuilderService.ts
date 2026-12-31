/**
 * Script Builder Service
 *
 * Manages script builder AI sessions with script-focused system prompt
 * and curated tool whitelist. Reuses StreamingSessionManager for SDK
 * session lifecycle and SSE streaming.
 */

import { db, withSystemDbAccessContext } from '../db';
import { aiSessions, aiMessages } from '../db/schema';
import { eq, and, sql } from 'drizzle-orm';
import type { AuthContext } from '../middleware/auth';
import type { ScriptBuilderContext } from '@breeze/shared/types/ai';
import { buildScriptBuilderSystemPrompt } from './scriptBuilderPrompt';
import { getEffectiveAiBudget } from './effectiveSettings';
import { FALLBACK_ORG_ANCHOR, SESSION_ORG_ANCHOR_KEY } from './aiSessionOrgAnchor';
import type { SessionModelChoice } from './aiModels/sessionModel';

/**
 * Create a script builder session in the database.
 */
export async function createScriptBuilderSession(
  auth: AuthContext,
  options: { context?: ScriptBuilderContext; title?: string },
  choice: Pick<SessionModelChoice, 'offeringId' | 'offeringPartnerId' | 'options' | 'model' | 'billingSource'>,
): Promise<{ id: string; orgId: string }> {
  const orgId = auth.orgId ?? auth.accessibleOrgIds?.[0] ?? null;
  if (!orgId) throw new Error('Organization context required');
  const orgIsFallback = !auth.orgId && auth.accessibleOrgIds?.length !== 1;

  const systemPrompt = buildScriptBuilderSystemPrompt(options.context);

  // #6473 — script builder sessions run through the same runPreFlightChecks
  // turnCount >= maxTurns enforcement as regular chat sessions (aiAgentSdk.ts),
  // so without this they also fell back to the ai_sessions schema default
  // (50) instead of the configured org/partner maxTurnsPerSession.
  const budget = await withSystemDbAccessContext(() => getEffectiveAiBudget(orgId));

  const [session] = await db
    .insert(aiSessions)
    .values({
      orgId,
      userId: auth.user.id,
      // W03 (#7601): the registry choice; `model` is a provenance snapshot.
      model: choice.model,
      offeringId: choice.offeringId,
      offeringPartnerId: choice.offeringPartnerId,
      options: choice.options,
      billingSource: choice.billingSource,
      title: options.title ?? 'Script Builder',
      contextSnapshot: orgIsFallback ? { ...options.context, [SESSION_ORG_ANCHOR_KEY]: FALLBACK_ORG_ANCHOR } : options.context ?? null,
      systemPrompt,
      type: 'script_builder',
      maxTurns: budget.maxTurnsPerSession,
    })
    .returning();

  if (!session) throw new Error('Failed to create session');
  return { id: session.id, orgId };
}

/**
 * Get a script builder session the caller created: the row must be a
 * script_builder session, owned by the calling user, in an organization the
 * caller can access. The load, close, interrupt and approve routes resolve
 * their session here; the message route resolves it through the owner-bound
 * getSession in its pre-flight checks.
 */
export async function getScriptBuilderSession(sessionId: string, auth: AuthContext) {
  const conditions = [
    eq(aiSessions.id, sessionId),
    eq(aiSessions.type, 'script_builder'),
    eq(aiSessions.userId, auth.user.id),
  ];
  const orgCondition = auth.orgCondition(aiSessions.orgId);
  if (orgCondition) conditions.push(orgCondition);

  const [session] = await db
    .select()
    .from(aiSessions)
    .where(and(...conditions))
    .limit(1);

  return session ?? null;
}

/**
 * Get messages for a script builder session. Callers pass the id of a session
 * already resolved through getScriptBuilderSession.
 */
export async function getScriptBuilderMessages(sessionId: string) {
  return db
    .select()
    .from(aiMessages)
    .where(eq(aiMessages.sessionId, sessionId))
    .orderBy(aiMessages.createdAt);
}

/**
 * Update the system prompt with the latest editor state.
 * Called on each message to keep the AI aware of manual edits.
 * The update is bound to the calling user's own script builder session in an
 * organization the caller can access.
 */
export async function updateEditorContext(
  sessionId: string,
  context: ScriptBuilderContext,
  auth: AuthContext,
): Promise<string> {
  const systemPrompt = buildScriptBuilderSystemPrompt(context);

  const conditions = [
    eq(aiSessions.id, sessionId),
    eq(aiSessions.type, 'script_builder'),
    eq(aiSessions.userId, auth.user.id),
  ];
  const orgCondition = auth.orgCondition(aiSessions.orgId);
  if (orgCondition) conditions.push(orgCondition);

  await db
    .update(aiSessions)
    // How the org was chosen is fixed at creation: the new context must not erase it.
    .set({
      systemPrompt,
      contextSnapshot: sql`CASE WHEN ${aiSessions.contextSnapshot}->>${SESSION_ORG_ANCHOR_KEY}::text = ${FALLBACK_ORG_ANCHOR}
        THEN ${JSON.stringify({ ...context, [SESSION_ORG_ANCHOR_KEY]: FALLBACK_ORG_ANCHOR })}::jsonb
        ELSE ${JSON.stringify(context)}::jsonb END`,
    })
    .where(and(...conditions));

  return systemPrompt;
}

/**
 * Close a script builder session the caller created.
 */
export async function closeScriptBuilderSession(sessionId: string, auth: AuthContext) {
  const session = await getScriptBuilderSession(sessionId, auth);
  if (!session) throw new Error('Session not found');

  await db
    .update(aiSessions)
    .set({ status: 'closed' })
    .where(and(
      eq(aiSessions.id, session.id),
      eq(aiSessions.userId, auth.user.id),
      eq(aiSessions.orgId, session.orgId),
    ));
}
