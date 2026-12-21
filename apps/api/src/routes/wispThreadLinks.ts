/**
 * Wisp W08 (feature #9906; w00 A35) — the objects linked to a Wisp thread:
 *
 *   GET    /wisp/thread/:id/links            → 200 { data: { links } }
 *   GET    /wisp/thread/:id/links/neighbours → 200 { data: { links } } (read-only previews)
 *   POST   /wisp/thread/:id/links            → 201 { data: { link } }   body linkEntitySchema
 *   DELETE /wisp/thread/:id/links/:linkId    → 204
 *   POST   /wisp/thread/:id/mentions         → 200 { data: { mentions } } (a read: names in text → objects)
 *
 * Mounted under W02's `wispRoutes` beside W04's thread router, so every gate
 * of the hub applies (BREEZE_WISP_ENABLED 404, partner scope,
 * ai_sessions:use, the `wisp` entitlement). Grantor-only via W04's
 * `loadOwnThread`: another user's thread and a malformed id are the same 404.
 *
 * Reads and adds need the grant's live ceiling (`ceilingOf`; a paused or
 * ended grant is 409 grant_inactive): every link is re-resolved through
 * `resolveEntityRef` on each read and resolved before it is written. A
 * remove needs only ownership — a person can always drop a link from their
 * own thread. Both mutations are audited with `{ threadId, kind, entityId }`.
 */
import { Hono, type Context } from 'hono';
import { and, eq } from 'drizzle-orm';
import { linkEntitySchema, threadLinkParamsSchema, wispMentionsBodySchema, type WispLinkRefusal, type WispThreadLink } from '@breeze/shared';
import { zValidator } from '../lib/validation';
import type { AuthContext } from '../middleware/auth';
import { writeRouteAudit } from '../services/auditEvents';
import { db } from '../db';
import { wispThreadLinks } from '../db/schema/wispThreadLinks';
import { inSystemContext } from '../services/wisp/grantAuthority';
import {
  addLink,
  listWorkingSet,
  removeLink,
  ThreadLinkError,
  THREAD_LINK_REFUSAL_STATUS,
} from '../services/wisp/threadLinks';
import { isResolveFailure, resolveEntityRef } from '../services/wisp/entityRefs';
import { neighbourRefs } from '../services/wisp/entityRelations';
import { resolveMentions } from '../services/wisp/mentions';
import { listConcernsForCeiling } from '../services/wisp/concerns';
import { ceilingOf, ceilingRefusal, loadOwnThread } from './wispThreads';

const NOT_FOUND = { error: 'Wisp thread not found', code: 'not_found' } as const;
const LINK_NOT_FOUND = { error: 'Link not found', code: 'not_found' } as const;

const REFUSAL_MESSAGE: Record<WispLinkRefusal, string> = {
  not_found: 'That item was not found.',
  forbidden: 'You do not have access to that item.',
  outside_ceiling: 'That item is outside what you have delegated to Wisp.',
  outside_token_scope: 'That item is outside your current organization.',
  link_limit: 'This Wisp thread already has the maximum number of linked items.',
};

const authOf = (c: Context): AuthContext => c.get('auth') as AuthContext;

export const wispThreadLinkRoutes = new Hono();

wispThreadLinkRoutes.get('/:id/links', async (c) => {
  const own = await loadOwnThread(c);
  if (!own) return c.json(NOT_FOUND, 404);
  const outcome = await ceilingOf(own);
  if (!outcome.ok) return ceilingRefusal(c, outcome.reason);
  const concerns = await listConcernsForCeiling(outcome.ceiling, { status: ['open', 'snoozed'] });
  const links = await listWorkingSet({ auth: authOf(c), ceiling: outcome.ceiling }, own.thread.id, { concerns });
  return c.json({ data: { links } });
});

// Derived previews are authorized like stored links, but never inserted or touched.
wispThreadLinkRoutes.get('/:id/links/neighbours', zValidator('query', linkEntitySchema.pick({ kind: true, id: true })), async (c) => {
  const own = await loadOwnThread(c);
  if (!own) return c.json(NOT_FOUND, 404);
  const outcome = await ceilingOf(own);
  if (!outcome.ok) return ceilingRefusal(c, outcome.reason);
  const ctx = { auth: authOf(c), ceiling: outcome.ceiling };
  const ref = c.req.valid('query');
  const subject = await resolveEntityRef(ctx, ref);
  if (isResolveFailure(subject)) return c.json(LINK_NOT_FOUND, 404);

  const refs = await neighbourRefs(own.thread.partnerId, ref);
  const links: WispThreadLink[] = [];
  // Previews have no stored recency; this is when they were discovered.
  const discoveredAt = new Date().toISOString();
  for (const neighbour of refs) {
    const resolved = await resolveEntityRef(ctx, neighbour);
    if (isResolveFailure(resolved)) continue;
    links.push({
      id: null,
      ref: resolved.ref,
      label: resolved.label,
      status: resolved.status,
      href: resolved.href,
      source: 'auto',
      lastTouchedAt: discoveredAt,
      createdAt: discoveredAt,
    });
    if (links.length === 8) break;
  }
  return c.json({ data: { links } });
});

// Live names: which objects does this text name? A POST only because the text is
// too long for a URL. Nothing is written, so nothing is audited.
wispThreadLinkRoutes.post('/:id/mentions', zValidator('json', wispMentionsBodySchema), async (c) => {
  const own = await loadOwnThread(c);
  if (!own) return c.json(NOT_FOUND, 404);
  const outcome = await ceilingOf(own);
  if (!outcome.ok) return ceilingRefusal(c, outcome.reason);
  const mentions = await resolveMentions({ auth: authOf(c), ceiling: outcome.ceiling }, c.req.valid('json').text);
  return c.json({ data: { mentions } });
});

wispThreadLinkRoutes.post('/:id/links', zValidator('json', linkEntitySchema), async (c) => {
  const own = await loadOwnThread(c);
  if (!own) return c.json(NOT_FOUND, 404);
  const outcome = await ceilingOf(own);
  if (!outcome.ok) return ceilingRefusal(c, outcome.reason);
  const body = c.req.valid('json');
  let link;
  try {
    // `label` is accepted but never stored as given: the label is the entity's.
    link = await addLink(
      { auth: authOf(c), ceiling: outcome.ceiling },
      own.thread.id,
      { kind: body.kind, id: body.id, orgId: body.orgId },
      { source: 'user_pin', addedByGrantId: null },
    );
  } catch (err) {
    if (err instanceof ThreadLinkError) {
      return c.json({ error: REFUSAL_MESSAGE[err.code], code: err.code }, THREAD_LINK_REFUSAL_STATUS[err.code]);
    }
    throw err;
  }
  writeRouteAudit(c, {
    orgId: link.ref.orgId,
    partnerId: own.thread.partnerId,
    action: 'wisp.thread.link_added',
    resourceType: 'wisp_thread',
    resourceId: own.thread.id,
    details: { threadId: own.thread.id, kind: link.ref.kind, entityId: link.ref.id },
  });
  return c.json({ data: { link } }, 201);
});

// Pin by stored row id, re-resolving under the caller's live ceiling before promotion.
wispThreadLinkRoutes.post('/:id/links/:linkId/pin', async (c) => {
  const params = threadLinkParamsSchema.safeParse({ id: c.req.param('id'), linkId: c.req.param('linkId') });
  if (!params.success) {
    return c.json(threadLinkParamsSchema.shape.id.safeParse(c.req.param('id')).success ? LINK_NOT_FOUND : NOT_FOUND, 404);
  }
  const own = await loadOwnThread(c);
  if (!own) return c.json(NOT_FOUND, 404);
  const outcome = await ceilingOf(own);
  if (!outcome.ok) return ceilingRefusal(c, outcome.reason);
  const ctx = { auth: authOf(c), ceiling: outcome.ceiling };
  // Ownership is already established. Read only the target ref in system scope
  // so a row hidden by token RLS reaches addLink's explicit refusal, rather
  // than becoming a misleading 404. Cached labels/orgs are never authority.
  const [target] = await inSystemContext(() => db.select({
    kind: wispThreadLinks.entityKind,
    id: wispThreadLinks.entityId,
  }).from(wispThreadLinks).where(and(
    eq(wispThreadLinks.id, params.data.linkId),
    eq(wispThreadLinks.threadId, own.thread.id),
    eq(wispThreadLinks.partnerId, own.thread.partnerId),
  )).limit(1));
  if (!target) return c.json(LINK_NOT_FOUND, 404);
  let link;
  try {
    link = await addLink(ctx, own.thread.id, target, { source: 'user_pin', addedByGrantId: null });
  } catch (err) {
    if (err instanceof ThreadLinkError) {
      return c.json({ error: REFUSAL_MESSAGE[err.code], code: err.code }, THREAD_LINK_REFUSAL_STATUS[err.code]);
    }
    throw err;
  }
  writeRouteAudit(c, {
    orgId: link.ref.orgId,
    partnerId: own.thread.partnerId,
    action: 'wisp.thread.link_added',
    resourceType: 'wisp_thread',
    resourceId: own.thread.id,
    details: { threadId: own.thread.id, kind: link.ref.kind, entityId: link.ref.id, source: 'user_pin' },
  });
  return c.json({ data: { link } });
});

wispThreadLinkRoutes.delete('/:id/links/:linkId', async (c) => {
  const params = threadLinkParamsSchema.safeParse({ id: c.req.param('id'), linkId: c.req.param('linkId') });
  if (!params.success) {
    return c.json(threadLinkParamsSchema.shape.id.safeParse(c.req.param('id')).success ? LINK_NOT_FOUND : NOT_FOUND, 404);
  }
  const own = await loadOwnThread(c);
  if (!own) return c.json(NOT_FOUND, 404);
  const removed = await removeLink(own.thread.partnerId, own.thread.id, params.data.linkId);
  if (!removed) return c.json(LINK_NOT_FOUND, 404);
  writeRouteAudit(c, {
    orgId: removed.orgId,
    partnerId: own.thread.partnerId,
    action: 'wisp.thread.link_removed',
    resourceType: 'wisp_thread',
    resourceId: own.thread.id,
    details: { threadId: own.thread.id, kind: removed.entityKind, entityId: removed.entityId },
  });
  return c.body(null, 204);
});
