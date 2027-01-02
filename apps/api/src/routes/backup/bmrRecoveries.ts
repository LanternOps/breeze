// Bare-metal recovery W04a: session-authed create/list/get recovery routes,
// and the public token-less exchange (code -> recovery token + bootstrap)
// and public token-authed phase-progress routes. See spec
// docs/superpowers/specs/backup/2026-09-10-bare-metal-boot-media-recovery-design.md
// Sec8.1 and plan docs/superpowers/plans/backup/2026-09-10-bare-metal-w04a-recovery-codes-state-machine-checkin.md.
import { checkpointRestoreRefusal } from '@breeze/shared';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { zValidator } from '../../lib/validation';
import { and, desc, eq, gt, inArray, isNull } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import {
  backupSnapshots,
  bareMetalRecoveries,
  devices,
  recoveryTokens,
  type BareMetalRecoveryStatus,
} from '../../db/schema';
import { requireMfa, requirePermission, requireScope, type AuthContext } from '../../middleware/auth';
import { checkProvenSecondFactor, spendProvenSecondFactor } from '../../middleware/provenSecondFactor';
import { writeAuditEvent } from '../../services/auditEvents';
import { recordAggregatedRefusal } from '../../services/refusalAuditAggregator';
import { refreshReadinessAfterRecovery } from '../../services/bareMetalReadinessRefresh';
import { openableDrHosts } from '../../services/drReadAuthorization';
import { PERMISSIONS, type UserPermissions } from '../../services/permissions';
import { resolveScopedOrgId } from './helpers';
import { authorizeRouteResilienceResources, resolveRouteAuthorizedDeviceIds } from './resilienceAuthorization';
import {
  canTransition,
  generateRecoveryNonce,
  hashRecoveryCode,
  hashRecoveryNonce,
  isOverdue,
  normalizeRecoveryCode,
} from '../../services/bareMetalRecoveryCodes';
import {
  BareMetalRecoveryError,
  RecoveryIntegrityRefusedError,
  cancelBareMetalRecovery,
  createBareMetalRecovery,
  reissueRecoveryCode,
} from '../../services/bareMetalRecoveryService';
import {
  asRecord,
  BMR_MIN_HELPER_VERSION,
  bootstrapServesKeyLayout,
  buildAuthenticatedBootstrapPayload,
  isHelperVersionAtLeast,
  RECOVERY_REQUIRES_TOKEN_MODE,
  generateRecoveryToken,
  hashRecoveryToken,
  isValidRecoveryTokenFormat,
  issueRecoverySessionRenewal,
  resolveSnapshotProviderConfig,
} from '../../services/recoveryBootstrap';
import { negotiateRecoveryCapabilities } from '../../services/recoveryCapabilities';
import { readSnapshotFileIndexState } from '../../services/backupSnapshotFileIndex';
import { evaluateRecoveryIntegrity } from '../../services/backupRecoveryIntegrityGate';
import { RESTORE_INTEGRITY_MESSAGES } from '../../services/backupRestoreGate';
import { CommandTypes } from '../../services/commandTypes';
import { checkRestoreIntegrityRequest, recordRequestAuthorization } from './restoreIntegrityGate';
import { enqueueSnapshotFileIndexHydration } from '../../jobs/backupSnapshotFileIndexWorker';
import { normalizeStorageIdentity } from '../../jobs/backupRetention';
import { BMR_PROGRESS_IP_LIMIT, enforcePublicRateLimit, enforceTokenRateLimit, runInRecoveryOrgContext } from './bmr';
import {
  bmrExchangeSchema,
  bmrProgressSchema,
  bmrRecoveryCancelSchema,
  bmrRecoveryCreateSchema,
  bmrRecoveryListSchema,
} from './schemas';

const idParamSchema = z.object({ id: z.string().guid() });

function recoveryErrorResponse(c: { json: (body: unknown, status: 404 | 409) => Response }, err: BareMetalRecoveryError): Response {
  return c.json({ error: err.code, ...(err.details ?? {}) }, err.status);
}

// Bare-metal recovery W04a review fix: thrown from inside the exchange
// transaction when the conditional one-time-claim UPDATE matches 0 rows
// (another concurrent request already claimed the code, or it expired
// between the initial lookup and this transaction) — distinguishes "lost
// the race, roll back cleanly" from a genuine unexpected error.
class CodeAlreadyClaimedError extends Error {
  constructor() {
    super('bare-metal recovery code already claimed');
    this.name = 'CodeAlreadyClaimedError';
  }
}

export const bmrRecoveryRoutes = new Hono();
export const bmrRecoveryPublicRoutes = new Hono();

type BareMetalRecoveryRow = typeof bareMetalRecoveries.$inferSelect;

function iso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

export function toRecoverySummary(row: BareMetalRecoveryRow) {
  return {
    id: row.id,
    deviceId: row.deviceId,
    snapshotId: row.snapshotId,
    recoveryTokenId: row.recoveryTokenId,
    identity: row.identity,
    status: row.status,
    platform: row.platform ?? null,
    executingDeviceId: row.executingDeviceId ?? null,
    drExecutionId: row.drExecutionId ?? null,
    drGroupId: row.drGroupId ?? null,
    overdue: isOverdue(row.status, row.rebootedAt),
    codeExpiresAt: row.codeExpiresAt.toISOString(),
    codeUsedAt: iso(row.codeUsedAt),
    target: row.target ?? null,
    plan: row.plan ?? null,
    result: row.result ?? null,
    failureReason: row.failureReason ?? null,
    warnings: row.warnings ?? [],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    mediaBootedAt: iso(row.mediaBootedAt),
    plannedAt: iso(row.plannedAt),
    restoringAt: iso(row.restoringAt),
    validatedAt: iso(row.validatedAt),
    rebootedAt: iso(row.rebootedAt),
    checkedInAt: iso(row.checkedInAt),
    completedAt: iso(row.completedAt),
  };
}

/**
 * Summaries as this caller sees them. A caller is let in by the recovered
 * device; the id of the host that runs the recovery is there only for one who
 * may open that device too, and is null otherwise.
 */
async function recoverySummariesFor(c: Context, rows: readonly BareMetalRecoveryRow[]) {
  const openable = await openableDrHosts(
    rows.flatMap(({ orgId, executingDeviceId }) => (executingDeviceId ? [{ orgId, deviceId: executingDeviceId }] : [])),
    c.get('auth') as AuthContext,
    (c.get('permissions') as UserPermissions | undefined)?.allowedSiteIds,
  );
  return rows.map((row) => {
    const summary = toRecoverySummary(row);
    return summary.executingDeviceId && !openable(row.orgId, summary.executingDeviceId)
      ? { ...summary, executingDeviceId: null }
      : summary;
  });
}

async function recoverySummaryFor(c: Context, row: BareMetalRecoveryRow) {
  return (await recoverySummariesFor(c, [row]))[0]!;
}

// ── Session-authed: create / list / get ─────────────────────────────

bmrRecoveryRoutes.post(
  '/bmr/recoveries',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.BACKUP_WRITE.resource, PERMISSIONS.BACKUP_WRITE.action),
  // The recovery code is exchanged for a recovery token: the same execute
  // permission as every other restore lane (restore.ts, vmrestore.ts).
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  zValidator('json', bmrRecoveryCreateSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const payload = c.req.valid('json');
    const authorization = await authorizeRouteResilienceResources(
      c,
      orgId,
      [{ kind: 'snapshot', id: payload.snapshotId, role: 'source' }],
      'token'
    );
    if (!authorization.ok) return authorization.response;

    // The response carries the one-time recovery code: a second factor the
    // caller has proven, whatever the tenant's MFA policy. Checked once the
    // snapshot is known to be reachable; a step-up grant is spent after the
    // integrity decision, just before the recovery is created.
    const factorRefusal = await checkProvenSecondFactor(c, {
      operation: 'recovery_credential_mint',
      resource: { kind: 'bmr_recovery', snapshotId: payload.snapshotId },
    });
    if (factorRefusal) return factorRefusal;

    // W05a: the body lives in bareMetalRecoveryService so DR and Restore-as-VM
    // create recoveries without HTTP; the service audits `bmr.recovery.create`.
    try {
      const { row, code } = await createBareMetalRecovery({
        orgId,
        snapshotId: payload.snapshotId,
        identity: payload.identity,
        createdBy: auth.user?.id ?? null,
        source: 'route',
        // Integrity: a snapshot without a usable attestation needs a step-up;
        // its authorization is bound to the recovery in this transaction, and
        // the recovery's exchange and authentication check it.
        integrity: async (snapshot) => {
          const request = {
            orgId,
            snapshotDbId: snapshot.id,
            targetDeviceId: snapshot.deviceId,
            commandType: CommandTypes.BMR_RECOVER,
            stepUpGrant: payload.stepUpGrant,
            confirmUnattestedRestore: payload.confirmUnattestedRestore,
          };
          const check = await checkRestoreIntegrityRequest(c, request);
          if (!check.ok) return check;
          const notSpent = await spendProvenSecondFactor(c);
          if (notSpent) return { ok: false, status: 403, body: await notSpent.json() as Record<string, unknown> };
          if (!check.authorizationReason) return { ok: true };
          const reason = check.authorizationReason;
          const confirmationMethod = check.confirmationMethod;
          return {
            ok: true,
            bindRecovery: (recoveryId: string) =>
              recordRequestAuthorization(c, request, reason, { recoveryId }, { inCurrentTransaction: true, confirmationMethod }),
          };
        },
      });
      const indexState = row.snapshotId ? await readSnapshotFileIndexState(row.snapshotId) : null;
      return c.json({ ...await recoverySummaryFor(c, row), code, fileIndex: { status: indexState?.status ?? 'none' } }, 201);
    } catch (err) {
      if (err instanceof RecoveryIntegrityRefusedError) return c.json(err.body, err.status);
      if (err instanceof BareMetalRecoveryError) {
        if (err.code === 'snapshot_not_found') return c.json({ error: 'Snapshot not found' }, 404);
        return recoveryErrorResponse(c, err);
      }
      throw err;
    }
  }
);

// ── Session-authed: cancel / reissue-code (W05a) ────────────────────

async function loadAuthorizedRecovery(
  c: Parameters<typeof authorizeRouteResilienceResources>[0],
  orgId: string,
  id: string,
  operation: 'read' | 'revoke' | 'token',
): Promise<{ ok: true; row: BareMetalRecoveryRow } | { ok: false; response: Response }> {
  const [row] = await db
    .select()
    .from(bareMetalRecoveries)
    .where(and(eq(bareMetalRecoveries.id, id), eq(bareMetalRecoveries.orgId, orgId)))
    .limit(1);
  if (!row) {
    return { ok: false, response: c.json({ error: 'Recovery not found' }, 404) };
  }
  // Site lineage runs through the device being recovered, exactly as the
  // by-ID token routes authorize through their token's device.
  const authorization = await authorizeRouteResilienceResources(
    c,
    orgId,
    [{ kind: 'device', id: row.deviceId, role: 'target' }],
    operation,
  );
  if (!authorization.ok) return { ok: false, response: authorization.response };
  return { ok: true, row };
}

bmrRecoveryRoutes.post(
  '/bmr/recoveries/:id/cancel',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.BACKUP_WRITE.resource, PERMISSIONS.BACKUP_WRITE.action),
  requireMfa(),
  zValidator('param', idParamSchema),
  zValidator('json', bmrRecoveryCancelSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }
    const { id } = c.req.valid('param');
    const { reason, onlyIfNotBegun } = c.req.valid('json');

    const loaded = await loadAuthorizedRecovery(c, orgId, id, 'revoke');
    if (!loaded.ok) return loaded.response;

    try {
      const row = await cancelBareMetalRecovery({
        recoveryId: id,
        orgId,
        userId: auth.user?.id ?? null,
        ...(reason ? { reason } : {}),
        ...(onlyIfNotBegun ? { onlyIfNotBegun } : {}),
      });
      return c.json(await recoverySummaryFor(c, row));
    } catch (err) {
      if (err instanceof BareMetalRecoveryError) return recoveryErrorResponse(c, err);
      throw err;
    }
  }
);

bmrRecoveryRoutes.post(
  '/bmr/recoveries/:id/reissue-code',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.BACKUP_WRITE.resource, PERMISSIONS.BACKUP_WRITE.action),
  // A fresh code is a fresh credential: gated like creating the recovery.
  requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action),
  requireMfa(),
  zValidator('param', idParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }
    const { id } = c.req.valid('param');

    const loaded = await loadAuthorizedRecovery(c, orgId, id, 'token');
    if (!loaded.ok) return loaded.response;

    // A fresh code is a fresh credential: a second factor the caller has
    // proven, checked once the recovery is known to be reachable and before
    // the per-recovery budget; a step-up grant is spent just before rotating.
    const factorRefusal = await checkProvenSecondFactor(c, {
      operation: 'recovery_credential_mint',
      resource: { kind: 'bmr_recovery_code', recoveryId: loaded.row.id },
    });
    if (factorRefusal) return factorRefusal;

    // Codes are never stored in plaintext anywhere; each reveal rotates the
    // hash, so a reveal loop is bounded per recovery.
    const limited = await enforceTokenRateLimit(c, 'reissue', id, 5, 3600);
    if (limited) return limited;

    const notSpent = await spendProvenSecondFactor(c);
    if (notSpent) return notSpent;

    try {
      const { row, code } = await reissueRecoveryCode({ recoveryId: id, orgId, userId: auth.user?.id ?? null });
      return c.json({ ...await recoverySummaryFor(c, row), code });
    } catch (err) {
      if (err instanceof BareMetalRecoveryError) return recoveryErrorResponse(c, err);
      throw err;
    }
  }
);

bmrRecoveryRoutes.get(
  '/bmr/recoveries',
  requirePermission(PERMISSIONS.BACKUP_READ.resource, PERMISSIONS.BACKUP_READ.action),
  zValidator('query', bmrRecoveryListSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }
    const query = c.req.valid('query');

    // Site ceiling: mirrors the pattern in snapshots.ts's GET /snapshots —
    // a site-restricted caller must not see recoveries for devices outside
    // their allowed sites, even though the query below is already org-scoped.
    const allowedDeviceIds = await resolveRouteAuthorizedDeviceIds(c, orgId);
    if (allowedDeviceIds) {
      if (query.deviceId && !allowedDeviceIds.includes(query.deviceId)) {
        return c.json({ error: 'site_access_denied' }, 403);
      }
      if (allowedDeviceIds.length === 0) {
        return c.json({ data: [] });
      }
    }

    // W09 (#6464): the web panel shows "preparing file index" while the
    // token snapshot's server-side index is not yet complete, so each
    // summary carries the snapshot's file_index_status (null once the
    // snapshot row is gone — the FK is ON DELETE SET NULL).
    const rows = await db
      .select({ row: bareMetalRecoveries, fileIndexStatus: backupSnapshots.fileIndexStatus })
      .from(bareMetalRecoveries)
      .leftJoin(backupSnapshots, eq(backupSnapshots.id, bareMetalRecoveries.snapshotId))
      .where(
        and(
          eq(bareMetalRecoveries.orgId, orgId),
          query.deviceId ? eq(bareMetalRecoveries.deviceId, query.deviceId) : undefined,
          allowedDeviceIds ? inArray(bareMetalRecoveries.deviceId, allowedDeviceIds) : undefined
        )
      )
      .orderBy(desc(bareMetalRecoveries.createdAt))
      .limit(query.limit);

    const summaries = await recoverySummariesFor(c, rows.map(({ row }) => row));
    return c.json({
      data: summaries.map((summary, index) => ({ ...summary, fileIndexStatus: rows[index]!.fileIndexStatus ?? null })),
    });
  }
);

bmrRecoveryRoutes.get(
  '/bmr/recoveries/:id',
  requirePermission(PERMISSIONS.BACKUP_READ.resource, PERMISSIONS.BACKUP_READ.action),
  zValidator('param', idParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.query('orgId'));
    if (!orgId) {
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }
    const { id } = c.req.valid('param');

    // Site ceiling: reuses the same device-lineage check the cancel/reissue
    // mutations already apply, so a site-restricted caller can't read a
    // hidden-site recovery's plan/target/result summary via this route.
    const loaded = await loadAuthorizedRecovery(c, orgId, id, 'read');
    if (!loaded.ok) return loaded.response;

    return c.json(await recoverySummaryFor(c, loaded.row));
  }
);

// ── Public: exchange (code -> token + bootstrap) ────────────────────

async function buildRecoveryExchangeBootstrap(
  c: { req: { url: string } },
  tokenRow: {
    id: string;
    deviceId: string;
    snapshotId: string | null;
    restoreType: string;
    targetConfig: unknown;
    expiresAt: Date;
    authenticatedAt: Date | null;
  },
  recovery: { id: string; identity: 'original' | 'new'; deviceId: string; snapshotId: string | null; nonce: string },
  /** The integrity block decided for this exchange (services/backupRecoveryIntegrityGate.ts). */
  integrity: Record<string, unknown>,
  negotiated?: {
    grantedCapabilities: string[];
    fileIndex: { status: 'complete'; manifestSha256: string; externalCount: number; originSnapshotIds: string[] } | null;
  },
  // W09 (#6464) Task 5: the exchange handler already resolved this once for
  // capability negotiation — pass it through so this function doesn't issue
  // a SECOND resolveSnapshotProviderConfig call for the same snapshot.
  preResolvedSnapshot?: Awaited<ReturnType<typeof resolveSnapshotProviderConfig>>,
  /** hashRecoveryToken of the token just minted, for its session renewal credential (#12566). */
  tokenHash?: string
) {
  const resolvedSnapshot = preResolvedSnapshot !== undefined ? preResolvedSnapshot : await resolveSnapshotProviderConfig(tokenRow.snapshotId);
  const snapshot = resolvedSnapshot?.snapshot ?? null;
  const config = resolvedSnapshot?.config ?? null;
  if (!snapshot) {
    return { error: 'recovery_snapshot_not_found' as const };
  }

  const [device] = await db
    .select({
      id: devices.id,
      hostname: devices.hostname,
      osType: devices.osType,
      architecture: devices.architecture,
      displayName: devices.displayName,
    })
    .from(devices)
    .where(eq(devices.id, tokenRow.deviceId))
    .limit(1);

  const payload = buildAuthenticatedBootstrapPayload({
    tokenId: tokenRow.id,
    deviceId: tokenRow.deviceId,
    snapshotId: snapshot.id,
    restoreType: tokenRow.restoreType,
    targetConfig: tokenRow.targetConfig,
    authenticatedAt: tokenRow.authenticatedAt ?? new Date(),
    device: device
      ? {
          id: device.id,
          hostname: device.hostname,
          displayName: device.displayName ?? null,
          osType: device.osType,
          architecture: device.architecture,
        }
      : null,
    snapshot: {
      id: snapshot.id,
      orgId: snapshot.orgId,
      jobId: snapshot.jobId,
      deviceId: snapshot.deviceId,
      configId: snapshot.configId ?? null,
      snapshotId: snapshot.snapshotId,
      label: snapshot.label,
      location: snapshot.location,
      timestamp: snapshot.timestamp ? new Date(snapshot.timestamp).toISOString() : null,
      size: snapshot.size,
      fileCount: snapshot.fileCount,
      hardwareProfile: snapshot.hardwareProfile,
      systemStateManifest: snapshot.systemStateManifest,
      backupType: snapshot.backupType,
      isIncremental: snapshot.isIncremental,
      metadata: snapshot.metadata ?? {},
    },
    providerType: resolvedSnapshot?.providerType,
    config: config
      ? {
          id: config.id,
          orgId: config.orgId,
          name: config.name,
          type: config.type,
          provider: config.provider,
          providerConfig: config.providerConfig,
          schedule: config.schedule ?? null,
          retention: config.retention ?? null,
          isActive: config.isActive,
        }
      : null,
    requestUrl: c.req.url,
    tokenExpiresAt: tokenRow.expiresAt,
    recovery,
    grantedCapabilities: negotiated?.grantedCapabilities,
    fileIndex: negotiated?.fileIndex,
    integrity,
    // #12566: the exchange starts the helper's download session, so it hands
    // out the renewal credential exactly as authenticate does.
    sessionRenewal: tokenHash ? issueRecoverySessionRenewal(tokenHash) : null,
  });
  // #7081 R19: a prefixed snapshot is recoverable only through the
  // token-mode download; never hand out a bootstrap without one.
  if (!bootstrapServesKeyLayout(snapshot.keyLayout, payload)) {
    console.error('[bmrRecoveries] refused an exchange bootstrap: the snapshot uses a key prefix and no token-mode download was issued', {
      tokenId: tokenRow.id,
      recoveryId: recovery.id,
      snapshotId: snapshot.snapshotId,
      keyLayout: snapshot.keyLayout,
    });
    // The one-time code is already claimed by the time the bootstrap is
    // built, so the operator also needs a new code.
    return {
      ...RECOVERY_REQUIRES_TOKEN_MODE,
      message: `${RECOVERY_REQUIRES_TOKEN_MODE.message.replace(/\.$/, '')}, then reissue the recovery code.`,
    };
  }
  return payload;
}

bmrRecoveryPublicRoutes.post(
  '/bmr/recover/exchange',
  zValidator('json', bmrExchangeSchema),
  async (c) => {
    const limited = await enforcePublicRateLimit(c, 'exchange', 10);
    if (limited) return limited;

    const normalized = normalizeRecoveryCode(c.req.valid('json').code);
    if (!normalized) {
      return c.json({ error: 'code_invalid' }, 400);
    }
    const codeHash = hashRecoveryCode(normalized);

    const codeLimited = await enforceTokenRateLimit(c, 'exchange', codeHash, 5, 3600);
    if (codeLimited) return codeLimited;

    // Bare-metal recovery W04a review fix: this route has no ambient DB
    // access context (it is mounted before authMiddleware and there is no
    // org to scope to until the code hash resolves one), so — exactly like
    // authenticate/complete in bmr.ts — this initial lookup must run inside
    // withSystemDbAccessContext. Without it `breeze.scope` is unset, RLS's
    // breeze_has_org_access(org_id) denies every row, and every real code
    // silently 404s as if it were invalid.
    const [rec] = await withSystemDbAccessContext(() =>
      db
        .select()
        .from(bareMetalRecoveries)
        .where(eq(bareMetalRecoveries.codeHash, codeHash))
        .limit(1)
    );

    const now = new Date();
    if (!rec) {
      // No recovery matches: no org is known, so the refusal is counted per
      // source (services/refusalAuditAggregator.ts), not written per request.
      recordAggregatedRefusal(c, {
        action: 'bmr.recovery.exchange',
        reason: 'unknown',
        resourceType: 'bare_metal_recovery',
      });
      return c.json({ error: 'code_invalid' }, 404);
    }
    if (rec.codeUsedAt || rec.codeExpiresAt.getTime() < now.getTime() || rec.status !== 'created') {
      writeAuditEvent(c, {
        orgId: rec.orgId,
        action: 'bmr.recovery.exchange',
        resourceType: 'bare_metal_recovery',
        resourceId: rec.id,
        result: 'failure',
        details: { reason: rec.codeUsedAt ? 'used' : rec.status !== 'created' ? 'wrong_status' : 'expired' },
      });
      return c.json({ error: 'code_invalid' }, 404);
    }

    const { capabilities: clientCapabilities, helperVersion, mediaPlatform, integrityProtocolVersion } = c.req.valid('json');

    // #5629: refuse recovery media older than the server floor BEFORE the
    // code is claimed. The console used to learn the floor only from the
    // exchange response, after codeUsedAt was written — the code was spent,
    // the recovery sat in media_booted, and a new recovery 409'd on it.
    // Runs after the code-validity check so an invalid code still reads as
    // code_invalid, and before negotiation so nothing is enqueued for a
    // helper that cannot proceed. A 409 is a terminal negotiation refusal
    // to the console (bmr.RecoveryNegotiationError): it prints `message`
    // and stops without spending another code attempt.
    if (helperVersion !== undefined && !isHelperVersionAtLeast(helperVersion, BMR_MIN_HELPER_VERSION)) {
      writeAuditEvent(c, {
        orgId: rec.orgId,
        action: 'bmr.recovery.exchange',
        resourceType: 'bare_metal_recovery',
        resourceId: rec.id,
        result: 'failure',
        details: { reason: 'helper_version_too_old', helperVersion, minHelperVersion: BMR_MIN_HELPER_VERSION },
      });
      return c.json(
        {
          error: 'helper_version_too_old',
          message: `This recovery media (v${helperVersion}) is older than the server requires (v${BMR_MIN_HELPER_VERSION}); download the current ISO. The recovery code was not used.`,
          details: { helperVersion, minHelperVersion: BMR_MIN_HELPER_VERSION },
        },
        409
      );
    }

    // W07a: refuse media for the wrong platform BEFORE the code is claimed
    // (same terminal 409 shape as helper_version_too_old). Skipped for old
    // media that omits mediaPlatform and for legacy rows with no platform.
    if (mediaPlatform !== undefined && rec.platform && rec.platform !== mediaPlatform) {
      writeAuditEvent(c, {
        orgId: rec.orgId,
        action: 'bmr.recovery.exchange',
        resourceType: 'bare_metal_recovery',
        resourceId: rec.id,
        result: 'failure',
        details: { reason: 'media_platform_mismatch', recoveryPlatform: rec.platform, mediaPlatform },
      });
      const want = rec.platform === 'windows' ? 'Windows' : 'Linux';
      return c.json(
        {
          error: 'media_platform_mismatch',
          message: `This recovery is for a ${want} backup; boot the Breeze ${want} recovery media instead. The recovery code was not used.`,
          details: { recoveryPlatform: rec.platform, mediaPlatform },
        },
        409
      );
    }

    return runInRecoveryOrgContext(rec.orgId, async () => {
      // Restore integrity (services/backupRecoveryIntegrityGate.ts), BEFORE
      // the code is claimed: the recovery client must check restored bytes
      // against the snapshot attestation, and a snapshot without a usable
      // attestation needs a confirmed authorization bound to this recovery.
      // A refusal is a terminal 409 that leaves the code unspent.
      const integrityOutcome = rec.snapshotId
        ? await evaluateRecoveryIntegrity({
            snapshotDbId: rec.snapshotId,
            targetDeviceId: rec.deviceId,
            clientIntegrityProtocolVersion: integrityProtocolVersion,
            recoveryId: rec.id,
          })
        : {
            ok: false as const,
            status: 409 as const,
            body: { error: 'snapshot_unresolved', message: RESTORE_INTEGRITY_MESSAGES.snapshot_unresolved },
          };
      if (!integrityOutcome.ok) {
        writeAuditEvent(c, {
          orgId: rec.orgId,
          action: 'bmr.recovery.exchange',
          resourceType: 'bare_metal_recovery',
          resourceId: rec.id,
          result: 'failure',
          details: { reason: integrityOutcome.body.error },
        });
        return c.json(integrityOutcome.body, integrityOutcome.status);
      }

      // W09 (#6464) Task 5: capability negotiation runs BEFORE the code is
      // claimed (the db.transaction() below) — an incompatible or
      // not-yet-ready client is refused here, before codeUsedAt is written
      // and before any recoveryTokens row is minted.
      const indexState = rec.snapshotId ? await readSnapshotFileIndexState(rec.snapshotId) : null;
      const resolvedSnapshot = rec.snapshotId ? await resolveSnapshotProviderConfig(rec.snapshotId) : null;
      if (resolvedSnapshot?.snapshot.coverageKind === 'seed_checkpoint') {
        const refusal = checkpointRestoreRefusal(resolvedSnapshot.snapshot, 'full');
        writeAuditEvent(c, {
          orgId: rec.orgId,
          action: 'bmr.recovery.exchange',
          resourceType: 'bare_metal_recovery',
          resourceId: rec.id,
          result: 'failure',
          details: { reason: refusal.code },
        });
        return c.json({ error: refusal.code, message: refusal.error }, 409);
      }
      // Same rationale as bmr.ts's authenticate handler: use
      // resolvedSnapshot.providerConfig directly, not a second independent
      // read through resolvedSnapshot.config?.providerConfig — the two
      // identity gates (authenticate vs. exchange) must never be able to
      // disagree.
      const resolvedIdentity = resolvedSnapshot?.providerType
        ? normalizeStorageIdentity(resolvedSnapshot.providerType, asRecord(resolvedSnapshot.providerConfig))
        : null;
      const negotiation = negotiateRecoveryCapabilities({
        manifestFormatVersion: asRecord(resolvedSnapshot?.snapshot.metadata).manifestFormatVersion === 4 ? 4 : null,
        clientCapabilities,
        previouslyNegotiated: null, // exchange always mints a FRESH token — nothing to downgrade from
        referencedFiles: indexState?.referencedFiles ?? null,
        storageIdentity: resolvedSnapshot?.snapshot.storageIdentity ?? null,
        resolvedProviderIdentity: resolvedIdentity,
        fileIndex: {
          status: indexState?.status ?? 'none',
          manifestSha256: indexState?.manifestSha256 ?? null,
          externalCount: indexState?.externalCount ?? null,
          originSnapshotIds: indexState?.originSnapshotIds ?? [],
          error: indexState?.error ?? null,
          retryable: indexState?.retryable ?? false,
        },
      });
      if (negotiation.enqueueHydration && rec.snapshotId) {
        await enqueueSnapshotFileIndexHydration(rec.snapshotId, 'exchange');
      }
      if (!negotiation.ok) {
        writeAuditEvent(c, {
          orgId: rec.orgId,
          action: 'bmr.recovery.exchange',
          resourceType: 'bare_metal_recovery',
          resourceId: rec.id,
          result: 'failure',
          details: { reason: negotiation.error },
        });
        return c.json(
          {
            error: negotiation.error,
            message: negotiation.message,
            ...(negotiation.retryAfterSeconds !== undefined ? { retryAfterSeconds: negotiation.retryAfterSeconds } : {}),
            ...(negotiation.details ? { details: negotiation.details } : {}),
          },
          409
        );
      }

      const plainToken = generateRecoveryToken();
      const tokenHash = hashRecoveryToken(plainToken);
      const nonce = generateRecoveryNonce();

      // Bare-metal recovery W04a review fix: the plain SELECT above is a
      // read from BEFORE this transaction opened — two concurrent requests
      // for the same code both pass it. The one-time guarantee comes from
      // this conditional UPDATE instead: it only claims the row while it is
      // still exactly {status:'created', codeUsedAt:null, unexpired}, and
      // Postgres serializes concurrent UPDATEs to the same row, so at most
      // one request's WHERE clause can still match. The token is minted
      // FIRST, in the same transaction, so a lost claim (0 rows) can throw
      // to roll the whole transaction back — no orphan recoveryTokens row
      // survives a race loser.
      let tokenRow: typeof recoveryTokens.$inferSelect | undefined;
      let claimed = true;
      try {
        await db.transaction(async (tx) => {
          const [t] = await tx
            .insert(recoveryTokens)
            .values({
              orgId: rec.orgId,
              deviceId: rec.deviceId,
              snapshotId: rec.snapshotId,
              tokenHash,
              restoreType: 'bare_metal',
              targetConfig: { bareMetalRecoveryId: rec.id },
              status: 'authenticated',
              authenticatedAt: now,
              createdBy: rec.createdBy,
              expiresAt: new Date(now.getTime() + 24 * 3600 * 1000),
              ...(negotiation.granted.length > 0 ? { negotiatedCapabilities: negotiation.granted } : {}),
            })
            .returning();
          if (!t) {
            throw new Error('Failed to mint recovery token during exchange');
          }
          tokenRow = t;

          const [claimedRow] = await tx
            .update(bareMetalRecoveries)
            .set({
              codeUsedAt: now,
              nonceHash: hashRecoveryNonce(nonce),
              recoveryTokenId: t.id,
              status: 'media_booted',
              mediaBootedAt: now,
              updatedAt: now,
            })
            .where(and(
              eq(bareMetalRecoveries.id, rec.id),
              isNull(bareMetalRecoveries.codeUsedAt),
              eq(bareMetalRecoveries.status, 'created'),
              gt(bareMetalRecoveries.codeExpiresAt, now),
            ))
            .returning();

          if (!claimedRow) {
            claimed = false;
            throw new CodeAlreadyClaimedError();
          }
        });
      } catch (err) {
        if (err instanceof CodeAlreadyClaimedError || !claimed) {
          writeAuditEvent(c, {
            orgId: rec.orgId,
            action: 'bmr.recovery.exchange',
            resourceType: 'bare_metal_recovery',
            resourceId: rec.id,
            result: 'failure',
            details: { reason: 'already_claimed' },
          });
          return c.json({ error: 'code_invalid' }, 404);
        }
        throw err;
      }

      const bootstrap = await buildRecoveryExchangeBootstrap(
        c,
        tokenRow!,
        {
          id: rec.id,
          identity: rec.identity as 'original' | 'new',
          deviceId: rec.deviceId,
          snapshotId: rec.snapshotId,
          nonce,
        },
        integrityOutcome.integrity,
        { grantedCapabilities: negotiation.granted, fileIndex: negotiation.fileIndex },
        resolvedSnapshot,
        tokenHash
      );
      if ('error' in bootstrap) {
        if (bootstrap.error === RECOVERY_REQUIRES_TOKEN_MODE.error) {
          writeAuditEvent(c, {
            orgId: rec.orgId,
            action: 'bmr.recovery.bootstrap_refused',
            resourceType: 'bare_metal_recovery',
            resourceId: rec.id,
            result: 'failure',
            details: { tokenId: tokenRow!.id, snapshotId: rec.snapshotId, reason: RECOVERY_REQUIRES_TOKEN_MODE.code },
            errorMessage: bootstrap.message,
          });
        }
        return c.json(bootstrap, 409);
      }

      writeAuditEvent(c, {
        orgId: rec.orgId,
        action: 'bmr.recovery.exchange',
        resourceType: 'bare_metal_recovery',
        resourceId: rec.id,
        result: 'success',
        details: { tokenId: tokenRow!.id, identity: rec.identity },
      });

      return c.json({ token: plainToken, bootstrap });
    });
  }
);

// ── Public: progress (token-authed phase reporting) ─────────────────

const PROGRESS_TIMESTAMP_FIELD: Partial<Record<BareMetalRecoveryStatus, string>> = {
  media_booted: 'mediaBootedAt',
  planned: 'plannedAt',
  restoring: 'restoringAt',
  validated: 'validatedAt',
  rebooted: 'rebootedAt',
  completed: 'completedAt',
};

bmrRecoveryPublicRoutes.post(
  '/bmr/recover/progress',
  zValidator('json', bmrProgressSchema),
  async (c) => {
    const { token, status: requestedStatus, target, plan, result, reason, warnings } = c.req.valid('json');

    // Per-IP backstop, checked FIRST — before token-format validation or the
    // per-token limiter below, neither of which engages for a request
    // carrying no token, a malformed token, or a random guess (same shape as
    // the per-IP/per-token pairing on the public download route in bmr.ts).
    const ipLimited = await enforcePublicRateLimit(c, 'progress', BMR_PROGRESS_IP_LIMIT);
    if (ipLimited) return ipLimited;

    if (!isValidRecoveryTokenFormat(token)) {
      return c.json({ error: 'invalid_token' }, 400);
    }
    const tokenHash = hashRecoveryToken(token);

    const limited = await enforceTokenRateLimit(c, 'progress', tokenHash, 600, 3600);
    if (limited) return limited;

    // Bare-metal recovery W04a review fix: same reasoning as the exchange
    // route above — no ambient DB access context exists yet (the org is not
    // known until this token hash resolves one), so this lookup must run in
    // system scope or RLS denies every row.
    const [t] = await withSystemDbAccessContext(() =>
      db
        .select({ id: recoveryTokens.id, orgId: recoveryTokens.orgId, status: recoveryTokens.status, expiresAt: recoveryTokens.expiresAt })
        .from(recoveryTokens)
        .where(eq(recoveryTokens.tokenHash, tokenHash))
        .limit(1)
    );
    if (!t || t.status === 'revoked' || t.expiresAt.getTime() < Date.now()) {
      return c.json({ error: 'invalid_token' }, 401);
    }

    return runInRecoveryOrgContext(t.orgId, async () => {
      const [rec] = await db
        .select()
        .from(bareMetalRecoveries)
        .where(eq(bareMetalRecoveries.recoveryTokenId, t.id))
        .limit(1);
      if (!rec) {
        return c.json({ error: 'recovery_not_found' }, 404);
      }

      const targetStatus: BareMetalRecoveryStatus =
        requestedStatus === 'validated' && rec.identity === 'new' ? 'completed' : requestedStatus;

      if (!canTransition(rec.status, targetStatus)) {
        return c.json({ error: 'invalid_transition', from: rec.status, to: targetStatus }, 409);
      }

      const now = new Date();
      const set: Record<string, unknown> = { status: targetStatus, updatedAt: now };
      if (target) set.target = target;
      if (plan !== undefined) set.plan = plan;
      if (result !== undefined) set.result = result;
      if (warnings) set.warnings = warnings;

      const timestampField = PROGRESS_TIMESTAMP_FIELD[targetStatus];
      if (timestampField) set[timestampField] = now;
      if (targetStatus === 'completed' && !rec.validatedAt) set.validatedAt = now;
      if (targetStatus === 'failed' || targetStatus === 'refused') {
        const resultRecord = result && typeof result === 'object' ? (result as Record<string, unknown>) : undefined;
        set.failureReason =
          reason ??
          (typeof resultRecord?.error === 'string' ? resultRecord.error : undefined) ??
          (typeof resultRecord?.refusal === 'string' ? resultRecord.refusal : undefined) ??
          `${targetStatus} without reason`;
      }

      await db.update(bareMetalRecoveries).set(set).where(eq(bareMetalRecoveries.id, rec.id));
      if (targetStatus === 'completed' || targetStatus === 'failed') {
        refreshReadinessAfterRecovery(rec.orgId, rec.deviceId);
      }

      writeAuditEvent(c, {
        orgId: rec.orgId,
        action: 'bmr.recovery.progress',
        resourceType: 'bare_metal_recovery',
        resourceId: rec.id,
        result: 'success',
        details: { from: rec.status, to: targetStatus },
      });

      return c.json({ id: rec.id, status: targetStatus });
    });
  }
);
