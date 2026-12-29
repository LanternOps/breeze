import { createHash } from 'crypto';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(),
    update: vi.fn(),
  },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../../db/schema', () => ({
  devices: {
    id: 'id',
    orgId: 'orgId',
    hostname: 'hostname',
    agentId: 'agentId',
    agentTokenHash: 'agentTokenHash',
    previousTokenHash: 'previousTokenHash',
    previousTokenExpiresAt: 'previousTokenExpiresAt',
    tokenIssuedAt: 'tokenIssuedAt',
    watchdogTokenHash: 'watchdogTokenHash',
    watchdogTokenIssuedAt: 'watchdogTokenIssuedAt',
    previousWatchdogTokenHash: 'previousWatchdogTokenHash',
    previousWatchdogTokenExpiresAt: 'previousWatchdogTokenExpiresAt',
    helperTokenHash: 'helperTokenHash',
    helperTokenIssuedAt: 'helperTokenIssuedAt',
    previousHelperTokenHash: 'previousHelperTokenHash',
    previousHelperTokenExpiresAt: 'previousHelperTokenExpiresAt',
    pendingTokenHash: 'pendingTokenHash',
    pendingWatchdogTokenHash: 'pendingWatchdogTokenHash',
    pendingHelperTokenHash: 'pendingHelperTokenHash',
    pendingTokenExpiresAt: 'pendingTokenExpiresAt',
    updatedAt: 'updatedAt',
  },
}));

vi.mock('../../services/auditEvents', () => ({
  writeAuditEvent: vi.fn(),
}));

vi.mock('./helpers', () => ({
  generateApiKey: vi.fn(() => 'brz_rotated_token'),
}));

// Capture the drizzle condition builders so we can assert the rotate-token
// UPDATE is compare-and-swapped against the authenticating token hash.
vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ __and: args })),
  or: vi.fn((...args: unknown[]) => ({ __or: args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ __eq: [col, val] })),
  isNull: vi.fn((col: unknown) => ({ __isNull: col })),
  lte: vi.fn((col: unknown, val: unknown) => ({ __lte: [col, val] })),
}));

import { eq, lte } from 'drizzle-orm';
import { db } from '../../db';
import { writeAuditEvent } from '../../services/auditEvents';
import { generateApiKey } from './helpers';
import { tokenRoutes } from './token';

// Default hash the mocked middleware reports as the current-token hash.
const CURRENT_AGENT_TOKEN_HASH = 'current-agent-token-hash';

function buildApp(opts?: {
  rotationRequired?: boolean;
  /** Issue #2621 — caller authenticated with a staged (pending) credential. */
  pendingTokenPresented?: boolean;
  authTokenHash?: string;
  // Force the middleware to set an agent context with NO authTokenHash, so the
  // fail-closed `if (!authTokenHash) return 401` guard becomes reachable. The
  // default `?? CURRENT_AGENT_TOKEN_HASH` fallback would otherwise always
  // supply a truthy hash and mask that branch.
  omitAuthTokenHash?: boolean;
  /** #3997 — the tenant is offboarding (`getAgentTenantState() === 'draining'`). */
  tenantDraining?: boolean;
  /** #3986 — this device is inside its remove-uninstall drain window. */
  deviceUninstallDraining?: boolean;
}): Hono {
  const app = new Hono();
  app.use('/agents/*', async (c, next) => {
    c.set('agent', {
      installIncarnation: 1,
      deviceId: 'device-1',
      orgId: 'org-1',
      partnerId: 'partner-1',
      agentId: 'agent-123',
      siteId: 'site-1',
      role: 'agent',
      authTokenHash: opts?.omitAuthTokenHash
        ? undefined
        : (opts?.authTokenHash ?? CURRENT_AGENT_TOKEN_HASH),
      tenantDraining: opts?.tenantDraining ?? false,
      deviceUninstallDraining: opts?.deviceUninstallDraining ?? false,
    });
    c.set('agentTokenRotationRequired', opts?.rotationRequired ?? false);
    c.set('agentPendingTokenPresented', opts?.pendingTokenPresented ?? false);
    await next();
  });
  app.route('/agents', tokenRoutes);
  return app;
}

describe('agent token rotation route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-31T18:45:00.000Z'));

    vi.mocked(db.select).mockReturnValue({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn().mockResolvedValue([
            {
              id: 'device-1',
              orgId: 'org-1',
              hostname: 'host-1',
              agentTokenHash: 'old-token-hash',
              watchdogTokenHash: 'old-watchdog-token-hash',
              helperTokenHash: 'old-helper-token-hash',
            },
          ]),
        })),
      })),
    } as any);

    vi.mocked(db.update).mockReturnValue({
      set: vi.fn(() => ({
        where: vi.fn(() => ({
          returning: vi.fn().mockResolvedValue([{ id: 'device-1' }]),
        })),
      })),
    } as any);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Issue #2621 — rotation STAGES the new credentials. It must not touch the
  // current agent/watchdog/helper hashes: those stay authoritative until the
  // agent proves it durably persisted the replacements. Committing here is what
  // stranded agents whose config.Save failed.
  it('stages the new credentials without committing them as current', async () => {
    vi.mocked(generateApiKey)
      .mockReturnValueOnce('brz_rotated_agent_token')
      .mockReturnValueOnce('brz_rotated_watchdog_token')
      .mockReturnValueOnce('brz_rotated_helper_token');

    const where = vi.fn(() => ({
      returning: vi.fn().mockResolvedValue([{ id: 'device-1' }]),
    }));
    const set = vi.fn(() => ({ where }));
    vi.mocked(db.update).mockReturnValue({ set } as any);

    const response = await buildApp().request('/agents/agent-123/rotate-token', {
      method: 'POST',
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      authToken: 'brz_rotated_agent_token',
      watchdogAuthToken: 'brz_rotated_watchdog_token',
      helperAuthToken: 'brz_rotated_helper_token',
      rotatedAt: '2026-03-31T18:45:00.000Z',
      confirmationRequired: true,
      pendingExpiresAt: '2026-03-31T19:45:00.000Z',
    });

    // The UPDATE is compare-and-swapped against the hash that authenticated
    // this request — devices.agentTokenHash = <authenticating current hash>.
    expect(eq).toHaveBeenCalledWith('agentTokenHash', CURRENT_AGENT_TOKEN_HASH);
    expect(where).toHaveBeenCalledTimes(1);

    expect(generateApiKey).toHaveBeenCalledTimes(3);
    expect(set).toHaveBeenCalledWith({
      pendingTokenHash: createHash('sha256').update('brz_rotated_agent_token').digest('hex'),
      pendingWatchdogTokenHash: createHash('sha256').update('brz_rotated_watchdog_token').digest('hex'),
      pendingHelperTokenHash: createHash('sha256').update('brz_rotated_helper_token').digest('hex'),
      pendingTokenExpiresAt: new Date('2026-03-31T19:45:00.000Z'),
      updatedAt: new Date('2026-03-31T18:45:00.000Z'),
    });

    // Explicitly assert the fields that MUST NOT move during staging. If any of
    // these ever reappear here, the persist-before-commit ordering is broken and
    // #2621 is back.
    const staged = (set.mock.calls as unknown as Array<[Record<string, unknown>]>)[0]![0];
    for (const forbidden of [
      'agentTokenHash',
      'watchdogTokenHash',
      'helperTokenHash',
      'previousTokenHash',
      'tokenIssuedAt',
    ]) {
      expect(staged).not.toHaveProperty(forbidden);
    }

    expect(writeAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        orgId: 'org-1',
        actorType: 'agent',
        actorId: 'agent-123',
        action: 'agent.token.rotate.staged',
        resourceType: 'device',
        resourceId: 'device-1',
        resourceName: 'host-1',
        details: {
          stagedAt: '2026-03-31T18:45:00.000Z',
          pendingExpiresAt: '2026-03-31T19:45:00.000Z',
        },
      })
    );
  });

  describe('minimum interval between rotations of one device', () => {
    const NOW = new Date('2026-03-31T18:45:00.000Z').getTime();
    const PENDING_TTL_MS = 60 * 60 * 1000;

    function deviceRow(fields: { tokenIssuedAt?: Date | null; pendingTokenExpiresAt?: Date | null }) {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn().mockResolvedValue([
              {
                id: 'device-1',
                orgId: 'org-1',
                hostname: 'host-1',
                agentTokenHash: CURRENT_AGENT_TOKEN_HASH,
                watchdogTokenHash: 'old-watchdog-token-hash',
                helperTokenHash: 'old-helper-token-hash',
                tokenIssuedAt: new Date(NOW - 30 * 24 * 60 * 60 * 1000),
                pendingTokenExpiresAt: null,
                ...fields,
              },
            ]),
          })),
        })),
      } as any);
    }

    async function rotate() {
      return buildApp().request('/agents/agent-123/rotate-token', { method: 'POST' });
    }

    it('refuses to re-stage a set staged a minute ago, before minting, writing or auditing', async () => {
      // A set staged one minute ago expires 59 minutes from now.
      deviceRow({ pendingTokenExpiresAt: new Date(NOW - 60_000 + PENDING_TTL_MS) });

      const response = await rotate();

      expect(response.status).toBe(429);
      expect(Number(response.headers.get('Retry-After'))).toBe(4 * 60);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body.authToken).toBeUndefined();
      expect(generateApiKey).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
      expect(writeAuditEvent).not.toHaveBeenCalled();
    });

    it('refuses a new rotation a minute after the last one was promoted', async () => {
      deviceRow({ tokenIssuedAt: new Date(NOW - 60_000) });

      const response = await rotate();

      expect(response.status).toBe(429);
      expect(db.update).not.toHaveBeenCalled();
      expect(writeAuditEvent).not.toHaveBeenCalled();
    });

    it('100 back-to-back rotations of one device stage once and write one audit row', async () => {
      let pendingTokenExpiresAt: Date | null = null;
      vi.mocked(db.select).mockImplementation(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(async () => [{
              id: 'device-1',
              orgId: 'org-1',
              hostname: 'host-1',
              agentTokenHash: CURRENT_AGENT_TOKEN_HASH,
              tokenIssuedAt: new Date(NOW - 30 * 24 * 60 * 60 * 1000),
              pendingTokenExpiresAt,
            }]),
          })),
        })),
      }) as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn((values: { pendingTokenExpiresAt: Date }) => ({
          where: vi.fn(() => ({
            returning: vi.fn(async () => {
              pendingTokenExpiresAt = values.pendingTokenExpiresAt;
              return [{ id: 'device-1' }];
            }),
          })),
        })),
      } as any);

      const statuses: number[] = [];
      for (let i = 0; i < 100; i++) statuses.push((await rotate()).status);

      expect(statuses.filter((s) => s === 200)).toHaveLength(1);
      expect(statuses.filter((s) => s === 429)).toHaveLength(99);
      expect(writeAuditEvent).toHaveBeenCalledTimes(1);
    });

    it('after an operator token reset, the rotation the server asks for is allowed once, and a second inside the interval is refused', async () => {
      // The operator reset leaves a fresh agent token and no watchdog or helper
      // credential; the heartbeat asks for a rotation until one completes.
      const row: Record<string, unknown> = {
        id: 'device-1',
        orgId: 'org-1',
        hostname: 'host-1',
        agentTokenHash: CURRENT_AGENT_TOKEN_HASH,
        watchdogTokenHash: null,
        helperTokenHash: null,
        tokenIssuedAt: new Date(NOW - 10_000),
        pendingTokenExpiresAt: null,
      };
      vi.mocked(db.select).mockImplementation(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(async () => [{ ...row }]),
          })),
        })),
      }) as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn((values: Record<string, unknown>) => ({
          where: vi.fn(() => ({
            returning: vi.fn(async () => {
              Object.assign(row, values);
              return [{ id: 'device-1' }];
            }),
          })),
        })),
      } as any);

      const first = await rotate();
      expect(first.status).toBe(200);
      expect(((await first.json()) as Record<string, unknown>).authToken).toBe('brz_rotated_token');

      vi.setSystemTime(new Date(NOW + 60_000));
      const second = await rotate();
      expect(second.status).toBe(429);
      expect(Number(second.headers.get('Retry-After'))).toBe(4 * 60);

      // The confirm promotes the staged set: the watchdog credential is set and
      // the issue time is new, so the issue time counts again.
      Object.assign(row, {
        watchdogTokenHash: 'promoted-watchdog-token-hash',
        helperTokenHash: 'promoted-helper-token-hash',
        tokenIssuedAt: new Date(NOW + 6 * 60_000),
        pendingTokenExpiresAt: null,
      });
      vi.setSystemTime(new Date(NOW + 7 * 60_000));
      const afterPromotion = await rotate();
      expect(afterPromotion.status).toBe(429);
      expect(writeAuditEvent).toHaveBeenCalledTimes(1);
    });

    it('re-stages a set staged more than the interval ago, and the write itself carries the interval', async () => {
      // Staged six minutes ago: the retry of an agent that lost the plaintext.
      deviceRow({ pendingTokenExpiresAt: new Date(NOW - 6 * 60_000 + PENDING_TTL_MS) });

      const response = await rotate();

      expect(response.status).toBe(200);
      expect(writeAuditEvent).toHaveBeenCalledTimes(1);
      // Two concurrent requests both pass the read above; the compare-and-swap
      // admits only a row whose last staging is at least the interval old.
      expect(lte).toHaveBeenCalledWith('pendingTokenExpiresAt', new Date(NOW - 5 * 60_000 + PENDING_TTL_MS));
    });
  });

  it('refuses to start a new rotation while one is staged but unconfirmed', async () => {
    const response = await buildApp({ pendingTokenPresented: true }).request(
      '/agents/agent-123/rotate-token',
      { method: 'POST' }
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: 'Confirm the pending rotation before starting a new one',
      code: 'pending_rotation_unconfirmed',
    });
    expect(db.update).not.toHaveBeenCalled();
  });

  it('returns 404 when the authenticated device record is not found', async () => {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn().mockResolvedValue([]),
        })),
      })),
    } as any);

    const response = await buildApp().request('/agents/agent-123/rotate-token', {
      method: 'POST',
    });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: 'Device not found' });
    expect(db.update).not.toHaveBeenCalled();
    expect(writeAuditEvent).not.toHaveBeenCalled();
  });

  it('returns 500 when the token update fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn(() => ({
        where: vi.fn(() => ({
          returning: vi.fn().mockRejectedValue(new Error('db unavailable')),
        })),
      })),
    } as any);

    const response = await buildApp().request('/agents/agent-123/rotate-token', {
      method: 'POST',
    });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'Failed to rotate agent token' });
    expect(writeAuditEvent).not.toHaveBeenCalled();

    consoleError.mockRestore();
  });

  it('rejects a superseded (previous-token) caller and mints no tokens', async () => {
    // agentAuthMiddleware matched the PREVIOUS token during the grace window
    // and set agentTokenRotationRequired=true. A stolen superseded token must
    // not be able to renew itself into durable credentials.
    const response = await buildApp({ rotationRequired: true }).request(
      '/agents/agent-123/rotate-token',
      { method: 'POST' }
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      error: 'Rotate using the current token; superseded tokens cannot rotate',
    });

    // No credential mint, no DB read/write, no audit — rejected before any work.
    expect(generateApiKey).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(writeAuditEvent).not.toHaveBeenCalled();
  });

  it('returns 401 and mints nothing when the authenticating token hash is absent', async () => {
    // Fail-closed guard: without the middleware-supplied authTokenHash the
    // compare-and-swap has nothing to bind to, so rotation must be refused
    // BEFORE any credential mint, DB read/write, or audit — never run an
    // UPDATE that isn't bound to the caller's token.
    const response = await buildApp({ omitAuthTokenHash: true }).request(
      '/agents/agent-123/rotate-token',
      { method: 'POST' }
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      error: 'Missing authenticated token binding',
    });

    expect(generateApiKey).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(writeAuditEvent).not.toHaveBeenCalled();
  });

  it('rejects with 409 and mints no tokens when the compare-and-swap matches zero rows', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Someone else rotated first (or the authenticating hash no longer matches
    // the stored current hash): the CAS UPDATE touches zero rows.
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn(() => ({
        where: vi.fn(() => ({
          returning: vi.fn().mockResolvedValue([]),
        })),
      })),
    } as any);

    const response = await buildApp().request('/agents/agent-123/rotate-token', {
      method: 'POST',
    });

    expect(response.status).toBe(409);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({
      error: 'Token rotation conflict; re-authenticate with the current token',
      code: 'rotation_stale_current',
    });

    // The freshly-minted plaintext tokens were never persisted, so they must
    // not be returned to the caller.
    expect(body.authToken).toBeUndefined();
    expect(body.watchdogAuthToken).toBeUndefined();
    expect(body.helperAuthToken).toBeUndefined();
    expect(writeAuditEvent).not.toHaveBeenCalled();

    consoleWarn.mockRestore();
  });
});

// Issue #2621 — phase two. Promotion is gated on the agent presenting the
// STAGED token, which is the endpoint's proof that it durably persisted the
// credential. Without that gate the server would again be committing hashes on
// faith, which is the original bug.
describe('agent token rotation confirm route', () => {
  const PENDING_HASH = 'pending-agent-token-hash';

  function mockDevice(overrides: Record<string, unknown> = {}) {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn().mockResolvedValue([
            {
              id: 'device-1',
              hostname: 'host-1',
              agentTokenHash: 'old-token-hash',
              watchdogTokenHash: 'old-watchdog-token-hash',
              helperTokenHash: 'old-helper-token-hash',
              pendingTokenHash: PENDING_HASH,
              pendingWatchdogTokenHash: 'pending-watchdog-token-hash',
              pendingHelperTokenHash: 'pending-helper-token-hash',
              pendingTokenExpiresAt: new Date('2026-03-31T19:45:00.000Z'),
              ...overrides,
            },
          ]),
        })),
      })),
    } as any);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-31T18:45:00.000Z'));
    mockDevice();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('promotes the staged credentials when the caller presents the staged token', async () => {
    const where = vi.fn(() => ({
      returning: vi.fn().mockResolvedValue([{ id: 'device-1' }]),
    }));
    const set = vi.fn(() => ({ where }));
    vi.mocked(db.update).mockReturnValue({ set } as any);

    const response = await buildApp({ authTokenHash: PENDING_HASH }).request(
      '/agents/agent-123/rotate-token/confirm',
      { method: 'POST' }
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      confirmed: true,
      confirmedAt: '2026-03-31T18:45:00.000Z',
    });

    expect(set).toHaveBeenCalledWith({
      previousTokenHash: 'old-token-hash',
      previousTokenExpiresAt: new Date('2026-03-31T18:50:00.000Z'),
      agentTokenHash: PENDING_HASH,
      tokenIssuedAt: new Date('2026-03-31T18:45:00.000Z'),
      previousWatchdogTokenHash: 'old-watchdog-token-hash',
      previousWatchdogTokenExpiresAt: new Date('2026-03-31T18:50:00.000Z'),
      watchdogTokenHash: 'pending-watchdog-token-hash',
      watchdogTokenIssuedAt: new Date('2026-03-31T18:45:00.000Z'),
      previousHelperTokenHash: 'old-helper-token-hash',
      previousHelperTokenExpiresAt: new Date('2026-03-31T18:50:00.000Z'),
      helperTokenHash: 'pending-helper-token-hash',
      helperTokenIssuedAt: new Date('2026-03-31T18:45:00.000Z'),
      pendingTokenHash: null,
      pendingWatchdogTokenHash: null,
      pendingHelperTokenHash: null,
      pendingTokenExpiresAt: null,
      updatedAt: new Date('2026-03-31T18:45:00.000Z'),
    });

    // The promotion CAS binds to the staged hash so a stale confirm cannot
    // promote a credential set that has since been re-staged.
    expect(eq).toHaveBeenCalledWith('pendingTokenHash', PENDING_HASH);

    expect(writeAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'agent.token.rotate.confirmed' })
    );
  });

  // A confirm arriving on the OLD token proves nothing about what the endpoint
  // wrote to disk. Promoting on it would recreate #2621 exactly.
  it('refuses to promote when the caller presents the current (not staged) token', async () => {
    const response = await buildApp({ authTokenHash: 'old-token-hash' }).request(
      '/agents/agent-123/rotate-token/confirm',
      { method: 'POST' }
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: 'Confirm must be sent with the pending rotation token',
      code: 'pending_token_required',
    });
    expect(db.update).not.toHaveBeenCalled();
  });

  // Issue #2894 — the caller presents a token that is neither the staged set nor
  // the current credential (a newer rotation, an admin reset or a re-enrollment
  // moved past it). Nothing can ever promote it, and it is not the credential the
  // device is authenticating with, so the agent is told to discard it. Without
  // this code the agent re-confirmed on every tick until the pending TTL lapsed.
  // The state agentAuth can actually produce here: `matchAgentTokenHash` admits
  // exactly three shapes — current, pending-unexpired, and previous-in-grace. A
  // token that is neither pending nor current therefore authenticated on the
  // PREVIOUS hash, which sets agentTokenRotationRequired. Exercising the branch
  // with that flag set is what makes this test reflect production rather than an
  // impossible middleware state, and this is the one path where a wrong TERMINAL
  // verdict would strand a device.
  it('reports a superseded staged set as terminally unresolvable', async () => {
    const response = await buildApp({
      authTokenHash: 'previous-token-hash',
      rotationRequired: true,
    }).request('/agents/agent-123/rotate-token/confirm', { method: 'POST' });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: 'Staged rotation superseded; discard it and re-authenticate with the current token',
      code: 'rotation_unresolvable',
    });
    expect(db.update).not.toHaveBeenCalled();
  });

  // Issue #2894 — nothing in the system ever nulls an EXPIRED pending hash
  // (only promotion, re-enrollment and an admin reset clear the column, and
  // there is no expiry sweeper). Gating idempotency on `!pendingTokenHash` alone
  // therefore wedged this branch shut forever: an agent presenting its CURRENT
  // token got `pending_token_required` on every tick indefinitely — not even
  // bounded by the TTL, since that token keeps authenticating.
  it('answers alreadyCurrent when the competing staged set has expired', async () => {
    mockDevice({
      agentTokenHash: 'promoted-token-hash',
      pendingTokenHash: 'a-dead-staged-hash',
      pendingTokenExpiresAt: new Date('2026-03-31T18:00:00.000Z'), // in the past
    });

    const response = await buildApp({ authTokenHash: 'promoted-token-hash' }).request(
      '/agents/agent-123/rotate-token/confirm',
      { method: 'POST' }
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      confirmed: true,
      alreadyCurrent: true,
    });
    expect(db.update).not.toHaveBeenCalled();
  });

  // The safety half of #2894, and the reason `pending_token_required` is NOT
  // terminal. Here the presented token IS the device's current credential while
  // a different set is staged, so the agent's on-disk pending_* copy is the live
  // token. Telling it to discard would strand the device (cf. #2772/#2773); it
  // must retry, and the retry resolves once the competing staged set clears.
  it('keeps the conflict retryable when the presented token is the current credential', async () => {
    mockDevice({
      agentTokenHash: 'promoted-token-hash',
      // Still LIVE (the suite clock is 18:45, this expires at 19:45), so it
      // legitimately blocks the idempotent answer — unlike the expired case above.
      pendingTokenHash: 'a-newer-staged-hash',
    });

    const response = await buildApp({ authTokenHash: 'promoted-token-hash' }).request(
      '/agents/agent-123/rotate-token/confirm',
      { method: 'POST' }
    );

    expect(response.status).toBe(409);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.code).toBe('pending_token_required');
    expect(db.update).not.toHaveBeenCalled();
  });

  // Issue #2894 — the CAS lost a race with a concurrent promotion/reset. The
  // presented token was still the staged hash when we read the row, so it may
  // well be live; the next attempt re-reads and gets a precise answer. Marking
  // this terminal would let the agent throw away a set a retry would promote.
  it('reports a compare-and-swap miss as a retryable conflict', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn(() => ({
        where: vi.fn(() => ({
          returning: vi.fn().mockResolvedValue([]),
        })),
      })),
    } as any);

    const response = await buildApp({ authTokenHash: PENDING_HASH }).request(
      '/agents/agent-123/rotate-token/confirm',
      { method: 'POST' }
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: 'Rotation confirm conflict; re-authenticate and retry',
      code: 'rotation_conflict',
    });
    expect(writeAuditEvent).not.toHaveBeenCalled();

    consoleWarn.mockRestore();
  });

  // Issue #2894 — no current hash to compare-and-swap against. Also retryable:
  // the presented token is the live staged hash, i.e. the only credential this
  // device can still authenticate with, so discarding it is strictly worse than
  // retrying.
  it('reports a missing current-token hash as a retryable conflict', async () => {
    mockDevice({ agentTokenHash: null });

    const response = await buildApp({ authTokenHash: PENDING_HASH }).request(
      '/agents/agent-123/rotate-token/confirm',
      { method: 'POST' }
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: 'Rotation confirm conflict; re-authenticate and retry',
      code: 'rotation_conflict',
    });
    expect(db.update).not.toHaveBeenCalled();
  });

  it('refuses to promote an expired staged set', async () => {
    mockDevice({ pendingTokenExpiresAt: new Date('2026-03-31T18:00:00.000Z') });

    const response = await buildApp({ authTokenHash: PENDING_HASH }).request(
      '/agents/agent-123/rotate-token/confirm',
      { method: 'POST' }
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: 'Pending rotation has expired; request a new rotation',
      code: 'pending_rotation_expired',
    });
    expect(db.update).not.toHaveBeenCalled();
  });

  // The agent retries confirmation until it succeeds. A retry whose predecessor
  // actually landed must read as success, or a healthy device retries forever.
  it('is idempotent when the rotation was already promoted', async () => {
    mockDevice({
      agentTokenHash: PENDING_HASH,
      pendingTokenHash: null,
      pendingWatchdogTokenHash: null,
      pendingHelperTokenHash: null,
      pendingTokenExpiresAt: null,
    });

    const response = await buildApp({ authTokenHash: PENDING_HASH }).request(
      '/agents/agent-123/rotate-token/confirm',
      { method: 'POST' }
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      confirmed: true,
      alreadyCurrent: true,
    });
    expect(db.update).not.toHaveBeenCalled();
  });
});

// #3997 — Layer 2 of the credential-mint drain guard. agentAuthMiddleware
// already refuses `rotate-token` for both drain kinds, but that is a path
// allowlist; this asserts the handler refuses on its own, so a future widening
// of the allowlist cannot silently reopen the mint. Nothing revokes a minted
// credential: the offboarding abort paths cancel uninstalls without severing
// credentials, device restore touches no token hash, and no sweeper expires a
// staged hash.
describe('agent token rotation route - drain guard (#3997)', () => {
  const PENDING_HASH = 'pending-agent-token-hash';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-31T18:45:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('refuses the MINT while the tenant is draining, and writes nothing', async () => {
    const response = await buildApp({ tenantDraining: true }).request(
      '/agents/agent-123/rotate-token',
      { method: 'POST' }
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: 'Credential rotation is unavailable while this tenant or device is draining',
      code: 'tenant_or_device_draining',
    });
    // The guard must precede every DB touch — no read, and above all no UPDATE
    // that would stage a pending hash or demote the legitimate current token.
    expect(db.select).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('refuses the MINT while the device is uninstall-draining, and writes nothing', async () => {
    const response = await buildApp({ deviceUninstallDraining: true }).request(
      '/agents/agent-123/rotate-token',
      { method: 'POST' }
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      code: 'tenant_or_device_draining',
    });
    expect(db.update).not.toHaveBeenCalled();
  });

  it('refuses the MINT when BOTH drains apply', async () => {
    const response = await buildApp({
      tenantDraining: true,
      deviceUninstallDraining: true,
    }).request('/agents/agent-123/rotate-token', { method: 'POST' });

    expect(response.status).toBe(403);
    expect(db.update).not.toHaveBeenCalled();
  });

  it('does NOT gate the CONFIRM half — a rotation staged before the drain still completes', async () => {
    // #2774's "don't strand a mid-stage rotation" concern lives entirely on the
    // confirm half. This is the positive control: without it, an over-broad
    // guard that also locked a mid-rotation agent out of its own promotion
    // would still pass all three refusals above.
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn().mockResolvedValue([
            {
              id: 'device-1',
              hostname: 'host-1',
              agentTokenHash: 'old-token-hash',
              watchdogTokenHash: 'old-watchdog-token-hash',
              helperTokenHash: 'old-helper-token-hash',
              pendingTokenHash: PENDING_HASH,
              pendingWatchdogTokenHash: 'pending-watchdog-token-hash',
              pendingHelperTokenHash: 'pending-helper-token-hash',
              pendingTokenExpiresAt: new Date('2026-03-31T19:45:00.000Z'),
            },
          ]),
        })),
      })),
    } as any);
    const where = vi.fn(() => ({
      returning: vi.fn().mockResolvedValue([{ id: 'device-1' }]),
    }));
    vi.mocked(db.update).mockReturnValue({ set: vi.fn(() => ({ where })) } as any);

    const response = await buildApp({
      authTokenHash: PENDING_HASH,
      tenantDraining: true,
      deviceUninstallDraining: true,
    }).request('/agents/agent-123/rotate-token/confirm', { method: 'POST' });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      confirmed: true,
      confirmedAt: '2026-03-31T18:45:00.000Z',
    });
  });
});
