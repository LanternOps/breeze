/**
 * POST /software-inventory/bulk and POST /software-inventory/query/targets
 * (#7947 W1): Approve, Deny or Clear many software titles in one request, and
 * the "all matching" resolution behind "select all N".
 *
 * Request-level checks run in the row actions' order, each answered before
 * anything is written: the row action's permission (devices.write) and MFA,
 * the site-ceiling gate, one resolved organization (`?orgId=`) that is not a
 * Breeze-managed one, then the body (schema and the 1,000-title cap). After
 * that the answer is 200 with one outcome per title, except a placement
 * refusal (the list would govern no device), which refuses the whole request
 * with nothing written, as the row action does, and a question of a Deny
 * (services/softwareInventoryDenial.ts), which asks once for all its titles. A
 * Deny skips a title that another rule requires or that Breeze installs. An Approve that is refused so
 * still takes the denied titles off the Default Blocklist (#14797): then the
 * titles that were not on it are skipped, and `approval` counts both kinds.
 *
 * Software titles are one locked write for the batch (one row per default
 * list), not one transaction per title: services/softwareInventoryDefaultLists.ts.
 */
import type { Context, Hono, MiddlewareHandler } from 'hono';
import {
  softwareInventoryBulkSchema,
  softwareInventoryTargetsSchema,
  titleKeyIdentity,
} from '@breeze/shared/validators';
import type {
  BulkItemsResult,
  SoftwareTitleApprovalCounts, SoftwareTitleStillCovered,
  SoftwareTitleApproveSkipCode,
  SoftwareTitleBulkCode,
  SoftwareTitleDenySkipCode,
  SoftwareTitleKey,
} from '@breeze/shared/types';
import { randomUUID } from 'node:crypto';
import { formatZodError } from '../lib/validation';
import { requireMfa, type AuthContext } from '../middleware/auth';
import type { RouteAuditInput } from '../services/auditEvents';
import type { UserPermissions } from '../services/permissions';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from '../services/siteCeilingAccess';
import { writeInventoryDefaultLists } from '../services/softwareInventoryPolicy';
import { findInventoryTitlesInOrg, resolveSoftwareTitleTargets } from '../services/softwareInventoryTargets';

export type SoftwareTitleBulkResult = BulkItemsResult<SoftwareTitleKey, SoftwareTitleBulkCode | SoftwareTitleApproveSkipCode | SoftwareTitleDenySkipCode>;

type BulkRouteDeps = {
  requireRead: MiddlewareHandler;
  requireWrite: MiddlewareHandler;
  resolveInventoryWriteOrg: (c: Context, auth: AuthContext) => Promise<{ orgId: string } | Response>;
  routeAudit: (c: Context) => (event: RouteAuditInput) => void;
};

async function readJsonBody(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return undefined;
  }
}

/** Registers the two routes on the Software Inventory router (its auth and scope middleware apply). */
export function registerSoftwareInventoryBulkRoutes(routes: Hono, deps: BulkRouteDeps): void {
  routes.post('/bulk', deps.requireWrite, requireMfa(), async (c) => {
    const auth = c.get('auth') as AuthContext;
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const org = await deps.resolveInventoryWriteOrg(c, auth);
    if (org instanceof Response) return org;

    const parsed = softwareInventoryBulkSchema.safeParse(await readJsonBody(c));
    if (!parsed.success) return c.json(formatZodError(parsed.error), 400);
    const { action } = parsed.data;

    // One entry per distinct title, in request order (Zoom / zoom, vendor
    // null / "" are one title).
    const requested: SoftwareTitleKey[] = [];
    const seen = new Set<string>();
    for (const title of parsed.data.titles) {
      const identity = titleKeyIdentity(title);
      if (seen.has(identity)) continue;
      seen.add(identity);
      requested.push(title);
    }

    // Each title is read again in this organization's inventory under RLS:
    // one it does not hold (missing, or another organization's) is NOT_FOUND
    // and writes nothing. The rule records the name and vendor as a device
    // reported them.
    const inInventory = await findInventoryTitlesInOrg(org.orgId, requested);
    const batchId = randomUUID();
    const toWrite = requested
      .map((title) => inInventory.get(titleKeyIdentity(title)))
      .filter((title): title is SoftwareTitleKey => title !== undefined);

    let writeResults = new Map<string, { outcome: 'succeeded' | 'unchanged' | 'skipped'; code?: SoftwareTitleBulkCode | SoftwareTitleApproveSkipCode | SoftwareTitleDenySkipCode }>();
    const extra: Record<string, unknown> = {};
    if (toWrite.length > 0) {
      const outcome = await writeInventoryDefaultLists({
        auth,
        orgId: org.orgId,
        action,
        titles: toWrite,
        actorUserId: auth.user?.id ?? null,
        audit: deps.routeAudit(c),
        batchId,
        confirm: parsed.data.confirm,
      });
      if ('refusal' in outcome) return c.json(outcome.refusal.body, outcome.refusal.status);
      writeResults = new Map(outcome.results.map((r) => [
        titleKeyIdentity(r.title),
        r.code ? { outcome: r.outcome, code: r.code } : { outcome: r.outcome },
      ]));
      const writtenTo = outcome.target ?? outcome.blocklist;
      if (writtenTo) extra.policyId = writtenTo.id;
      if (action === 'approve') {
        const changed = outcome.results.filter((r) => r.outcome === 'succeeded');
        const takenOffBlocklist = changed.filter((r) => r.code === 'TAKEN_OFF_BLOCKLIST').length;
        extra.approval = { allowed: changed.length - takenOffBlocklist, takenOffBlocklist } satisfies SoftwareTitleApprovalCounts;
        const stillCovered = outcome.results.flatMap((r): SoftwareTitleStillCovered[] => (
          r.stillCoveredBy ? [{ title: r.title, rules: r.stillCoveredBy }] : []));
        if (stillCovered.length > 0) extra.stillCovered = stillCovered;
        Object.assign(extra, outcome.facts);
      }
      if (outcome.overrides.length > 0) extra.overrides = outcome.overrides;
      if (outcome.uninstallsCancelled > 0) extra.uninstallsCancelled = outcome.uninstallsCancelled;
    }

    const result: SoftwareTitleBulkResult = {
      batchId, total: requested.length, succeeded: 0, unchanged: 0, skipped: 0, failed: 0, skippedReasons: {}, results: [],
    };
    for (const title of requested) {
      const written = writeResults.get(titleKeyIdentity(title));
      if (!written) {
        // Not in this organization's inventory; or (never expected) a title
        // the write did not report, which must not read as success.
        if (inInventory.has(titleKeyIdentity(title))) {
          console.error('[softwareInventoryBulk] a title sent to the write came back without an outcome', { batchId, orgId: org.orgId, action });
          result.failed += 1;
          result.results.push({ id: title, outcome: 'failed' });
        } else {
          result.skipped += 1;
          result.skippedReasons.NOT_FOUND = (result.skippedReasons.NOT_FOUND ?? 0) + 1;
          result.results.push({ id: title, outcome: 'skipped', code: 'NOT_FOUND' });
        }
        continue;
      }
      result[written.outcome] += 1;
      if (written.outcome === 'skipped' && written.code) {
        result.skippedReasons[written.code] = (result.skippedReasons[written.code] ?? 0) + 1;
      }
      result.results.push({ id: title, ...written });
    }
    return c.json({ ...result, ...extra });
  });

  routes.post('/query/targets', deps.requireRead, async (c) => {
    const auth = c.get('auth') as AuthContext;
    const perms = c.get('permissions') as UserPermissions | undefined;
    const parsed = softwareInventoryTargetsSchema.safeParse(await readJsonBody(c));
    if (!parsed.success) return c.json(formatZodError(parsed.error), 400);
    const resolution = await resolveSoftwareTitleTargets({ auth, perms, ...parsed.data });
    if ('error' in resolution) return c.json({ error: resolution.error }, resolution.status);
    return c.json(resolution);
  });
}
