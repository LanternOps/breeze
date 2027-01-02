/**
 * Single service-layer path for creating `scripts` rows (#3245, #3262 review),
 * and the one write guard plus write blocks for editing and deleting them
 * (#7947): `PUT /scripts/:id`, `DELETE /scripts/:id` and `POST /scripts/bulk`
 * all go through `authorizeScriptWrite`, `applyScriptUpdate`, `deleteScript`
 * and `setScriptCategory` below.
 *
 * Both `POST /scripts` and the bundle importer (`services/scriptBundle`) write
 * through these helpers so the tenancy resolution, the partner-wide capability
 * gate, and the `isSystem` clamp cannot diverge between the two intakes. The
 * #3263 review specifically flagged that the partner-wide gate previously
 * lived only in route handlers with no service-layer chokepoint — this module
 * is that chokepoint. Do not add a second script-insert path that bypasses it.
 */
import type { ScriptBulkCode, ScriptOrigin, ScriptParameterDefinition } from '@breeze/shared';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db';
import {
  cutScriptVersion,
  type ScriptVersionExecutor,
  type ScriptVersionProvenance,
  type ScriptVersionTx,
} from './scriptVersions';
import { scriptExecutions, scripts } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import {
  canManagePartnerWidePolicies,
  PARTNER_WIDE_WRITE_DENIED_MESSAGE
} from './partnerWideAccess';
import { resolveScriptSecurityAcknowledgement } from './scriptSecurityAcknowledgement';

export type ScriptWriteAuth = Pick<
  AuthContext,
  'scope' | 'orgId' | 'partnerId' | 'partnerOrgAccess' | 'accessibleOrgIds' | 'canAccessOrg'
>;

export type ScriptCreateScope = { orgId: string | null; partnerId: string | null };
export type ScriptScopeError = { error: string; status: 400 | 403 };

export function isScriptScopeError(
  r: ScriptCreateScope | ScriptScopeError
): r is ScriptScopeError {
  return 'error' in r;
}

/**
 * Resolve the `{ orgId, partnerId }` a new script should be created under.
 * Mirrors (and is now the single source of) the `POST /scripts` tenancy rules:
 *
 * - Org scope: always the caller's own org (a requested orgId is ignored).
 * - Partner scope + `availability: 'partner'`: partner-wide (org_id NULL).
 *   Gated on `canManagePartnerWidePolicies` — partner SCOPE is not the same
 *   as partner-wide CAPABILITY (#3262): a 'selected'-access user must not be
 *   able to create a script that runs as SYSTEM across every org under the
 *   partner, including orgs they hold no grant for and orgs created later.
 * - Partner scope otherwise: the requested org (or the single accessible org),
 *   access-checked.
 * - System scope: any requested org, or none. `availability` is ignored —
 *   system tokens carry no partnerId, so partner-wide creation is not
 *   expressible on this path (parity with the pre-existing route behavior).
 */
export function resolveScriptCreateScope(
  auth: ScriptWriteAuth,
  availability: 'org' | 'partner' | undefined,
  requestedOrgId: string | null | undefined
): ScriptCreateScope | ScriptScopeError {
  if (auth.scope === 'organization') {
    if (!auth.orgId) {
      return { error: 'Organization context required', status: 403 };
    }
    return { orgId: auth.orgId, partnerId: auth.partnerId ?? null };
  }

  if (auth.scope === 'partner') {
    if (availability === 'partner') {
      if (!canManagePartnerWidePolicies(auth)) {
        return { error: PARTNER_WIDE_WRITE_DENIED_MESSAGE, status: 403 };
      }
      if (!auth.partnerId) {
        return { error: 'Partner context required', status: 403 };
      }
      return { orgId: null, partnerId: auth.partnerId };
    }

    let orgId = requestedOrgId ?? null;
    if (!orgId) {
      const singleOrg = auth.accessibleOrgIds?.[0];
      if (auth.accessibleOrgIds?.length === 1 && singleOrg) {
        orgId = singleOrg;
      } else {
        return { error: 'orgId is required when partner has multiple organizations', status: 400 };
      }
    }
    if (!auth.canAccessOrg(orgId)) {
      return { error: 'Access to this organization denied', status: 403 };
    }
    return { orgId, partnerId: auth.partnerId ?? null };
  }

  // System scope.
  return { orgId: requestedOrgId ?? null, partnerId: null };
}

/** The tenancy shape of the script being cloned, as read from its row. */
export type ScriptCloneSource = { orgId: string | null; partnerId: string | null; isSystem: boolean };

/**
 * Resolve the `{ orgId, partnerId }` a CLONE of `source` should land under
 * (#4887). Delegates every actual tenancy/capability decision to
 * `resolveScriptCreateScope` — this function only decides WHICH availability
 * to ask it for, based on how the clone request relates to its source, so a
 * clone can never silently change tenancy shape:
 *
 * - A system-library script (`is_system`, `org_id` AND `partner_id` both
 *   NULL) is always duplicated into a specific org — the same rule
 *   `POST /import/:id` already applies, the other system-script duplication
 *   path. A caller who omits `orgId` here gets the same "which org?"
 *   resolution `POST /import/:id` and plain create use (own org for an
 *   org-scope caller, the single accessible org for a partner-scope caller
 *   with only one, else a 400). System scope MUST name an org explicitly —
 *   `resolveScriptCreateScope`'s system branch has no "which org" fallback of
 *   its own and would otherwise resolve to `org_id: null, partner_id: null`,
 *   an ownerless row invisible under RLS to everyone who isn't system scope.
 * - Organization scope ALWAYS lands the clone in the caller's own org,
 *   regardless of the source's scope (mirrors `resolveScriptCreateScope`'s
 *   own org branch, which likewise ignores `availability`/`requestedOrgId`).
 *   This is not a "downgrade" of a capability the caller ever held: org
 *   scope can never create OR maintain a partner-wide script through any
 *   path in this system (`canManagePartnerWidePolicies` is unconditionally
 *   false for it), so there is no other org-scoped-writable destination to
 *   land in even when the source (readable to them per `canReadScript`,
 *   which also lets org-scope callers read their own partner's partner-wide
 *   rows — see the scripts.ts list route) happens to be partner-wide.
 * - An explicit `requestedOrgId` on a non-system source (partner/system
 *   scope) is always an intentional target: a genuine cross-org copy, or a
 *   deliberate narrowing of a partner-wide script into one org. Checked with
 *   the same org-access rule as create; this is narrowing, not widening, so
 *   it never requires the partner-wide capability.
 * - No `requestedOrgId` on a non-system source (partner/system scope): the
 *   clone preserves the SOURCE's scope rather than picking a new one. An
 *   org-owned source clones into that same org. A partner-wide source
 *   (`org_id` NULL, `partner_id` set) stays partner-wide by default — which
 *   still runs through `canManagePartnerWidePolicies` via
 *   `resolveScriptCreateScope('partner', …)`, so a partner-scope caller who
 *   could not have CREATED a partner-wide script is refused (403) rather
 *   than silently getting an org-scoped downgrade of it (CLAUDE.md
 *   Partner-Wide First: never silently narrow ownership either). System-scope
 *   tokens carry no `partnerId` to preserve partner-wide under, so they must
 *   name a target org explicitly in this case too.
 */
export function resolveScriptCloneScope(
  auth: ScriptWriteAuth,
  source: ScriptCloneSource,
  requestedOrgId: string | null | undefined
): ScriptCreateScope | ScriptScopeError {
  if (source.isSystem) {
    if (auth.scope === 'system' && !requestedOrgId) {
      return { error: 'orgId is required to clone this script', status: 400 };
    }
    return resolveScriptCreateScope(auth, 'org', requestedOrgId ?? undefined);
  }

  if (auth.scope === 'organization') {
    return resolveScriptCreateScope(auth, undefined, undefined);
  }

  if (requestedOrgId) {
    return resolveScriptCreateScope(auth, 'org', requestedOrgId);
  }

  if (source.orgId === null) {
    if (auth.scope !== 'partner') {
      return { error: 'orgId is required to clone this script', status: 400 };
    }
    return resolveScriptCreateScope(auth, 'partner', undefined);
  }

  return resolveScriptCreateScope(auth, 'org', source.orgId);
}

export type ScriptInsertInput = {
  name: string;
  description?: string | null;
  category?: string | null;
  osTypes: string[];
  language: 'powershell' | 'bash' | 'python' | 'cmd';
  content: string;
  // Validated DEFINITIONS, never raw jsonb (#3409 PR3): both callers —
  // `POST /scripts` and the bundle importer — now parse through
  // `scriptParameterDefinitionsSchema` before reaching here.
  parameters?: ScriptParameterDefinition[] | null;
  timeoutSeconds: number;
  runAs: 'system' | 'user' | 'elevated';
  exitCodeSeverityMapping?: Record<string, 'critical' | 'high' | 'medium' | 'low' | 'info' | null> | null;
  // #5129 — agent STRICT-pattern descriptions the author acknowledged. Clamped
  // here to the patterns `content` actually matches (see insertScriptRow), so
  // no intake can store an approval for a risk the script does not contain.
  // Omitted by the bundle importer, which therefore imports every script with
  // nothing acknowledged — fail closed, deliberately.
  acknowledgedSecurityPatterns?: readonly string[] | null;
};

/**
 * Insert a script row under an already-resolved scope.
 *
 * `isSystem` is clamped here, not at call sites: only system scope may request
 * it, and only via the explicit `requestedIsSystem` option (the Discussion
 * #633 write hole). The bundle importer never passes the option, so a bundle
 * can NEVER produce an `isSystem: true` row — at any caller scope, including
 * system — which is deliberately stricter than `POST /scripts`.
 */
export type ScriptInsertOptions = {
  requestedIsSystem?: boolean;
  /** Birth record for the version row this insert cuts. Defaults to 'system'
   *  for a clamped system script and 'human' otherwise; the bundle importer
   *  passes 'imported'. Ignored when `provenance` is given. */
  origin?: ScriptOrigin;
  /** Full provenance for the v1 row, for callers that have more than an origin
   *  in hand (W03's promote passes the proposal's review evidence here rather
   *  than cutting a second version on top of the create). */
  provenance?: ScriptVersionProvenance;
  /** W03 promotion: the APPROVER who acknowledged the STRICT patterns on the
   *  card, stamped as security_acknowledged_by instead of the caller. Only
   *  consulted when something was actually acknowledged. */
  securityAcknowledgedBy?: string | null;
  /** W03 promotion: run inside the caller's transaction (as a savepoint) so the
   *  script insert and the proposal's `promoted` CAS commit or roll back as one
   *  unit. Default: a fresh transaction, as every existing caller expects. */
  tx?: ScriptVersionTx;
};

export async function insertScriptRow(
  auth: Pick<AuthContext, 'scope' | 'user'>,
  scope: ScriptCreateScope,
  input: ScriptInsertInput,
  opts: ScriptInsertOptions = {}
) {
  const isSystem = auth.scope === 'system' ? (opts.requestedIsSystem ?? false) : false;
  const origin: ScriptOrigin = opts.provenance?.origin ?? opts.origin ?? (isSystem ? 'system' : 'human');

  // Clamped at the chokepoint for the same reason `isSystem` is (#5129): both
  // intakes — POST /scripts and the bundle importer — go through here, so
  // neither can persist an acknowledgement for a pattern the content does not
  // contain, whatever it asked for. The route re-runs the same resolution to
  // decide the 400 and the audit entry; this is the write-side guard.
  const acknowledgement = resolveScriptSecurityAcknowledgement({
    content: input.content,
    submitted: input.acknowledgedSecurityPatterns,
  });

  // The row and its v1 version are one unit of work: a create that left no
  // version behind would make headScriptVersion() null for a live script, and
  // script_versions is append-only so it could not be repaired afterwards.
  //
  // `version: 0` is transient — cutScriptVersion locks the row, moves it to 1,
  // and snapshots it. Nothing outside this transaction ever sees 0.
  const acknowledgedBy = opts.securityAcknowledgedBy ?? auth.user.id;
  const handle: ScriptVersionExecutor = opts.tx ?? db;
  return handle.transaction(async (tx) => {
  const [script] = await tx
    .insert(scripts)
    .values({
      orgId: isSystem && !scope.orgId ? null : scope.orgId,
      partnerId: scope.partnerId,
      name: input.name,
      description: input.description ?? undefined,
      category: input.category ?? undefined,
      osTypes: input.osTypes,
      language: input.language,
      content: input.content,
      parameters: input.parameters,
      timeoutSeconds: input.timeoutSeconds,
      runAs: input.runAs,
      isSystem,
      version: 0,
      // The RECORD's birth (spec §4.1); the version row below carries the same
      // origin plus the review evidence, when there is any.
      origin,
      originProposalId: opts.provenance?.proposalId ?? null,
      exitCodeSeverityMapping: input.exitCodeSeverityMapping ?? null,
      acknowledgedSecurityPatterns: acknowledgement.acknowledged,
      // Only stamp attribution when something was actually acknowledged; an
      // ordinary script with no risky pattern must not look risk-approved.
      securityAcknowledgedBy: acknowledgement.acknowledged.length > 0 ? acknowledgedBy : null,
      securityAcknowledgedAt: acknowledgement.acknowledged.length > 0 ? new Date() : null,
      createdBy: auth.user.id
    })
    .returning();

    if (!script) {
      throw new Error('Script insert returned no row');
    }

    const cut = await cutScriptVersion(tx, {
      scriptId: script.id,
      provenance: opts.provenance ?? {
        origin,
        changelog: 'Initial version',
        createdBy: auth.user.id
      }
    });

    return { ...script, version: cut.version, headVersionId: cut.id };
  });
}

// ---------------------------------------------------------------------------
// Edit and delete (#7947). The row routes (`PUT /scripts/:id`,
// `DELETE /scripts/:id`) and `POST /scripts/bulk` share these, so a guard
// cannot drift between one script and many.
// ---------------------------------------------------------------------------

export type ScriptRow = typeof scripts.$inferSelect;

type ScriptReadAuth = Pick<AuthContext, 'canAccessOrg'>;
type ScriptGuardAuth = Pick<AuthContext, 'scope' | 'partnerId' | 'partnerOrgAccess' | 'canAccessOrg'>;

/**
 * Why a write to one script is refused. `code` is the bulk skip code;
 * `status` and `error` are what the row route answers, unchanged.
 */
export interface ScriptWriteRefusal {
  code: ScriptBulkCode;
  status: 403 | 404 | 409;
  error: string;
  activeExecutions?: number;
}

const SCRIPT_NOT_FOUND: ScriptWriteRefusal = { code: 'NOT_FOUND', status: 404, error: 'Script not found' };

/**
 * Reads a script under the caller's RLS context plus the app-layer org check.
 * A system script is readable by everyone; an org script the caller cannot
 * reach reads as missing. Soft-deleted rows read as missing unless
 * `includeDeleted` (the bulk delete, so a re-run can answer `unchanged`).
 */
export async function getScriptWithOrgCheck(
  scriptId: string,
  auth: ScriptReadAuth,
  opts: { includeDeleted?: boolean } = {}
): Promise<ScriptRow | null> {
  const [script] = await db
    .select()
    .from(scripts)
    .where(opts.includeDeleted ? eq(scripts.id, scriptId) : and(eq(scripts.id, scriptId), isNull(scripts.deletedAt)))
    .limit(1);

  if (!script) {
    return null;
  }

  // System scripts are accessible to all
  if (script.isSystem) {
    return script;
  }

  // Check org access for non-system scripts
  if (script.orgId && !auth.canAccessOrg(script.orgId)) {
    return null;
  }

  return script;
}

/**
 * Shared guard for writes (PUT/DELETE) against an EXISTING partner-wide script
 * (org_id NULL, partner_id set). Returns the error to send, or null when the
 * write may proceed. One helper for both handlers so the rules can never drift
 * between them (#3262 review):
 * - System scope administers every partner's rows.
 * - Cross-partner: RLS normally makes another partner's row invisible (the
 *   read 404s first), but the app layer must not depend on row invisibility
 *   alone — enforce same-partner ownership here too, as 404 (not 403, which
 *   would leak that the script id exists).
 * - Org-scope users of the owning partner see it read-only.
 * - Within the partner, only a full-partner admin
 *   (canManagePartnerWidePolicies) may write — same reasoning as the create
 *   path: the script body runs as SYSTEM on every org under the partner.
 */
export function partnerWideScriptWriteError(
  script: { orgId: string | null; partnerId: string | null },
  auth: Pick<AuthContext, 'scope' | 'partnerId' | 'partnerOrgAccess'>
): { error: string; status: 403 | 404 } | null {
  if (script.orgId !== null || script.partnerId === null) {
    return null; // not partner-wide — org/system guards elsewhere apply
  }
  if (auth.scope === 'system') {
    return null;
  }
  if (script.partnerId !== auth.partnerId) {
    return { error: 'Script not found', status: 404 };
  }
  if (auth.scope === 'organization') {
    return { error: 'This script is shared across your organization and is read-only here', status: 403 };
  }
  if (!canManagePartnerWidePolicies(auth)) {
    return { error: PARTNER_WIDE_WRITE_DENIED_MESSAGE, status: 403 };
  }
  return null;
}

/**
 * The write guard of `PUT` and `DELETE /scripts/:id`, in their order: the
 * script must be readable (org check), a partner-wide script needs the
 * partner-wide capability, and a system script is read-only outside system
 * scope. Reads the script's CURRENT row, never a snapshot.
 */
export async function authorizeScriptWrite(
  scriptId: string,
  auth: ScriptGuardAuth,
  opts: { includeDeleted?: boolean } = {}
): Promise<{ script: ScriptRow } | { refusal: ScriptWriteRefusal }> {
  const script = await getScriptWithOrgCheck(scriptId, auth, opts);
  if (!script) {
    return { refusal: SCRIPT_NOT_FOUND };
  }

  // Partner-wide records belong to the MSP — ownership, read-only, and
  // capability rules live in partnerWideScriptWriteError (#3262). Someone who
  // cannot create a partner-wide script must not be able to edit or delete
  // one either.
  const partnerWideErr = partnerWideScriptWriteError(script, auth);
  if (partnerWideErr) {
    return {
      refusal: partnerWideErr.status === 404
        ? { ...SCRIPT_NOT_FOUND, error: partnerWideErr.error }
        : { code: 'PARTNER_WIDE_FORBIDDEN', status: 403, error: partnerWideErr.error },
    };
  }
  // Cannot edit or delete system scripts unless system scope
  if (script.isSystem && auth.scope !== 'system') {
    return { refusal: { code: 'SYSTEM_SCRIPT_READ_ONLY', status: 403, error: 'System scripts are read-only' } };
  }
  return { script };
}

/**
 * The write block of `PUT /scripts/:id`: applies `updates` and, when a field a
 * run consumes changed, cuts a new version AFTER the update so the version
 * snapshots the after-image. `updates` must never carry `version`
 * (cutScriptVersion owns it). Null when the UPDATE matched no row (RLS USING,
 * or a concurrent soft-delete).
 */
export async function applyScriptUpdate(
  scriptId: string,
  updates: Record<string, unknown>,
  opts: { versionChanged: boolean; actorUserId: string }
): Promise<(ScriptRow & { version: number }) | null> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(scripts)
      .set(updates)
      .where(eq(scripts.id, scriptId))
      .returning();

    if (!row) return null;

    const cut = opts.versionChanged
      ? await cutScriptVersion(tx, {
          scriptId,
          provenance: {
            origin: 'human',
            changelog: null,
            createdBy: opts.actorUserId
          }
        })
      : null;

    return { ...row, version: cut?.version ?? row.version };
  });
}

export type ScriptDeleteOutcome =
  | { outcome: 'deleted'; script: ScriptRow }
  | { outcome: 'already_deleted'; script: ScriptRow | null }
  | { refusal: ScriptWriteRefusal };

/**
 * Soft-deletes one script after the write guard and the active-execution
 * check. `already_deleted` is a script the caller may write that is already
 * gone: read with `includeDeleted`, or lost to a concurrent delete. The row
 * route answers it as 404 (as before); the bulk route as `unchanged`.
 */
export async function deleteScript(
  scriptId: string,
  auth: ScriptGuardAuth,
  opts: { includeDeleted?: boolean } = {}
): Promise<ScriptDeleteOutcome> {
  const guard = await authorizeScriptWrite(scriptId, auth, opts);
  if ('refusal' in guard) return guard;
  const { script } = guard;
  if (script.deletedAt) {
    return { outcome: 'already_deleted', script };
  }

  // Check for active executions
  const activeStatuses = ['pending', 'queued', 'running'] as const;
  const [active] = await db
    .select({ count: sql<number>`count(*)` })
    .from(scriptExecutions)
    .where(
      and(
        eq(scriptExecutions.scriptId, scriptId),
        inArray(scriptExecutions.status, [...activeStatuses])
      )
    );
  const activeCount = Number(active?.count ?? 0);
  if (activeCount > 0) {
    return {
      refusal: {
        code: 'ACTIVE_EXECUTIONS',
        status: 409,
        error: 'Cannot delete script with active executions',
        activeExecutions: activeCount,
      },
    };
  }

  // Soft delete: a hard `DELETE` throws an FK violation once the script has
  // any execution history (script_executions / batches reference it), so we
  // stamp deletedAt instead. Script listing/lookup paths filter
  // `deletedAt IS NULL` to hide it; execution-history joins intentionally do
  // not, so past runs still show the script name. The `isNull` guard in the
  // WHERE makes a concurrent re-delete a genuine no-op the row-count catches.
  const [deleted] = await db
    .update(scripts)
    .set({ deletedAt: new Date() })
    .where(and(eq(scripts.id, scriptId), isNull(scripts.deletedAt)))
    .returning({ id: scripts.id });

  if (!deleted) {
    return { outcome: 'already_deleted', script: null };
  }
  return { outcome: 'deleted', script };
}

export type ScriptCategoryOutcome =
  | { outcome: 'updated'; script: ScriptRow & { version: number } }
  | { outcome: 'unchanged'; script: ScriptRow }
  | { refusal: ScriptWriteRefusal };

/**
 * `PUT /scripts/:id { category }` for one script of a bulk request: the same
 * write guard and write block. A category is not part of what a run consumes,
 * so no version is cut. A script already in `category` is `unchanged` and is
 * not written.
 */
export async function setScriptCategory(
  scriptId: string,
  auth: ScriptGuardAuth,
  category: string,
  actorUserId: string
): Promise<ScriptCategoryOutcome> {
  const guard = await authorizeScriptWrite(scriptId, auth);
  if ('refusal' in guard) return guard;
  if (guard.script.category === category) {
    return { outcome: 'unchanged', script: guard.script };
  }
  const updated = await applyScriptUpdate(
    scriptId,
    { category, updatedAt: new Date() },
    { versionChanged: false, actorUserId }
  );
  if (!updated) {
    return { refusal: SCRIPT_NOT_FOUND };
  }
  return { outcome: 'updated', script: updated };
}
