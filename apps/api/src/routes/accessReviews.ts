import { Hono } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { and, eq, inArray } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import {
  accessReviews,
  accessReviewItems,
  users,
  roles,
  partnerUsers,
  organizationUsers
} from '../db/schema';
import { authMiddleware, requireMfa, requirePermission } from '../middleware/auth';
import { getEmailService } from '../services/email';
import { buildAccessReviewNotifyEmail } from '../services/accessReviewNotifyEmail';
import { PERMISSIONS } from '../services/permissions';
import { writeRouteAudit } from '../services/auditEvents';
import { advanceUserEpochs, revokeAllRefreshFamilies, runPostCommitCleanup } from '../services/authLifecycle';
import { cancelPendingEmailChange } from '../services/pendingEmailCancellation';
import { canManagePartnerWidePolicies } from '../services/partnerWideAccess';
import { neutralizeUserIfOrphaned } from '../services/userNeutralization';
import { assertNoMembershipOutsideScope, MembershipOutsideScopeError } from '../services/membershipOutsideScope';
import { sweepPendingFactorArtifacts } from '../services/mfaFactorReset';
import { assertCanManageTarget } from '../services/roleAssignment';
import { getRolesPermissionGrants, type PermissionGrant } from '../services/roleInheritance';
import { canSelfDecideAccessReviewItem } from '../services/accessReviewSelfDecision';
import { jsonError } from '../lib/jsonError';
import { ERROR_CODES } from '@breeze/shared';

export const accessReviewRoutes = new Hono();

accessReviewRoutes.use('*', authMiddleware);
accessReviewRoutes.use('*', async (c, next) => {
  const auth = c.get('auth');
  if (!auth || auth.scope !== 'partner') {
    await next();
    return;
  }

  if (!auth.partnerId) {
    throw new HTTPException(403, { message: 'Partner context required' });
  }

  if (!canManagePartnerWidePolicies(auth)) {
    throw new HTTPException(403, { message: 'Full partner organization access required' });
  }

  await next();
});

// Zod schemas for validation
const createReviewSchema = z.object({
  name: z.string().min(1, 'Name is required').max(255),
  description: z.string().optional(),
  dueDate: z.string().datetime().optional(),
  reviewerId: z.string().guid().optional()
});

const updateItemSchema = z.object({
  decision: z.enum(['approved', 'revoked', 'pending']),
  notes: z.string().optional()
});

type ScopeContext =
  | { scope: 'partner'; partnerId: string }
  | { scope: 'organization'; orgId: string };

function getScopeContext(auth: { scope: string; partnerId: string | null; orgId: string | null }): ScopeContext {
  if (auth.scope === 'partner' && auth.partnerId) {
    return { scope: 'partner', partnerId: auth.partnerId };
  }

  if (auth.scope === 'organization' && auth.orgId) {
    return { scope: 'organization', orgId: auth.orgId };
  }

  throw new HTTPException(403, { message: 'Partner or organization context required' });
}

// GET /access-reviews - List access reviews
accessReviewRoutes.get(
  '/',
  requirePermission(PERMISSIONS.USERS_READ.resource, PERMISSIONS.USERS_READ.action),
  async (c) => {
    const auth = c.get('auth');
    const scopeContext = getScopeContext(auth);

    let whereClause;
    if (scopeContext.scope === 'partner') {
      whereClause = eq(accessReviews.partnerId, scopeContext.partnerId);
    } else {
      whereClause = eq(accessReviews.orgId, scopeContext.orgId);
    }

    const reviews = await db
      .select({
        id: accessReviews.id,
        name: accessReviews.name,
        description: accessReviews.description,
        status: accessReviews.status,
        reviewerId: accessReviews.reviewerId,
        reviewerName: users.name,
        dueDate: accessReviews.dueDate,
        createdAt: accessReviews.createdAt,
        completedAt: accessReviews.completedAt
      })
      .from(accessReviews)
      .leftJoin(users, eq(accessReviews.reviewerId, users.id))
      .where(whereClause)
      .orderBy(accessReviews.createdAt);

    return c.json({ data: reviews });
  }
);

// POST /access-reviews - Create new review
accessReviewRoutes.post(
  '/',
  requirePermission(PERMISSIONS.USERS_WRITE.resource, PERMISSIONS.USERS_WRITE.action),
  requireMfa(),
  zValidator('json', createReviewSchema),
  async (c) => {
    const auth = c.get('auth');
    const scopeContext = getScopeContext(auth);
    const data = c.req.valid('json');

    const result = await db.transaction(async (tx) => {
      // Create the access review
      const [review] = await tx
        .insert(accessReviews)
        .values({
          partnerId: scopeContext.scope === 'partner' ? scopeContext.partnerId : null,
          orgId: scopeContext.scope === 'organization' ? scopeContext.orgId : null,
          name: data.name,
          description: data.description,
          dueDate: data.dueDate ? new Date(data.dueDate) : null,
          reviewerId: data.reviewerId || auth.user.id,
          status: 'pending'
        })
        .returning();

      if (!review) {
        throw new HTTPException(500, { message: 'Failed to create access review' });
      }

      // Get all users in scope to generate review items
      let usersInScope: Array<{ userId: string; roleId: string }> = [];

      if (scopeContext.scope === 'partner') {
        usersInScope = await tx
          .select({
            userId: partnerUsers.userId,
            roleId: partnerUsers.roleId
          })
          .from(partnerUsers)
          .where(eq(partnerUsers.partnerId, scopeContext.partnerId));
      } else {
        usersInScope = await tx
          .select({
            userId: organizationUsers.userId,
            roleId: organizationUsers.roleId
          })
          .from(organizationUsers)
          .where(eq(organizationUsers.orgId, scopeContext.orgId));
      }

      // Create review items for each user
      if (usersInScope.length > 0) {
        await tx.insert(accessReviewItems).values(
          usersInScope.map((u) => ({
            reviewId: review.id,
            userId: u.userId,
            roleId: u.roleId,
            decision: 'pending' as const
          }))
        );
      }

      return { review, itemCount: usersInScope.length };
    });

    writeRouteAudit(c, {
      orgId: scopeContext.scope === 'organization' ? scopeContext.orgId : null,
      action: 'access_review.create',
      resourceType: 'access_review',
      resourceId: result.review.id,
      resourceName: result.review.name,
      details: { itemCount: result.itemCount }
    });

    return c.json(
      {
        id: result.review.id,
        name: result.review.name,
        status: result.review.status,
        itemCount: result.itemCount
      },
      201
    );
  }
);

// GET /access-reviews/:id - Get review with items
accessReviewRoutes.get(
  '/:id',
  requirePermission(PERMISSIONS.USERS_READ.resource, PERMISSIONS.USERS_READ.action),
  async (c) => {
    const auth = c.get('auth');
    const scopeContext = getScopeContext(auth);
    const reviewId = c.req.param('id')!;

    // Get the review
    let whereClause;
    if (scopeContext.scope === 'partner') {
      whereClause = and(
        eq(accessReviews.id, reviewId),
        eq(accessReviews.partnerId, scopeContext.partnerId)
      );
    } else {
      whereClause = and(
        eq(accessReviews.id, reviewId),
        eq(accessReviews.orgId, scopeContext.orgId)
      );
    }

    const [review] = await db
      .select({
        id: accessReviews.id,
        name: accessReviews.name,
        description: accessReviews.description,
        status: accessReviews.status,
        reviewerId: accessReviews.reviewerId,
        dueDate: accessReviews.dueDate,
        createdAt: accessReviews.createdAt,
        completedAt: accessReviews.completedAt
      })
      .from(accessReviews)
      .where(whereClause)
      .limit(1);

    if (!review) {
      return c.json({ error: 'Access review not found' }, 404);
    }

    // Get the review items with user and role details
    const items = await db
      .select({
        id: accessReviewItems.id,
        userId: accessReviewItems.userId,
        userName: users.name,
        userEmail: users.email,
        lastActiveAt: users.lastLoginAt,
        roleId: accessReviewItems.roleId,
        roleName: roles.name,
        decision: accessReviewItems.decision,
        notes: accessReviewItems.notes,
        reviewedAt: accessReviewItems.reviewedAt,
        selfDecided: accessReviewItems.selfDecided
      })
      .from(accessReviewItems)
      .innerJoin(users, eq(accessReviewItems.userId, users.id))
      .innerJoin(roles, eq(accessReviewItems.roleId, roles.id))
      .where(eq(accessReviewItems.reviewId, reviewId));

    const roleIds = Array.from(new Set(items.map((item) => item.roleId)));
    // Runtime grants: the role's own rows plus every ancestor's (#9600/#11702).
    const grantsByRole = roleIds.length > 0
      ? await getRolesPermissionGrants(roleIds)
      : new Map<string, PermissionGrant[]>();
    const permissionsByRole = new Map<string, string[]>();
    for (const [roleId, grants] of grantsByRole) {
      permissionsByRole.set(roleId, grants.map((g) => `${g.resource}:${g.action}`));
    }

    const itemsWithPermissions = items.map((item) => ({
      ...item,
      permissions: permissionsByRole.get(item.roleId) ?? []
    }));

    // How the caller's OWN item (if any) may be decided, so the UI can disable
    // or warn before the PATCH refuses. Advisory only — PATCH re-evaluates.
    // null: no own item in an open review, nothing to gate.
    let selfDecision: 'blocked' | 'single_admin_exception' | null = null;
    if (review.status !== 'completed' && items.some((item) => item.userId === auth.user.id)) {
      selfDecision = (await canSelfDecideAccessReviewItem(scopeContext, auth.user.id))
        ? 'single_admin_exception'
        : 'blocked';
    }

    return c.json({
      ...review,
      items: itemsWithPermissions,
      viewer: { userId: auth.user.id, selfDecision }
    });
  }
);

// POST /access-reviews/:id/notify - Email the assigned reviewer.
// Always 200 for a found review: `emailed:false` carries a machine-readable
// `reason` so the UI can fall back to mailto: with a visible explanation.
accessReviewRoutes.post(
  '/:id/notify',
  requirePermission(PERMISSIONS.USERS_WRITE.resource, PERMISSIONS.USERS_WRITE.action),
  async (c) => {
    const auth = c.get('auth');
    const scopeContext = getScopeContext(auth);
    const reviewId = c.req.param('id')!;

    const whereClause =
      scopeContext.scope === 'partner'
        ? and(eq(accessReviews.id, reviewId), eq(accessReviews.partnerId, scopeContext.partnerId))
        : and(eq(accessReviews.id, reviewId), eq(accessReviews.orgId, scopeContext.orgId));

    const [review] = await db
      .select({
        id: accessReviews.id,
        name: accessReviews.name,
        status: accessReviews.status,
        dueDate: accessReviews.dueDate,
        reviewerId: accessReviews.reviewerId
      })
      .from(accessReviews)
      .where(whereClause)
      .limit(1);

    if (!review) {
      return c.json({ error: 'Access review not found' }, 404);
    }
    if (review.status === 'completed') {
      return c.json({ error: 'Review is already completed' }, 400);
    }

    const [reviewer] = review.reviewerId
      ? await db.select({ email: users.email }).from(users).where(eq(users.id, review.reviewerId)).limit(1)
      : [];
    if (!reviewer?.email) {
      return c.json({ emailed: false, reason: 'no_reviewer_email' });
    }

    const emailService = getEmailService();
    if (!emailService) {
      return c.json({ emailed: false, reason: 'email_not_configured' });
    }

    const appBaseUrl = process.env.DASHBOARD_URL || process.env.PUBLIC_APP_URL || 'http://localhost:4321';
    const template = buildAccessReviewNotifyEmail({
      reviewName: review.name,
      dueDate: review.dueDate,
      appBaseUrl
    });

    try {
      await emailService.sendEmail({
        to: reviewer.email,
        subject: template.subject,
        html: template.html,
        text: template.text,
        purpose: 'staff.access_review_notice'
      });
    } catch (error) {
      console.error(`[AccessReviews] Failed to email reviewer for review ${review.id}:`, error);
      return c.json({ emailed: false, reason: 'send_failed' });
    }

    return c.json({ emailed: true, recipients: 1 });
  }
);

// PATCH /access-reviews/:id/items/:itemId - Update decision on an item
accessReviewRoutes.patch(
  '/:id/items/:itemId',
  requirePermission(PERMISSIONS.USERS_WRITE.resource, PERMISSIONS.USERS_WRITE.action),
  requireMfa(),
  zValidator('json', updateItemSchema),
  async (c) => {
    const auth = c.get('auth');
    const scopeContext = getScopeContext(auth);
    const reviewId = c.req.param('id')!;
    const itemId = c.req.param('itemId')!;
    const data = c.req.valid('json');

    // Verify the review belongs to this scope
    let whereClause;
    if (scopeContext.scope === 'partner') {
      whereClause = and(
        eq(accessReviews.id, reviewId),
        eq(accessReviews.partnerId, scopeContext.partnerId)
      );
    } else {
      whereClause = and(
        eq(accessReviews.id, reviewId),
        eq(accessReviews.orgId, scopeContext.orgId)
      );
    }

    // Row lock held until this request's transaction commits: completion
    // takes the same lock before it reads the decisions it applies, so a
    // decision either lands before completion reads it or sees the review
    // completed.
    const [review] = await db
      .select({ id: accessReviews.id, status: accessReviews.status })
      .from(accessReviews)
      .where(whereClause)
      .for('update')
      .limit(1);

    if (!review) {
      return c.json({ error: 'Access review not found' }, 404);
    }

    if (review.status === 'completed') {
      return c.json({ error: 'Cannot modify completed review' }, 400);
    }

    const [item] = await db
      .select({ id: accessReviewItems.id, userId: accessReviewItems.userId })
      .from(accessReviewItems)
      .where(
        and(
          eq(accessReviewItems.id, itemId),
          eq(accessReviewItems.reviewId, reviewId)
        )
      )
      .limit(1);

    if (!item) {
      return c.json({ error: 'Review item not found' }, 404);
    }

    // Separation of duties: nobody decides the item about their own access,
    // unless no one else in this review's scope could decide it (single-admin
    // exception) — then it is allowed and flagged on the item. Any write to
    // your own item counts, including a reset to 'pending'.
    const isOwnItem = item.userId === auth.user.id;
    if (isOwnItem && !(await canSelfDecideAccessReviewItem(scopeContext, auth.user.id))) {
      return jsonError(
        c,
        403,
        ERROR_CODES.ACCESS_REVIEW_SELF_DECISION,
        'You cannot decide on your own access. Another administrator must review this item.'
      );
    }
    // Only a standing decision is flagged; a reset to 'pending' clears it, and
    // a decision by someone else replaces (and clears) an earlier self-decision.
    const selfDecided = isOwnItem && data.decision !== 'pending';

    // Update the item
    const [updated] = await db
      .update(accessReviewItems)
      .set({
        decision: data.decision,
        notes: data.notes,
        reviewedAt: new Date(),
        reviewedBy: auth.user.id,
        selfDecided
      })
      .where(
        and(
          eq(accessReviewItems.id, itemId),
          eq(accessReviewItems.reviewId, reviewId)
        )
      )
      .returning({
        id: accessReviewItems.id,
        decision: accessReviewItems.decision,
        notes: accessReviewItems.notes,
        reviewedAt: accessReviewItems.reviewedAt,
        selfDecided: accessReviewItems.selfDecided
      });

    if (!updated) {
      return c.json({ error: 'Review item not found' }, 404);
    }

    // Update review status to in_progress if still pending
    if (review.status === 'pending') {
      await db
        .update(accessReviews)
        .set({ status: 'in_progress', updatedAt: new Date() })
        .where(eq(accessReviews.id, reviewId));
    }

    writeRouteAudit(c, {
      orgId: scopeContext.scope === 'organization' ? scopeContext.orgId : null,
      action: 'access_review.item.update',
      resourceType: 'access_review_item',
      resourceId: updated.id,
      details: {
        reviewId,
        decision: data.decision,
        subjectUserId: item.userId,
        selfDecided
      }
    });

    return c.json(updated);
  }
);

// POST /access-reviews/:id/complete - Mark review as complete and apply revocations
accessReviewRoutes.post(
  '/:id/complete',
  requirePermission(PERMISSIONS.USERS_WRITE.resource, PERMISSIONS.USERS_WRITE.action),
  requireMfa(),
  async (c) => {
    const auth = c.get('auth');
    const scopeContext = getScopeContext(auth);
    const reviewId = c.req.param('id')!;

    // Verify the review belongs to this scope
    let whereClause;
    if (scopeContext.scope === 'partner') {
      whereClause = and(
        eq(accessReviews.id, reviewId),
        eq(accessReviews.partnerId, scopeContext.partnerId)
      );
    } else {
      whereClause = and(
        eq(accessReviews.id, reviewId),
        eq(accessReviews.orgId, scopeContext.orgId)
      );
    }

    const [review] = await db
      .select({ id: accessReviews.id, status: accessReviews.status })
      .from(accessReviews)
      .where(whereClause)
      .limit(1);

    if (!review) {
      return c.json({ error: 'Access review not found' }, 404);
    }

    if (review.status === 'completed') {
      return c.json({ error: 'Review is already completed' }, 400);
    }

    // Check if there are any pending items
    const pendingItems = await db
      .select({ id: accessReviewItems.id })
      .from(accessReviewItems)
      .where(
        and(
          eq(accessReviewItems.reviewId, reviewId),
          eq(accessReviewItems.decision, 'pending')
        )
      )
      .limit(1);

    if (pendingItems.length > 0) {
      return c.json({ error: 'Cannot complete review with pending items' }, 400);
    }

    // Get all revoked items
    const revokedItems = await db
      .select({
        userId: accessReviewItems.userId
      })
      .from(accessReviewItems)
      .where(
        and(
          eq(accessReviewItems.reviewId, reviewId),
          eq(accessReviewItems.decision, 'revoked')
        )
      );

    const revokedUserIds = revokedItems.map((item) => item.userId);
    const uniqueRevokedUserIds = [...new Set(revokedUserIds)];

    // Recheck the authoritative capability immediately before escalating to a
    // system DB context for partner-wide membership revocations. Never infer
    // this from RLS-filtered organization rows (including an empty set).
    if (scopeContext.scope === 'partner' && !canManagePartnerWidePolicies(auth)) {
      return c.json({ error: 'Full partner organization access required' }, 403);
    }

    // Same rank + scope gate every other cross-user mutation in routes/users.ts
    // applies (DELETE /:id, POST /:id/mfa/reset, POST /:id/role):
    // `PATCH /:id/items/:itemId` lets any USERS_WRITE holder mark an item
    // 'revoked' with no rank/site check of its own, so this completion step
    // is the only place left to stop a lower-ranked or site-restricted
    // reviewer from revoking a higher-ranked or out-of-reach admin's access.
    // Checked against each target's CURRENT membership (not the roleId
    // captured on the review item at creation time, which can be stale) and
    // BEFORE the apply transaction, so one unauthorized item fails the whole
    // completion — never a partial apply.
    if (uniqueRevokedUserIds.length > 0) {
      const targetsById = new Map<
        string,
        { roleId: string; roleIsSystem: boolean; siteIds?: string[] | null }
      >();

      if (scopeContext.scope === 'partner') {
        const rows = await db
          .select({
            userId: partnerUsers.userId,
            roleId: roles.id,
            roleIsSystem: roles.isSystem
          })
          .from(partnerUsers)
          .innerJoin(roles, eq(partnerUsers.roleId, roles.id))
          .where(
            and(
              eq(partnerUsers.partnerId, scopeContext.partnerId),
              inArray(partnerUsers.userId, uniqueRevokedUserIds)
            )
          );
        for (const row of rows) {
          targetsById.set(row.userId, { roleId: row.roleId, roleIsSystem: row.roleIsSystem });
        }
      } else {
        const rows = await db
          .select({
            userId: organizationUsers.userId,
            roleId: roles.id,
            roleIsSystem: roles.isSystem,
            siteIds: organizationUsers.siteIds
          })
          .from(organizationUsers)
          .innerJoin(roles, eq(organizationUsers.roleId, roles.id))
          .where(
            and(
              eq(organizationUsers.orgId, scopeContext.orgId),
              inArray(organizationUsers.userId, uniqueRevokedUserIds)
            )
          );
        for (const row of rows) {
          targetsById.set(row.userId, {
            roleId: row.roleId,
            roleIsSystem: row.roleIsSystem,
            siteIds: row.siteIds
          });
        }
      }

      for (const userId of uniqueRevokedUserIds) {
        const target = targetsById.get(userId);
        // Membership already gone (e.g. removed by a concurrent request) —
        // the delete below is a no-op for this id, nothing to authorize.
        if (!target) continue;

        const manageError = await assertCanManageTarget(c, auth, scopeContext, {
          roleId: target.roleId,
          isSystem: target.roleIsSystem,
          siteIds: target.siteIds
        });
        if (manageError) {
          return c.json({ error: `Cannot complete review: ${manageError}` }, 403);
        }
      }
    }

    // Task 9: this is a MULTI-user mutation revoking OTHER users' access.
    // refresh_token_families is user-id-scoped under RLS (self OR system);
    // the ambient request context here is the caller's own partner/org
    // scope, which cannot see (let alone revoke) another user's family rows.
    // Run the whole apply transaction under a system context so the epoch
    // bump + family revoke are visible/effective for every revoked user —
    // otherwise this is the classic RLS silent-zero-row-write trap.
    const applyCompletion = () => runOutsideDbContext(() =>
      withSystemDbAccessContext(() =>
        db.transaction(async (tx) => {
          // Lock the review, then re-read its decisions inside this
          // transaction. The revocations applied below must be exactly the
          // decisions the review holds when it is marked completed; if a
          // decision changed after the checks above, or another completion
          // got here first, nothing is applied and the caller reloads.
          const [lockedReview] = await tx
            .select({ id: accessReviews.id, status: accessReviews.status })
            .from(accessReviews)
            .where(whereClause)
            .for('update')
            .limit(1);
          if (!lockedReview || lockedReview.status === 'completed') {
            throw new HTTPException(409, { message: 'Review changed. Reload it before completing.' });
          }
          const currentItems = await tx
            .select({ userId: accessReviewItems.userId, decision: accessReviewItems.decision })
            .from(accessReviewItems)
            .where(eq(accessReviewItems.reviewId, reviewId));
          const currentRevoked = currentItems
            .filter((item) => item.decision === 'revoked')
            .map((item) => item.userId)
            .sort();
          const checkedRevoked = [...revokedUserIds].sort();
          if (
            currentItems.some((item) => item.decision === 'pending') ||
            currentRevoked.length !== checkedRevoked.length ||
            currentRevoked.some((userId, index) => userId !== checkedRevoked[index])
          ) {
            throw new HTTPException(409, { message: 'Review decisions changed. Reload it before completing.' });
          }

          const neutralizedUserIds: string[] = [];
          let removedUserIds: string[] = [];

          // Apply revocations - remove users from the scope
          if (revokedUserIds.length > 0) {
            const removed = scopeContext.scope === 'partner'
              ? await tx
                .delete(partnerUsers)
                .where(
                  and(
                    eq(partnerUsers.partnerId, scopeContext.partnerId),
                    inArray(partnerUsers.userId, revokedUserIds)
                  )
                )
                .returning({ userId: partnerUsers.userId })
              : await tx
                .delete(organizationUsers)
                .where(
                  and(
                    eq(organizationUsers.orgId, scopeContext.orgId),
                    inArray(organizationUsers.userId, revokedUserIds)
                  )
                )
                .returning({ userId: organizationUsers.userId });

            // Only users whose membership was actually removed here are
            // revoked. A reviewed user who already left this tenant has
            // nothing to revoke, and their sessions are not this tenant's to
            // end.
            removedUserIds = [...new Set(removed.map((row) => row.userId))].sort();

            // Each revocation below ends every session of the account, so the
            // caller needs authority over all of the user's memberships. Gate
            // every removed user before any of them is touched (sorted, so
            // concurrent completions lock `users` rows in one order); one
            // refusal rolls the whole completion back.
            for (const userId of removedUserIds) {
              await assertNoMembershipOutsideScope(tx, userId, scopeContext);
            }

            for (const userId of removedUserIds) {
              // D3/D5 (RMM-QA-166): epochs {auth, mfa} → families → neutralize.
              // A user whose LAST membership anywhere was just revoked is an
              // orphan and is neutralized exactly as DELETE /users/:id does —
              // disabled, no password, every factor incl. passkeys stripped.
              // The orphan check is valid cross-tenant because this transaction
              // is system-scoped; a user with a remaining membership elsewhere
              // is untouched.
              await advanceUserEpochs(tx, userId, { auth: true, mfa: true });
              await revokeAllRefreshFamilies(tx, userId, 'membership-removed');
              await cancelPendingEmailChange(tx, userId);
              const { neutralized } = await neutralizeUserIfOrphaned(tx, userId);
              if (neutralized) neutralizedUserIds.push(userId);
            }
          }

          // Mark review as completed
          const [updatedReview] = await tx
            .update(accessReviews)
            .set({
              status: 'completed',
              completedAt: new Date(),
              updatedAt: new Date()
            })
            .where(eq(accessReviews.id, reviewId))
            .returning({
              id: accessReviews.id,
              status: accessReviews.status,
              completedAt: accessReviews.completedAt
            });

          if (!updatedReview) {
            throw new HTTPException(500, { message: 'Failed to complete review' });
          }

          return {
            review: updatedReview,
            revokedCount: revokedItems.length,
            removedUserIds,
            neutralizedUserIds
          };
        })
      )
    );
    let result: Awaited<ReturnType<typeof applyCompletion>>;
    try {
      result = await applyCompletion();
    } catch (err) {
      if (err instanceof MembershipOutsideScopeError) {
        return c.json({ error: `Cannot complete review: ${err.message}` }, 403);
      }
      throw err;
    }

    // Hot-path cleanup after the durable commit above: Redis token cutoff,
    // permission-cache clear, and per-user OAuth-artifact revocation. Never
    // throws — a failure leaves the tenant-link deleted (and the epoch bump
    // + family revoke already committed) but the existing JWT would be
    // honoured until natural expiry; logged, not surfaced, so the review
    // still completes successfully.
    await Promise.all(result.removedUserIds.map((userId) => runPostCommitCleanup(userId)));
    await Promise.all(result.removedUserIds.map((userId) => sweepPendingFactorArtifacts(userId)));

    writeRouteAudit(c, {
      orgId: scopeContext.scope === 'organization' ? scopeContext.orgId : null,
      action: 'access_review.complete',
      resourceType: 'access_review',
      resourceId: result.review.id,
      details: { revokedCount: result.revokedCount, revokedUserIds: uniqueRevokedUserIds, removedUserIds: result.removedUserIds, neutralizedUserIds: result.neutralizedUserIds }
    });

    return c.json({
      id: result.review.id,
      status: result.review.status,
      completedAt: result.review.completedAt,
      revokedCount: result.revokedCount
    });
  }
);
