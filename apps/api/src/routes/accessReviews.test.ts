import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { accessReviewRoutes } from './accessReviews';

vi.mock('../services/permissions', () => ({
  clearPermissionCache: vi.fn(),
  PERMISSIONS: {
    USERS_READ: { resource: 'users', action: 'read' },
    USERS_WRITE: { resource: 'users', action: 'write' }
  }
}));

vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(() => Promise.resolve([]))
        }))
      }))
    })),
    insert: vi.fn(() => ({
      values: vi.fn(() => ({
        returning: vi.fn(() => Promise.resolve([]))
      }))
    })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => ({
          returning: vi.fn(() => Promise.resolve([]))
        }))
      }))
    })),
    delete: vi.fn(() => ({
      where: vi.fn(() => Promise.resolve())
    })),
    transaction: vi.fn()
  },
  runOutsideDbContext: vi.fn((fn: () => any) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => any) => fn()),
  getCurrentDbAccessContext: vi.fn(() => ({ scope: 'system', orgId: null, accessibleOrgIds: null }))
}));

vi.mock('../db/schema', () => ({
  accessReviews: {},
  accessReviewItems: {},
  users: {},
  userPasskeys: {
    id: { __column: 'user_passkeys.id' },
    userId: { __column: 'user_passkeys.user_id' },
    credentialId: { __column: 'user_passkeys.credential_id' },
    name: { __column: 'user_passkeys.name' },
    disabledAt: { __column: 'user_passkeys.disabled_at' },
  },
  roles: {},
  rolePermissions: {},
  permissions: {},
  partnerUsers: {},
  organizationUsers: {},
  organizations: {}
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      scope: 'partner',
      partnerId: 'partner-123',
      partnerOrgAccess: 'all',
      orgId: null,
      user: { id: 'user-123', email: 'test@example.com' }
    });
    return next();
  }),
  requirePermission: vi.fn(() => (c: any, next: any) => next()),
  requireMfa: vi.fn(() => (c: any, next: any) => next())
}));

// Kept mocked (unreferenced by assertions below) purely so the real
// authLifecycle module — loaded via importOriginal just below — doesn't pull
// in a live Redis/DB-backed implementation at import time.
vi.mock('../services/tokenRevocation', () => ({
  revokeAllUserTokens: vi.fn().mockResolvedValue(undefined)
}));

// Same reason as tokenRevocation above: unreferenced by any assertion, mocked
// only to cut the static import cluster the real module drags in
// (remoteSessionTeardown -> routes/agentWs -> jobs/discoveryWorker ->
// services/networkBaseline, which reads `discoveredAssetTypeEnum` off the
// mocked `../db/schema` at module scope). Reached from this route file since
// it now imports userNeutralization -> mfaFactorReset -> mfaAssurance.
vi.mock('../services/remoteSessionTeardown', () => ({
  terminateUserRemoteSessions: vi.fn().mockResolvedValue(0),
  TEARDOWN_FAILED: -1,
}));

// Task 9: advanceUserEpochs/revokeAllRefreshFamilies stay REAL (they run
// against the mocked `tx` below); runPostCommitCleanup is mocked so tests
// control the post-commit outcome per user without exercising the real
// Redis/permission-cache/OAuth side effects it wraps.
vi.mock('../services/authLifecycle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/authLifecycle')>();
  return {
    ...actual,
    runPostCommitCleanup: vi.fn().mockResolvedValue({
      redisOk: true,
      permissionCacheOk: true,
      oauthOk: true,
      oauthResult: { grantsRevoked: 0, refreshTokensRevoked: 0, jtisRevoked: 0 },
    })
  };
});

vi.mock('../services/email', () => ({ getEmailService: vi.fn() }));

const { writeRouteAuditMock } = vi.hoisted(() => ({ writeRouteAuditMock: vi.fn() }));
vi.mock('../services/auditEvents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/auditEvents')>()),
  writeRouteAudit: writeRouteAuditMock,
}));

// Same pattern as routes/users.test.ts: the rank/scope check itself is
// covered by roleAssignment.test.ts. Here it's mocked so each route test can
// control allow/deny without re-deriving the full permission-ceiling walk.
const { assertCanManageTargetMock } = vi.hoisted(() => ({
  assertCanManageTargetMock: vi.fn().mockResolvedValue(null),
}));
vi.mock('../services/roleAssignment', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/roleAssignment')>();
  return { ...actual, assertCanManageTarget: assertCanManageTargetMock };
});

// Account-wide authority gate (covered in membershipOutsideScope.test.ts and
// the multi-membership integration suite). Passes by default.
const { assertNoMembershipOutsideScopeMock } = vi.hoisted(() => ({
  assertNoMembershipOutsideScopeMock: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../services/membershipOutsideScope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/membershipOutsideScope')>();
  return { ...actual, assertNoMembershipOutsideScope: assertNoMembershipOutsideScopeMock };
});

// The per-role permission list resolves through roleInheritance (own + inherited
// grants, #11702); the resolver itself is covered in roleInheritance.test.ts.
const { getRolesPermissionGrantsMock } = vi.hoisted(() => ({ getRolesPermissionGrantsMock: vi.fn() }));
vi.mock('../services/roleInheritance', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/roleInheritance')>()),
  getRolesPermissionGrants: getRolesPermissionGrantsMock,
}));

const { canSelfDecideMock } = vi.hoisted(() => ({ canSelfDecideMock: vi.fn() }));
vi.mock('../services/accessReviewSelfDecision', () => ({
  canSelfDecideAccessReviewItem: canSelfDecideMock,
}));

import { MembershipOutsideScopeError } from '../services/membershipOutsideScope';
import { db } from '../db';
import { users, userPasskeys, accessReviews, accessReviewItems } from '../db/schema';
import { authMiddleware } from '../middleware/auth';
import { runPostCommitCleanup } from '../services/authLifecycle';
import { getEmailService } from '../services/email';

describe('access review routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        scope: 'partner',
        partnerId: 'partner-123',
        partnerOrgAccess: 'all',
        orgId: null,
        user: { id: 'user-123', email: 'test@example.com' }
      });
      return next();
    });
    getRolesPermissionGrantsMock.mockImplementation(
      async (ids: string[]) => new Map(ids.map((id) => [id, []])),
    );
    app = new Hono();
    app.route('/access-reviews', accessReviewRoutes);
  });

  it.each(['selected', 'none'] as const)(
    'rejects partner orgAccess=%s before partner-global review work',
    async (partnerOrgAccess) => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          scope: 'partner',
          partnerId: 'partner-123',
          partnerOrgAccess,
          orgId: null,
          accessibleOrgIds: [],
          user: { id: 'user-123', email: 'test@example.com' },
        });
        return next();
      });

      const res = await app.request('/access-reviews');

      expect(res.status).toBe(403);
      expect(db.select).not.toHaveBeenCalled();
      expect(db.transaction).not.toHaveBeenCalled();
    },
  );

  describe('GET /access-reviews', () => {
    it('should list access reviews for scope', async () => {
      const now = new Date();
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          leftJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockResolvedValue([
                {
                  id: 'review-1',
                  name: 'Quarterly Review',
                  description: null,
                  status: 'pending',
                  reviewerId: 'user-1',
                  reviewerName: 'Reviewer',
                  dueDate: null,
                  createdAt: now,
                  completedAt: null
                }
              ])
            })
          })
        })
      } as any);

      const res = await app.request('/access-reviews', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].name).toBe('Quarterly Review');
    });

    it('should reject missing partner/org context', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          scope: 'system',
          partnerId: null,
          orgId: null,
          user: { id: 'user-123', email: 'test@example.com' }
        });
        return next();
      });

      const res = await app.request('/access-reviews', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(403);
    });
  });

  describe('POST /access-reviews', () => {
    it('should create a review and items', async () => {
      const txInsert = vi
        .fn()
        .mockReturnValueOnce({
          values: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([
              { id: 'review-1', name: 'Access Review', status: 'pending' }
            ])
          })
        })
        .mockReturnValueOnce({
          values: vi.fn().mockResolvedValue(undefined)
        });
      const txSelect = vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([
            { userId: 'user-1', roleId: 'role-1' },
            { userId: 'user-2', roleId: 'role-2' }
          ])
        })
      });
      vi.mocked(db.transaction).mockImplementation(async (fn) => {
        return fn({ insert: txInsert, select: txSelect } as any);
      });

      const res = await app.request('/access-reviews', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Access Review',
          description: 'Quarterly audit'
        })
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.itemCount).toBe(2);
      expect(body.status).toBe('pending');
    });
  });

  describe('GET /access-reviews/:id', () => {
    it('should return a review with items', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([
                {
                  id: 'review-1',
                  name: 'Access Review',
                  description: null,
                  status: 'pending',
                  reviewerId: 'user-1',
                  dueDate: null,
                  createdAt: new Date(),
                  completedAt: null
                }
              ])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              innerJoin: vi.fn().mockReturnValue({
                where: vi.fn().mockResolvedValue([
                  {
                    id: 'item-1',
                    userId: 'user-1',
                    userName: 'User One',
                    userEmail: 'user1@example.com',
                    roleId: 'role-1',
                    roleName: 'Admin',
                    decision: 'pending',
                    notes: null,
                    reviewedAt: null
                  }
                ])
              })
            })
          })
        } as any);

      const res = await app.request('/access-reviews/review-1', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.id).toBe('review-1');
      expect(body.items).toHaveLength(1);
      // The caller (user-123) has no item here, so there is nothing to gate.
      expect(body.viewer).toEqual({ userId: 'user-123', selfDecision: null });
      expect(canSelfDecideMock).not.toHaveBeenCalled();
    });

    it('lists a role\'s inherited permissions, not just its own rows (#11702)', async () => {
      getRolesPermissionGrantsMock.mockResolvedValueOnce(new Map([
        ['role-child', [{ resource: 'devices', action: 'read' }, { resource: 'tickets', action: 'write' }]],
        ['role-bare', []],
      ]));
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: 'review-1', name: 'Access Review', description: null, status: 'pending',
                reviewerId: 'user-1', dueDate: null, createdAt: new Date(), completedAt: null
              }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              innerJoin: vi.fn().mockReturnValue({
                where: vi.fn().mockResolvedValue([
                  { id: 'i1', userId: 'u1', userName: 'A', userEmail: 'a@x', roleId: 'role-child', roleName: 'Child',
                    decision: 'pending', notes: null, reviewedAt: null },
                  { id: 'i2', userId: 'u2', userName: 'B', userEmail: 'b@x', roleId: 'role-bare', roleName: 'Bare',
                    decision: 'pending', notes: null, reviewedAt: null },
                  { id: 'i3', userId: 'u3', userName: 'C', userEmail: 'c@x', roleId: 'role-child', roleName: 'Child',
                    decision: 'pending', notes: null, reviewedAt: null },
                ])
              })
            })
          })
        } as any);

      const res = await app.request('/access-reviews/review-1', { method: 'GET', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(getRolesPermissionGrantsMock).toHaveBeenCalledTimes(1);
      expect(getRolesPermissionGrantsMock.mock.calls[0]![0]).toEqual(['role-child', 'role-bare']);
      const byId = Object.fromEntries(body.items.map((i: any) => [i.id, i.permissions]));
      expect(byId.i1).toEqual(['devices:read', 'tickets:write']);
      expect(byId.i3).toEqual(['devices:read', 'tickets:write']);
      expect(byId.i2).toEqual([]);
    });

    it('does not gate (or evaluate) your own item once the review is completed', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([
                { id: 'review-1', name: 'R', description: null, status: 'completed', reviewerId: 'user-123', dueDate: null, createdAt: new Date(), completedAt: new Date() }
              ])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              innerJoin: vi.fn().mockReturnValue({
                where: vi.fn().mockResolvedValue([
                  { id: 'item-own', userId: 'user-123', userName: 'Me', userEmail: 'me@example.com', roleId: 'role-1', roleName: 'Admin', decision: 'approved', notes: null, reviewedAt: new Date(), selfDecided: true }
                ])
              })
            })
          })
        } as any);

      const res = await app.request('/access-reviews/review-1');

      expect(res.status).toBe(200);
      expect((await res.json()).viewer).toEqual({ userId: 'user-123', selfDecision: null });
      expect(canSelfDecideMock).not.toHaveBeenCalled();
    });

    it.each([
      [false, 'blocked'],
      [true, 'single_admin_exception'],
    ] as const)(
      'tells the UI how the caller\'s own item is gated (canSelfDecide=%s → %s)',
      async (allowed, expected) => {
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([
                  { id: 'review-1', name: 'R', description: null, status: 'in_progress', reviewerId: 'user-123', dueDate: null, createdAt: new Date(), completedAt: null }
                ])
              })
            })
          } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              innerJoin: vi.fn().mockReturnValue({
                innerJoin: vi.fn().mockReturnValue({
                  where: vi.fn().mockResolvedValue([
                    { id: 'item-own', userId: 'user-123', userName: 'Me', userEmail: 'me@example.com', roleId: 'role-1', roleName: 'Admin', decision: 'approved', notes: null, reviewedAt: new Date(), selfDecided: true }
                  ])
                })
              })
            })
          } as any);
        canSelfDecideMock.mockResolvedValueOnce(allowed);

        const res = await app.request('/access-reviews/review-1');

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.viewer).toEqual({ userId: 'user-123', selfDecision: expected });
        expect(body.items[0].selfDecided).toBe(true);
        expect(canSelfDecideMock).toHaveBeenCalledWith({ scope: 'partner', partnerId: 'partner-123' }, 'user-123');
      }
    );

    it('should return 404 when review is missing', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request('/access-reviews/missing', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(404);
    });
  });

  describe('POST /access-reviews/:id/notify', () => {
    const selectOnce = (rows: any[]) =>
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) })
        })
      } as any);
    const review = {
      id: 'review-1', name: 'Q4 Review', status: 'pending',
      dueDate: new Date('2026-10-16T00:00:00.000Z'), reviewerId: 'rev-1'
    };
    const notify = () => app.request('/access-reviews/review-1/notify', { method: 'POST' });

    it('emails the reviewer through the server email service', async () => {
      const sendEmail = vi.fn().mockResolvedValue(undefined);
      vi.mocked(getEmailService).mockReturnValue({ sendEmail } as any);
      selectOnce([review]);
      selectOnce([{ email: 'rev@example.com' }]);

      const res = await notify();

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ emailed: true, recipients: 1 });
      expect(sendEmail).toHaveBeenCalledWith(
        expect.objectContaining({ to: 'rev@example.com', purpose: 'staff.access_review_notice' })
      );
    });

    it('reports email_not_configured instead of failing when no email service exists', async () => {
      vi.mocked(getEmailService).mockReturnValue(null);
      selectOnce([review]);
      selectOnce([{ email: 'rev@example.com' }]);

      const res = await notify();

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ emailed: false, reason: 'email_not_configured' });
    });

    it('reports send_failed when the transport throws', async () => {
      vi.mocked(getEmailService).mockReturnValue({ sendEmail: vi.fn().mockRejectedValue(new Error('smtp down')) } as any);
      selectOnce([review]);
      selectOnce([{ email: 'rev@example.com' }]);

      const res = await notify();

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ emailed: false, reason: 'send_failed' });
    });

    it('reports no_reviewer_email when the reviewer has no address (and never sends)', async () => {
      const sendEmail = vi.fn();
      vi.mocked(getEmailService).mockReturnValue({ sendEmail } as any);
      selectOnce([review]);
      selectOnce([]);

      const res = await notify();

      expect(await res.json()).toEqual({ emailed: false, reason: 'no_reviewer_email' });
      expect(sendEmail).not.toHaveBeenCalled();
    });

    it('returns 404 for a review outside the caller scope', async () => {
      selectOnce([]);
      const res = await notify();
      expect(res.status).toBe(404);
    });

    it('rejects notifying a completed review', async () => {
      selectOnce([{ ...review, status: 'completed' }]);
      const res = await notify();
      expect(res.status).toBe(400);
    });
  });

  describe('PATCH /access-reviews/:id/items/:itemId', () => {
    function selectOnce(rows: unknown[]) {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            for: vi.fn().mockReturnThis(),
            limit: vi.fn().mockResolvedValue(rows)
          })
        })
      } as any);
    }

    /**
     * Mocks the item UPDATE (capturing its SET) and, for a review still
     * 'pending', the follow-up status bump to 'in_progress'.
     */
    function mockItemUpdate(returned: Record<string, unknown> | null, reviewWasPending: boolean) {
      const set = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue(returned ? [returned] : [])
        })
      });
      vi.mocked(db.update).mockReturnValueOnce({ set } as any);
      if (reviewWasPending) {
        vi.mocked(db.update).mockReturnValueOnce({
          set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) })
        } as any);
      }
      return set;
    }

    function patch(body: Record<string, unknown>) {
      return app.request('/access-reviews/review-1/items/item-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
    }

    it('holds the review row lock while recording a decision, so completion sees it', async () => {
      const lockModes: string[] = [];
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            for: vi.fn(function (this: unknown, mode: string) { lockModes.push(mode); return this; }),
            limit: vi.fn().mockResolvedValue([{ id: 'review-1', status: 'in_progress' }])
          })
        })
      } as any);
      selectOnce([{ id: 'item-1', userId: 'other-user' }]);
      mockItemUpdate({ id: 'item-1', decision: 'revoked', notes: null, reviewedAt: new Date(), selfDecided: false }, false);

      const res = await patch({ decision: 'revoked' });

      expect(res.status).toBe(200);
      expect(lockModes).toEqual(['update']);
    });

    describe('separation of duties (own item)', () => {
      it('refuses a decision on your own item when another eligible decider exists (403, nothing written)', async () => {
        selectOnce([{ id: 'review-1', status: 'pending' }]);
        selectOnce([{ id: 'item-1', userId: 'user-123' }]);
        canSelfDecideMock.mockResolvedValueOnce(false);

        const res = await patch({ decision: 'approved' });

        expect(res.status).toBe(403);
        const body = await res.json();
        expect(body.code).toBe('ACCESS_REVIEW_SELF_DECISION');
        expect(canSelfDecideMock).toHaveBeenCalledWith({ scope: 'partner', partnerId: 'partner-123' }, 'user-123');
        expect(db.update).not.toHaveBeenCalled();
        expect(writeRouteAuditMock).not.toHaveBeenCalled();
      });

      it('also refuses resetting your own item to pending when another decider exists', async () => {
        selectOnce([{ id: 'review-1', status: 'in_progress' }]);
        selectOnce([{ id: 'item-1', userId: 'user-123' }]);
        canSelfDecideMock.mockResolvedValueOnce(false);

        const res = await patch({ decision: 'pending' });

        expect(res.status).toBe(403);
        expect(db.update).not.toHaveBeenCalled();
      });

      it('allows the self-decision under the single-admin exception and flags it on the item + audit', async () => {
        selectOnce([{ id: 'review-1', status: 'pending' }]);
        selectOnce([{ id: 'item-1', userId: 'user-123' }]);
        canSelfDecideMock.mockResolvedValueOnce(true);
        const set = mockItemUpdate({
          id: 'item-1', decision: 'approved', notes: null, reviewedAt: new Date(), selfDecided: true
        }, true);

        const res = await patch({ decision: 'approved' });

        expect(res.status).toBe(200);
        expect(set).toHaveBeenCalledWith(expect.objectContaining({
          decision: 'approved', reviewedBy: 'user-123', selfDecided: true
        }));
        const body = await res.json();
        expect(body.selfDecided).toBe(true);
        expect(writeRouteAuditMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
          action: 'access_review.item.update',
          details: expect.objectContaining({ selfDecided: true })
        }));
      });

      it('a single admin resetting their own item to pending clears the flag (no decision stands)', async () => {
        selectOnce([{ id: 'review-1', status: 'in_progress' }]);
        selectOnce([{ id: 'item-1', userId: 'user-123' }]);
        canSelfDecideMock.mockResolvedValueOnce(true);
        const set = mockItemUpdate({ id: 'item-1', decision: 'pending', notes: null, reviewedAt: new Date(), selfDecided: false }, false);

        const res = await patch({ decision: 'pending' });

        expect(res.status).toBe(200);
        expect(set).toHaveBeenCalledWith(expect.objectContaining({ decision: 'pending', selfDecided: false }));
      });

      it('deciding another user\'s item never consults the exception and clears any earlier self-decision flag', async () => {
        selectOnce([{ id: 'review-1', status: 'in_progress' }]);
        selectOnce([{ id: 'item-1', userId: 'someone-else' }]);
        const set = mockItemUpdate({ id: 'item-1', decision: 'revoked', notes: null, reviewedAt: new Date(), selfDecided: false }, false);

        const res = await patch({ decision: 'revoked' });

        expect(res.status).toBe(200);
        expect(canSelfDecideMock).not.toHaveBeenCalled();
        expect(set).toHaveBeenCalledWith(expect.objectContaining({
          decision: 'revoked', reviewedBy: 'user-123', selfDecided: false
        }));
      });
    });

    it('should update a review item and mark review in progress', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            for: vi.fn().mockReturnThis(),
            limit: vi.fn().mockResolvedValue([{ id: 'review-1', status: 'pending' }])
          })
        })
      } as any);
      selectOnce([{ id: 'item-1', userId: 'user-1' }]);
      vi.mocked(db.update)
        .mockReturnValueOnce({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([
                { id: 'item-1', decision: 'approved', notes: 'ok', reviewedAt: new Date() }
              ])
            })
          })
        } as any)
        .mockReturnValueOnce({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue(undefined)
          })
        } as any);

      const res = await app.request('/access-reviews/review-1/items/item-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved', notes: 'ok' })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.decision).toBe('approved');
    });

    it('should return 404 when review is missing', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            for: vi.fn().mockReturnThis(),
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request('/access-reviews/review-1/items/item-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' })
      });

      expect(res.status).toBe(404);
    });

    it('should reject updates for completed reviews', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            for: vi.fn().mockReturnThis(),
            limit: vi.fn().mockResolvedValue([{ id: 'review-1', status: 'completed' }])
          })
        })
      } as any);

      const res = await app.request('/access-reviews/review-1/items/item-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'revoked' })
      });

      expect(res.status).toBe(400);
    });

    it('should return 404 when item is missing', async () => {
      selectOnce([{ id: 'review-1', status: 'pending' }]);
      selectOnce([]);

      const res = await app.request('/access-reviews/review-1/items/item-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' })
      });

      expect(res.status).toBe(404);
      expect(db.update).not.toHaveBeenCalled();
    });
  });

  describe('POST /access-reviews/:id/complete', () => {
    let currentReviewItems: Array<{ userId: string; decision: string }> = [];
    const updatedReview = {
      id: 'review-1',
      status: 'completed',
      completedAt: new Date()
    };

    // Task 9: the membership delete, the epoch advance + refresh-family
    // revoke for each revoked user, and the review-completion update all run
    // in ONE db.transaction (now under a system context — see the
    // runOutsideDbContext/withSystemDbAccessContext mock at the top of this
    // file). Route .returning() generically: advanceUserEpochs and the final
    // accessReviews update both just need a truthy row back;
    // revokeAllRefreshFamilies never calls .returning() at all.
    function mockCompleteTx(opts: {
      currentItems?: Array<{ userId: string; decision: string }>;
      lockedStatus?: string;
      hasOtherMembership?: boolean;
      passkeyRows?: Array<{ id: string; credentialId: string; name: string | null }>;
      // User ids whose membership the delete actually removes. Defaults to
      // every user the review currently marks revoked.
      removedUserIds?: string[];
    } = {}) {
      const { hasOtherMembership = true, passkeyRows = [] } = opts;
      const removedRows = () =>
        (opts.removedUserIds ??
          (opts.currentItems ?? currentReviewItems).filter((item) => item.decision === 'revoked').map((item) => item.userId)
        ).map((userId) => ({ userId }));
      const capturedUpdates: Array<Record<string, unknown>> = [];
      const capturedDeletes: unknown[] = [];
      const reviewLockModes: string[] = [];
      const txDelete = vi.fn((table: unknown) => {
        capturedDeletes.push(table);
        return {
          where: vi.fn(() => {
            const ret: any = Promise.resolve(undefined);
            ret.returning = () => Promise.resolve(table === userPasskeys ? passkeyRows : removedRows());
            return ret;
          })
        };
      });
      // Orphan checks read partnerUsers/organizationUsers; the factor-reset
      // inventory snapshot reads `users` — route by table identity.
      const txSelect = vi.fn(() => ({
        from: vi.fn((table: unknown) => {
          if (table === accessReviews) {
            return {
              where: () => {
                const chain: any = {
                  for: (mode: string) => { reviewLockModes.push(mode); return chain; },
                  limit: async () => [{ id: 'review-1', status: opts.lockedStatus ?? 'in_progress' }],
                };
                return chain;
              },
            };
          }
          if (table === accessReviewItems) return { where: async () => opts.currentItems ?? currentReviewItems };
          return { where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(
            table === users
              ? [{ mfaEnabled: true, mfaMethod: 'totp', mfaSecret: 'enc', mfaRecoveryCodes: ['h1'], phoneNumber: null, phoneVerified: false }]
              : hasOtherMembership ? [{ id: 'other-link' }] : [],
          ) }) };
        }),
      }));
      const txUpdate = vi.fn((_table: any) => ({
        set: (values: Record<string, unknown>) => {
          capturedUpdates.push(values);
          return {
            where: () => {
              const ret: any = Promise.resolve(undefined);
              ret.returning = () => Promise.resolve('mfaSecret' in values ? [{ id: 'cleared' }] : [updatedReview]);
              return ret;
            }
          };
        }
      }));
      vi.mocked(db.transaction).mockImplementation(async (fn) => {
        return fn({ delete: txDelete, update: txUpdate, select: txSelect } as any);
      });
      return { txDelete, txUpdate, txSelect, capturedUpdates, capturedDeletes, reviewLockModes };
    }

    function seedReviewSelects(
      revokedItems: Array<{ userId: string }>,
      targetRows?: Array<{ userId: string; roleId: string; roleIsSystem: boolean }>
    ) {
      currentReviewItems = revokedItems.map((item) => ({ ...item, decision: 'revoked' }));
      const chain = vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: 'review-1', status: 'in_progress' }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue(revokedItems)
          })
        } as any);

      const uniqueUserIds = [...new Set(revokedItems.map((item) => item.userId))];
      if (uniqueUserIds.length > 0) {
        const rows =
          targetRows ??
          uniqueUserIds.map((userId) => ({ userId, roleId: `role-for-${userId}`, roleIsSystem: false }));
        chain.mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue(rows)
            })
          })
        } as any);
      }
    }

    it.each(['revoked', 'pending'])('refuses a changed decision set before applying completion (%s)', async (decision) => {
      seedReviewSelects([]);
      const { txDelete, txUpdate } = mockCompleteTx({ currentItems: [{ userId: 'late-user', decision }] });
      const res = await app.request('/access-reviews/review-1/complete', { method: 'POST' });
      expect(res.status).toBe(409);
      expect(txDelete).not.toHaveBeenCalled();
      expect(txUpdate).not.toHaveBeenCalled();
      expect(writeRouteAuditMock).not.toHaveBeenCalled();
    });

    it('refuses completion when another completion acquired the review first', async () => {
      seedReviewSelects([]);
      const { txDelete, txUpdate } = mockCompleteTx({ lockedStatus: 'completed' });
      const res = await app.request('/access-reviews/review-1/complete', { method: 'POST' });
      expect(res.status).toBe(409);
      expect(txDelete).not.toHaveBeenCalled();
      expect(txUpdate).not.toHaveBeenCalled();
    });

    it('should complete a review, advance each revoked user\'s epoch + revoke their refresh families in-tx, and run post-commit cleanup', async () => {
      seedReviewSelects([{ userId: 'user-1' }, { userId: 'user-2' }]);
      const { capturedUpdates, reviewLockModes } = mockCompleteTx();

      const res = await app.request('/access-reviews/review-1/complete', {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      // The review row is locked inside the apply transaction before its
      // decisions are re-read, so a decision recorded meanwhile is serialized.
      expect(reviewLockModes).toEqual(['update']);
      const body = await res.json();
      expect(body.status).toBe('completed');
      expect(body.revokedCount).toBe(2);
      // advanceUserEpochs-shaped updates (auth_epoch increment) — one per
      // revoked user.
      expect(capturedUpdates.filter((v) => 'authEpoch' in v)).toHaveLength(2);
      // revokeAllRefreshFamilies-shaped updates (revoked_at/revoked_reason).
      expect(capturedUpdates.filter((v) => 'revokedReason' in v)).toHaveLength(2);
      // Each revoked user's pending email-address change is cancelled too.
      expect(capturedUpdates.filter((v) => v.pendingEmail === null && v.pendingEmailRequestedAt === null)).toHaveLength(2);
      // Post-commit cleanup (Redis token cutoff, permission-cache clear,
      // OAuth-artifact revocation) runs once per unique revoked user.
      expect(runPostCommitCleanup).toHaveBeenCalledWith('user-1');
      expect(runPostCommitCleanup).toHaveBeenCalledWith('user-2');
      expect(runPostCommitCleanup).toHaveBeenCalledTimes(2);
    });

    it('still completes the review (200) even when post-commit cleanup reports a partial failure for one user (best-effort, never throws)', async () => {
      seedReviewSelects([{ userId: 'user-1' }, { userId: 'user-2' }]);
      mockCompleteTx();
      vi.mocked(runPostCommitCleanup).mockResolvedValueOnce({
        redisOk: false,
        permissionCacheOk: true,
        oauthOk: true
      });

      const res = await app.request('/access-reviews/review-1/complete', {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      // Both users' cleanup was still attempted despite user-1's partial
      // failure — Promise.all never short-circuits since cleanup never
      // rejects.
      expect(runPostCommitCleanup).toHaveBeenCalledWith('user-1');
      expect(runPostCommitCleanup).toHaveBeenCalledWith('user-2');
      expect(runPostCommitCleanup).toHaveBeenCalledTimes(2);
    });

    it('should reject completion with pending items', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: 'review-1', status: 'in_progress' }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: 'item-1' }])
            })
          })
        } as any);

      const res = await app.request('/access-reviews/review-1/complete', {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(400);
    });

    it('should return 404 when review is missing', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request('/access-reviews/review-1/complete', {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(404);
    });

    it('should reject already completed review', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: 'review-1', status: 'completed' }])
          })
        })
      } as any);

      const res = await app.request('/access-reviews/review-1/complete', {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(400);
    });

    it('U-9: a revoked user with no remaining membership is neutralized (disabled, no password, passkeys deleted) AFTER {auth,mfa} epochs + families, and is named in the audit', async () => {
      seedReviewSelects([{ userId: 'user-1' }]);
      const { capturedUpdates, capturedDeletes } = mockCompleteTx({ hasOtherMembership: false, passkeyRows: [{ id: 'pk-1', credentialId: 'cred-1', name: null }] });

      const res = await app.request('/access-reviews/review-1/complete', { method: 'POST', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      const epochIdx = capturedUpdates.findIndex((v) => 'authEpoch' in v);
      const familyIdx = capturedUpdates.findIndex((v) => 'revokedReason' in v);
      const neutralizeIdx = capturedUpdates.findIndex((v) => v.status === 'disabled' && v.passwordHash === null);
      const clearIdx = capturedUpdates.findIndex((v) => v.mfaEnabled === false && v.mfaSecret === null);
      expect(epochIdx).toBeGreaterThanOrEqual(0);
      expect(capturedUpdates[epochIdx]).toHaveProperty('mfaEpoch'); // D3: both epochs
      expect(familyIdx).toBeGreaterThan(epochIdx);
      expect(neutralizeIdx).toBeGreaterThan(familyIdx);
      expect(clearIdx).toBeGreaterThan(neutralizeIdx);
      expect(capturedDeletes).toContain(userPasskeys);
      expect(writeRouteAuditMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'access_review.complete',
        details: expect.objectContaining({ revokedUserIds: ['user-1'], neutralizedUserIds: ['user-1'] }),
      }));
    });

    it('U-10: a revoked user who still holds another membership is NOT neutralized and keeps passkeys', async () => {
      seedReviewSelects([{ userId: 'user-1' }]);
      const { capturedUpdates, capturedDeletes } = mockCompleteTx({ hasOtherMembership: true });

      const res = await app.request('/access-reviews/review-1/complete', { method: 'POST', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      expect(capturedUpdates.some((v) => v.status === 'disabled')).toBe(false);
      expect(capturedDeletes).not.toContain(userPasskeys);
      expect(writeRouteAuditMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        details: expect.objectContaining({ neutralizedUserIds: [] }),
      }));
    });

    it('revokes only users whose membership the completion removed; a reviewed user already gone is not gated or signed out', async () => {
      seedReviewSelects([{ userId: 'user-1' }, { userId: 'user-2' }]);
      const { capturedUpdates } = mockCompleteTx({ removedUserIds: ['user-1'] });

      const res = await app.request('/access-reviews/review-1/complete', {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      expect(assertNoMembershipOutsideScopeMock.mock.calls.map((call) => call[1])).toEqual(['user-1']);
      expect(capturedUpdates.filter((v) => 'authEpoch' in v)).toHaveLength(1);
      expect(capturedUpdates.filter((v) => 'revokedReason' in v)).toHaveLength(1);
      expect(runPostCommitCleanup).toHaveBeenCalledTimes(1);
      expect(runPostCommitCleanup).toHaveBeenCalledWith('user-1');
      expect(writeRouteAuditMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        details: expect.objectContaining({ revokedUserIds: ['user-1', 'user-2'], removedUserIds: ['user-1'] }),
      }));
    });

    it('refuses completion when a revoked user holds a membership outside the caller scope, applying no revocation', async () => {
      seedReviewSelects([{ userId: 'user-2' }, { userId: 'user-1' }]);
      const { capturedUpdates } = mockCompleteTx();
      assertNoMembershipOutsideScopeMock
        .mockResolvedValueOnce(undefined) // user-1 (gated in id order)
        .mockRejectedValueOnce(new MembershipOutsideScopeError('partner')); // user-2

      const res = await app.request('/access-reviews/review-1/complete', {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(/^Cannot complete review: .*outside this partner/);
      // Every revoked user is gated, in a stable order, before any user's
      // epochs or families are touched.
      expect(assertNoMembershipOutsideScopeMock.mock.calls.map((call) => call[1])).toEqual(['user-1', 'user-2']);
      expect(assertNoMembershipOutsideScopeMock).toHaveBeenCalledWith(
        expect.anything(), 'user-1', { scope: 'partner', partnerId: 'partner-123' }
      );
      expect(capturedUpdates.some((v) => 'authEpoch' in v)).toBe(false);
      expect(capturedUpdates.some((v) => 'revokedReason' in v)).toBe(false);
      expect(capturedUpdates.some((v) => v.status === 'completed')).toBe(false);
      expect(runPostCommitCleanup).not.toHaveBeenCalled();
      expect(writeRouteAuditMock).not.toHaveBeenCalled();
    });

    it('rejects completion outright (fails closed, no partial apply) when a revoked item targets a user the caller cannot manage', async () => {
      seedReviewSelects([{ userId: 'user-1' }, { userId: 'user-2' }]);
      const { txDelete, txUpdate } = mockCompleteTx();
      assertCanManageTargetMock
        .mockResolvedValueOnce(null) // user-1: allowed
        .mockResolvedValueOnce('Cannot manage a user outside your site access'); // user-2: denied

      const res = await app.request('/access-reviews/review-1/complete', {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(403);
      // Nothing applied — a single unauthorized target fails the whole
      // completion rather than revoking user-1 and skipping user-2.
      expect(db.transaction).not.toHaveBeenCalled();
      expect(txDelete).not.toHaveBeenCalled();
      expect(txUpdate).not.toHaveBeenCalled();
      expect(runPostCommitCleanup).not.toHaveBeenCalled();
    });
  });
});
