import { eq } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { remoteSessions, supportSessions, tunnelSessions, users } from '../db/schema';
import { partnerTrustMode } from '../config/partnerTrustMode';
import type { SessionSignInSnapshot } from './remoteSessionSignIn';
import {
  evaluateCapability,
  partnerIdForDevice,
  unresolvedPartnerDecision,
  type TrustDenyCode,
} from './partnerTrust';

export type SessionKind = 'remote' | 'support' | 'tunnel';
export type SupportSessionInsert = typeof supportSessions.$inferInsert;
export type SupportSessionRow = typeof supportSessions.$inferSelect;
export type TunnelSessionInsert = typeof tunnelSessions.$inferInsert;
export type TunnelSessionRow = typeof tunnelSessions.$inferSelect;

type RemoteSessionInput = {
  id?: string;
  deviceId: string;
  orgId: string;
  userId: string;
  type: 'desktop' | 'terminal' | 'file_transfer';
} & Partial<SessionSignInSnapshot>;

export class RemoteSessionDeniedError extends Error {
  readonly capability = 'remote_control' as const;

  constructor(
    readonly code: TrustDenyCode,
    readonly reason: string,
  ) {
    super(`Partner trust ${code}: remote control denied (${reason})`);
    this.name = 'RemoteSessionDeniedError';
  }
}

/**
 * The revocation-lease epoch baseline could not be established, so a desktop
 * session must NOT be created.
 *
 * A desktop session without `permissionsEpochSnapshot` is unrenewable: the
 * renew recheck treats a null baseline as a definitive negative, so the
 * session would be revoked at the first renew (~25 s in) and present to the
 * operator as a session that silently dies. Failing the create is the honest
 * outcome, and it is transient (a DB blip), so it is a 503 — the same
 * `lease_unavailable` shape the renew paths use.
 *
 * Extends `HTTPException` so the app-level `onError` handler in `index.ts`
 * renders it as a 503 without every create call site needing its own branch
 * (the existing `RemoteSessionDeniedError` -> 403 mapping is untouched).
 *
 * The body carries `code: 'lease_unavailable'` so clients can tell this apart
 * from any other 503, matching the sibling lease 503s in `remote/sessions.ts`
 * and `desktopWs.ts`. Both renderers have to be taught that: Hono's DEFAULT
 * error handler calls `getResponse()` (overridden below), while this app
 * installs its own `onError`, which builds the body itself and therefore reads
 * `code` off the error explicitly.
 */
export const REMOTE_SESSION_LEASE_UNAVAILABLE_CODE = 'lease_unavailable';
export const REMOTE_SESSION_LEASE_UNAVAILABLE_MESSAGE =
  'Remote desktop is temporarily unavailable: the session revocation baseline could not be read. Please retry.';

export class RemoteSessionLeaseBaselineError extends HTTPException {
  readonly code = REMOTE_SESSION_LEASE_UNAVAILABLE_CODE;

  constructor(readonly userId: string) {
    super(503, { message: REMOTE_SESSION_LEASE_UNAVAILABLE_MESSAGE });
    this.name = 'RemoteSessionLeaseBaselineError';
  }

  // A fresh Response every call: a Response body may only be read once, and
  // Hono hands whatever this returns straight to the client.
  override getResponse(): Response {
    return Response.json(
      { error: this.message, message: this.message, code: this.code },
      { status: 503 },
    );
  }
}

/**
 * The partner-trust gate on minting a Quick Support code: the `remote_control`
 * capability for the minting partner. Creating a session runs it (below), and
 * so does every other path that hands a technician a fresh live code for an
 * existing session ("New code", #11836) — a fresh code is a fresh credential,
 * so a partner the trust policy refuses must not get one either way.
 * Throws RemoteSessionDeniedError on deny; a no-op when trust mode is off.
 */
export async function assertSupportCodeMintAllowed(
  partnerId: string,
  userId: string,
  detail: Record<string, unknown> = {},
): Promise<void> {
  if (partnerTrustMode() === 'off') return;
  if (partnerId) {
    const decision = await evaluateCapability('remote_control', {
      partnerId,
      userId,
      detail: { kind: 'support', ...detail },
    });
    if (!decision.allow) throw new RemoteSessionDeniedError(decision.code, decision.reason);
    return;
  }
  const unresolved = await unresolvedPartnerDecision('remote_control');
  if (!unresolved.allow) throw new RemoteSessionDeniedError(unresolved.code, unresolved.reason);
}

export async function createRemoteSession(
  kind: 'remote',
  input: RemoteSessionInput,
): Promise<{ id: string; status: string }>;
export async function createRemoteSession(
  kind: 'support',
  input: SupportSessionInsert & { partnerId: string },
): Promise<SupportSessionRow>;
export async function createRemoteSession(
  kind: 'tunnel',
  input: TunnelSessionInsert,
): Promise<TunnelSessionRow>;
export async function createRemoteSession(
  kind: SessionKind,
  input: RemoteSessionInput | (SupportSessionInsert & { partnerId: string }) | TunnelSessionInsert,
): Promise<{ id: string; status: string } | SupportSessionRow | TunnelSessionRow> {
  if (kind === 'support') {
    const support = input as SupportSessionInsert & { partnerId: string };
    await assertSupportCodeMintAllowed(support.partnerId, support.createdByUserId);
  } else if (partnerTrustMode() !== 'off') {
    const device = input as RemoteSessionInput | TunnelSessionInsert;
    const partnerId = await partnerIdForDevice(device.deviceId);

    if (partnerId) {
      const decision = await evaluateCapability('remote_control', {
        partnerId,
        deviceId: device.deviceId,
        userId: device.userId,
        detail: { kind },
      });
      if (!decision.allow) {
        throw new RemoteSessionDeniedError(decision.code, decision.reason);
      }
    } else {
      const unresolved = await unresolvedPartnerDecision('remote_control');
      if (!unresolved.allow) {
        throw new RemoteSessionDeniedError(unresolved.code, unresolved.reason);
      }
    }
  }

  if (kind === 'remote') {
    const remote = input as RemoteSessionInput;
    // Capture the creator's permissions epoch as the DURABLE baseline for the
    // revocation lease. Every later renew compares the live epoch against this
    // column, so a membership removal / role change / site-scope change /
    // role force_mfa flip ends the live session. Redis caches only the lease
    // TTL and can be flushed; this row cannot.
    const epochs = await readUserEpochs(remote.userId);
    const permissionsEpochSnapshot = epochs?.permissionsEpoch ?? null;
    if (permissionsEpochSnapshot === null && remote.type === 'desktop') {
      // Fail closed rather than mint an unrenewable desktop session. Terminal
      // and file-transfer sessions carry no revocation lease, so they keep
      // today's behaviour.
      throw new RemoteSessionLeaseBaselineError(remote.userId);
    }
    const [created] = await db
      .insert(remoteSessions)
      .values({
        ...(remote.id ? { id: remote.id } : {}),
        deviceId: remote.deviceId,
        orgId: remote.orgId,
        userId: remote.userId,
        type: remote.type,
        status: 'pending',
        iceCandidates: [],
        ...(permissionsEpochSnapshot === null ? {} : { permissionsEpochSnapshot }),
        ...signInSnapshotFor(remote, epochs),
      })
      .returning();
    return created!;
  }

  if (kind === 'support') {
    const { partnerId: _partnerId, ...values } = input as SupportSessionInsert & { partnerId: string };
    const [created] = await runOutsideDbContext(() => withSystemDbAccessContext(() =>
      db.insert(supportSessions).values(values).returning()
    ));
    return created!;
  }

  const tunnel = input as TunnelSessionInsert;
  const [created] = await db
    .insert(tunnelSessions)
    .values({
      ...tunnel,
      ...signInSnapshotFor(tunnel, hasSignInSnapshot(tunnel) ? null : await readUserEpochs(tunnel.userId)),
    })
    .returning();
  return created!;
}

/** Whether the caller says which sign-in this is. `null` is an answer too: the replaced session has no record. */
function hasSignInSnapshot(input: Partial<SessionSignInSnapshot>): input is SessionSignInSnapshot {
  return input.authEpochSnapshot !== undefined && input.mfaEpochSnapshot !== undefined;
}

/**
 * The sign-in to record on the row: the caller's (its access token, or the
 * session this one replaces). Only a caller that names neither gets the user's
 * counters as they stand. A row without a record uses the Redis cutoff in its
 * live checks.
 */
function signInSnapshotFor(
  input: Partial<SessionSignInSnapshot>,
  live: { authEpoch: number | null; mfaEpoch: number | null } | null,
): Partial<SessionSignInSnapshot> {
  if (hasSignInSnapshot(input)) {
    return { authEpochSnapshot: input.authEpochSnapshot, mfaEpochSnapshot: input.mfaEpochSnapshot };
  }
  if (live?.authEpoch == null || live.mfaEpoch == null) return {};
  return { authEpochSnapshot: live.authEpoch, mfaEpochSnapshot: live.mfaEpoch };
}

/**
 * The creating user's current `users.permissions_epoch`, `auth_epoch` and
 * `mfa_epoch`.
 *
 * Read under a fresh system context: session creation runs inside the caller's
 * request scope, and a partner-scoped caller's RLS view of `users` does not
 * necessarily include the row (the #1375 0-row trap). Returns null when the
 * read fails or the user is gone. For a desktop session that is fatal — the
 * caller raises {@link RemoteSessionLeaseBaselineError} (503) instead of
 * creating a session the first renew would immediately revoke. Non-desktop
 * session types carry no revocation lease and are created without a baseline.
 */
async function readUserEpochs(
  userId: string,
): Promise<{ permissionsEpoch: number; authEpoch: number | null; mfaEpoch: number | null } | null> {
  try {
    const [row] = await runOutsideDbContext(() =>
      withSystemDbAccessContext(() =>
        db
          .select({
            permissionsEpoch: users.permissionsEpoch,
            authEpoch: users.authEpoch,
            mfaEpoch: users.mfaEpoch,
          })
          .from(users)
          .where(eq(users.id, userId))
          .limit(1),
      ),
    );
    if (!row || row.permissionsEpoch === null || row.permissionsEpoch === undefined) return null;
    return {
      permissionsEpoch: Number(row.permissionsEpoch),
      authEpoch: row.authEpoch ?? null,
      mfaEpoch: row.mfaEpoch ?? null,
    };
  } catch (err) {
    console.error(
      '[remoteSessionCreate] Failed to read the epoch baseline for user',
      userId,
      err,
    );
    return null;
  }
}
