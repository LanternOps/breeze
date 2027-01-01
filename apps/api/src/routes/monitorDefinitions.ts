import { keepReadablePolicies } from '../services/configPolicyReadable';
import { Hono } from 'hono';
import { policyAwareMonitorEventLogWarnings } from '../services/monitorEventLogWarnings';
import { monitorConversionRoutes } from './monitorDefinitions.conversion';
import { registerMonitorDefinitionBulkRoutes } from './monitorDefinitionsBulk';
import { z } from 'zod';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { zValidator } from '../lib/validation';
import { db } from '../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configurationPolicies,
  devices,
  deviceGroupMemberships,
  deviceGroups,
  configPolicyMonitors,
  sites,
} from '../db/schema';
import { authMiddleware, requireMfa, requirePermission, requireScope } from '../middleware/auth';
import { PERMISSIONS } from '../services/permissions';
import { writeRouteAudit } from '../services/auditEvents';
import { evaluateConditions } from '../services/alertConditions';
import { pgErrorCode, pgErrorConstraint } from '../utils/pgErrors';
import {
  createMonitorDefinition,
  deleteMonitorDefinition,
  getMonitorDefinition,
  listMonitorDefinitions,
  MonitorHasDependentsError,
  MonitorNotFoundError,
  MonitorOwnershipError,
  MonitorValidationError,
  updateMonitorDefinition,
} from '../services/monitors/monitorService';
import { buildCompiledCondition } from '../services/monitors/monitorCompiler';
import { MONITOR_KIND_SPECS } from '../services/monitors/kinds';
import { resolveMonitorsForDevices } from '../services/monitors/monitorBatchResolver';
import { readMonitorCoverage } from '../services/monitors/monitorCoverage';
import {
  monitorsLinkSettings,
  readMonitorsLink,
  shouldRemoveEmptiedLink,
} from '../services/monitors/monitorAttachments';
import { isMonitorAttachableToPolicy } from '../services/monitors/monitorAttachability';
import { canManagePartnerWidePolicies, PARTNER_WIDE_WRITE_DENIED_MESSAGE } from '../services/partnerWideAccess';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from '../services/siteCeilingAccess';
import { convertRuleToMonitor } from '../services/monitors/ruleConversionService';
import { conversionErrorResponse } from './monitorConversionErrors';
import { ConfigPolicyCodeAuthoringError } from '../services/configPolicyCodeAuthoring';
import {
  listMonitorDeviceActivity,
  listMonitorEpisodes,
} from '../services/monitors/episodeQueries';
import { resetMonitorEscalation } from '../services/monitors/episodeReset';
import { getDeviceWithOrgAndSiteCheck, SITE_ACCESS_DENIED } from './devices/helpers';
import {
  addFeatureLink,
  assignPolicy,
  authorizeAssignmentTarget,
  createConfigPolicy,
  getConfigPolicy,
  removeFeatureLink,
  updateFeatureLink,
  validateAssignmentTarget,
} from '../services/configurationPolicy';
import {
  createMonitorDefinitionSchema,
  updateMonitorDefinitionSchema,
  monitorKindSchema,
} from '@breeze/shared';

/**
 * /monitor-definitions (#5287 W02).
 *
 * A monitor definition is authored here and COMPILED into the alert template /
 * alert rule / automation rows the sweep already executes; those rows are not
 * addressable through this API on purpose. Deployment is through configuration
 * policies, so every attachment route below goes through the policy service
 * rather than writing config_policy_monitors directly — that keeps the
 * ownership-compatibility trigger and the feature-link lifecycle in one place.
 */
export const monitorDefinitionRoutes = new Hono();

// Every route needs an auth context: requireScope/requirePermission read
// c.get('auth') and 401 without it. Guarded by monitorDefinitions.authGate.test.ts.
monitorDefinitionRoutes.use('*', authMiddleware);

const requireAlertRead = requirePermission(PERMISSIONS.ALERTS_READ.resource, PERMISSIONS.ALERTS_READ.action);
const requireAlertWrite = requirePermission(PERMISSIONS.ALERTS_WRITE.resource, PERMISSIONS.ALERTS_WRITE.action);

function errorResponse(error: unknown): { body: Record<string, unknown>; status: 400 | 403 | 404 | 409 } | null {
  if (error instanceof MonitorOwnershipError) {
    return { body: { error: error.message, ...(error.code ? { code: error.code } : {}) }, status: 403 };
  }
  // Responses that run a script, a command or an install: the automation rule
  // (services/configPolicyCodeAuthoring.ts), answered as the automation routes answer it.
  if (error instanceof ConfigPolicyCodeAuthoringError) return { body: error.body, status: error.status };
  if (error instanceof MonitorNotFoundError) return { body: { error: 'Monitor not found' }, status: 404 };
  if (error instanceof MonitorValidationError) {
    return { body: { error: 'INVALID_MONITOR', details: error.message }, status: 400 };
  }
  if (error instanceof MonitorHasDependentsError) {
    // #6509 — a clean, non-leaking 409 in place of the raw postgres FK
    // constraint-violation text this used to fall through and surface as a 500.
    // This is expected to be unreachable in the ordinary case (the known
    // alerts.rule_id cascade is fixed at the DB level, migration
    // 2026-10-25-130200) — it's a belt-and-braces map for any other/future FK
    // the cascade hits, so the message stays generic rather than naming the
    // specific (now-fixed) alerts case.
    return {
      body: {
        error: 'MONITOR_HAS_DEPENDENTS',
        details: 'This monitor still has rows referencing it that cannot be automatically cleared. Try again or contact support.',
      },
      status: 409,
    };
  }
  return null;
}

const listQuerySchema = z.object({
  kind: monitorKindSchema.optional(),
  enabled: z.enum(['true', 'false']).optional(),
  // One organization: its own monitors plus the partner's monitors for all of them.
  orgId: z.string().guid().optional(),
});

// Ids in the path (and a deviceId query) reach uuid columns, so a value of another shape is a 400 here.
const pathId = z.string().guid();
const idParam = z.object({ id: pathId });

// GET /monitors
monitorDefinitionRoutes.get(
  '/',
  requireScope('organization', 'partner', 'system'),
  requireAlertRead,
  zValidator('query', listQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const { kind, enabled, orgId } = c.req.valid('query');
    if (orgId && !auth.canAccessOrg(orgId)) {
      return c.json({ error: 'Access to this organization denied' }, 403);
    }
    const rows = await listMonitorDefinitions(auth, {
      kind,
      orgId,
      enabled: enabled === undefined ? undefined : enabled === 'true',
    });
    if (rows.length === 0) return c.json({ data: [] });

    const counts = await db
      .select({
        monitorId: configPolicyMonitors.monitorId,
        count: sql<number>`count(*)::int`,
      })
      .from(configPolicyMonitors)
      .where(inArray(configPolicyMonitors.monitorId, rows.map((r) => r.id)))
      .groupBy(configPolicyMonitors.monitorId);
    const countByMonitor = new Map(counts.map((r) => [r.monitorId, r.count]));

    return c.json({
      data: rows.map((row) => ({ ...row, attachmentCount: countByMonitor.get(row.id) ?? 0 })),
    });
  },
);

// GET /monitors/kinds — the editor renders its condition fields from this.
// Declared BEFORE /:id so 'kinds' is never read as an id.
monitorDefinitionRoutes.get('/kinds', requireScope('organization', 'partner', 'system'), requireAlertRead, (c) =>
  c.json({
    data: Object.values(MONITOR_KIND_SPECS).map((spec) => ({
      kind: spec.kind,
      overridableKeys: spec.overridableKeys,
      defaultSeverity: spec.defaultSeverity,
      agentDelivered: spec.agentDelivered,
      titleTemplate: spec.titleTemplate,
      messageTemplate: spec.messageTemplate,
    })),
  }),
);

const coverageQuerySchema = z.object({
  orgId: z.string().guid().optional(),
  siteId: z.string().guid().optional(),
  monitors: z.enum(['all', 'recommended']).default('all'),
});

// GET /monitors/coverage — for each organization of the caller that has a device they see: is a
// monitor in force there? Only yes, no or unknown. Declared BEFORE /:id, like /kinds.
monitorDefinitionRoutes.get(
  '/coverage',
  requireScope('organization', 'partner', 'system'),
  requireAlertRead,
  zValidator('query', coverageQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const { orgId, siteId, monitors } = c.req.valid('query');
    if (orgId && !auth.canAccessOrg(orgId)) {
      return c.json({ error: 'Access to this organization denied' }, 403);
    }
    return c.json({ data: await readMonitorCoverage(auth, { orgId, siteId, recommendedOnly: monitors === 'recommended' }) });
  },
);

/**
 * Advisory save-time warnings (#8174): an event_log rule on Information- or
 * Warning-level Application events from a provider the agent does not collect
 * at those levels can never fully match. Computed from the saved row so a
 * partial PATCH (no kind/condition in the body) is still checked. Omitted when
 * empty so the response shape is unchanged for every other monitor.
 */
async function collectionWarnings(row: { kind: unknown; condition: unknown; autoResolveConditions?: unknown; orgId: string | null; partnerId: string | null }): Promise<{ warnings?: string[] }> {
  const warnings = await policyAwareMonitorEventLogWarnings(row);
  return warnings.length > 0 ? { warnings } : {};
}

// POST /monitors
monitorDefinitionRoutes.post(
  '/',
  requireScope('organization', 'partner', 'system'),
  requireAlertWrite,
  requireMfa(),
  zValidator('json', createMonitorDefinitionSchema),
  async (c) => {
    const auth = c.get('auth');
    // A monitor's responses compile verbatim into a managed automation that
    // runs as SYSTEM on every device an attaching org-wide policy reaches —
    // the same governance capability as every other org-wide config object,
    // even though monitorService itself carries no site axis to narrow it.
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    // The web client carries the selected org as an ambient `?orgId=` query,
    // not in the body. Partner tokens have auth.orgId === null, so without
    // this fallback every "This organization only" create 403s (cf. #808).
    const body = c.req.valid('json');
    const queryOrgId = z.string().uuid().safeParse(c.req.query('orgId'));
    const input =
      body.orgId || !queryOrgId.success || body.ownerScope === 'partner'
        ? body
        : { ...body, orgId: queryOrgId.data };
    try {
      const created = await createMonitorDefinition(input, auth);
      writeRouteAudit(c, {
        orgId: created.orgId ?? undefined,
        action: 'monitor.create',
        resourceType: 'monitor_definition',
        resourceId: created.id,
        resourceName: created.name,
        details: { kind: created.kind, partnerWide: created.orgId === null },
      });
      return c.json({ data: created, ...await collectionWarnings(created) }, 201);
    } catch (error) {
      const mapped = errorResponse(error);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw error;
    }
  },
);

// Literal conversion resource must be registered before parameterized ids.
monitorDefinitionRoutes.route('/conversion', monitorConversionRoutes);

// POST /monitor-definitions/bulk (#7947): enable, disable or delete many.
// Literal path, registered before the parameterized ids.
registerMonitorDefinitionBulkRoutes(monitorDefinitionRoutes);

// GET /monitors/:id
monitorDefinitionRoutes.get('/:id', requireScope('organization', 'partner', 'system'), requireAlertRead, zValidator('param', idParam), async (c) => {
  const auth = c.get('auth');
  const monitor = await getMonitorDefinition(c.req.param('id')!, auth);
  if (!monitor) return c.json({ error: 'Monitor not found' }, 404);

  const attachmentRows = await db
    .select({
      id: configPolicyMonitors.id,
      configPolicyId: configPolicyFeatureLinks.configPolicyId,
      policyOrgId: configurationPolicies.orgId,
      policyName: configurationPolicies.name,
      enabled: configPolicyMonitors.enabled,
      overrides: configPolicyMonitors.overrides,
    })
    .from(configPolicyMonitors)
    .innerJoin(
      configPolicyFeatureLinks,
      eq(configPolicyFeatureLinks.id, configPolicyMonitors.featureLinkId),
    )
    .innerJoin(
      configurationPolicies,
      eq(configurationPolicies.id, configPolicyFeatureLinks.configPolicyId),
    )
    .where(eq(configPolicyMonitors.monitorId, monitor.id));
  // RLS shows every MSP-managed policy of the partner; name only the ones the
  // caller may read (W03a). A partner-wide monitor is often attached to
  // customer-specific MSP-managed policies.
  const attachments = (await keepReadablePolicies(auth, attachmentRows, (a) => ({ id: a.configPolicyId, orgId: a.policyOrgId })))
    .map(({ policyOrgId: _policyOrgId, ...attachment }) => attachment);

  // Same display-safe projection as the response/action fields on `monitor`
  // itself: a policy-attachment override can carry the same MSP-authored
  // action payload, so an org-scope caller viewing a partner-wide monitor
  // gets the attachment's shape without its contents.
  const visibleAttachments =
    monitor.orgId === null && auth.scope === 'organization'
      ? attachments.map((a) => ({ ...a, overrides: {} }))
      : attachments;

  return c.json({
    data: {
      ...monitor,
      attachments: visibleAttachments,
      compiled: {
        alertTemplateId: monitor.compiledAlertTemplateId,
        alertRuleId: monitor.compiledAlertRuleId,
        automationId: monitor.compiledAutomationId,
      },
    },
  });
});

// PATCH /monitors/:id
monitorDefinitionRoutes.patch(
  '/:id',
  requireScope('organization', 'partner', 'system'),
  requireAlertWrite,
  requireMfa(),
  zValidator('param', idParam),
  zValidator('json', updateMonitorDefinitionSchema),
  async (c) => {
    const auth = c.get('auth');
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    try {
      const updated = await updateMonitorDefinition(c.req.param('id')!, c.req.valid('json'), auth);
      writeRouteAudit(c, {
        orgId: updated.orgId ?? undefined,
        action: 'monitor.update',
        resourceType: 'monitor_definition',
        resourceId: updated.id,
        resourceName: updated.name,
      });
      return c.json({ data: updated, ...await collectionWarnings(updated) });
    } catch (error) {
      const mapped = errorResponse(error);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw error;
    }
  },
);

// DELETE /monitors/:id
monitorDefinitionRoutes.delete(
  '/:id',
  requireScope('organization', 'partner', 'system'),
  requireAlertWrite,
  requireMfa(),
  zValidator('param', idParam),
  async (c) => {
    const auth = c.get('auth');
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const id = c.req.param('id')!;
    try {
      const existing = await getMonitorDefinition(id, auth);
      await deleteMonitorDefinition(id, auth);
      writeRouteAudit(c, {
        orgId: existing?.orgId ?? undefined,
        action: 'monitor.delete',
        resourceType: 'monitor_definition',
        resourceId: id,
        resourceName: existing?.name,
      });
      return c.body(null, 204);
    } catch (error) {
      const mapped = errorResponse(error);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw error;
    }
  },
);

const attachSchema = z.union([
  z.object({
    configPolicyId: z.string().uuid(),
    enabled: z.boolean().optional(),
    overrides: z.record(z.string(), z.unknown()).nullable().optional(),
  }),
  z.object({
    createPolicyFor: z.discriminatedUnion('level', [
      z.object({
        level: z.enum(['organization', 'site', 'device_group']),
        targetId: z.string().uuid(),
        name: z.string().min(1).max(255).optional(),
      }),
      // All organizations. The target is always the partner that owns the monitor, never one from the request.
      z.object({ level: z.literal('partner'), name: z.string().min(1).max(255).optional() }),
    ]),
    enabled: z.boolean().optional(),
    overrides: z.record(z.string(), z.unknown()).nullable().optional(),
  }),
]);

/** The organization of an assignment target; null for the partner and for a device group of the partner. */
async function organizationOfTarget(
  level: 'partner' | 'organization' | 'site' | 'device_group',
  targetId: string,
): Promise<string | null> {
  if (level === 'partner') return null;
  if (level === 'organization') return targetId;
  const table = level === 'site' ? sites : deviceGroups;
  const [target] = await db.select({ orgId: table.orgId }).from(table).where(eq(table.id, targetId)).limit(1);
  return target?.orgId ?? null;
}

// POST /monitors/:id/attachments
monitorDefinitionRoutes.post(
  '/:id/attachments',
  requireScope('organization', 'partner', 'system'),
  requireAlertWrite,
  requireMfa(),
  zValidator('param', idParam),
  zValidator('json', attachSchema),
  async (c) => {
    const auth = c.get('auth');
    // Attaching (including the createPolicyFor branch, which additionally
    // gets its own site-scoped refusal below) changes what every device the
    // policy reaches runs — same capability as every other org-wide
    // governance write, so it takes the same check.
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const monitor = await getMonitorDefinition(c.req.param('id')!, auth);
    if (!monitor) return c.json({ error: 'Monitor not found' }, 404);
    const body = c.req.valid('json');

    // "Deploy this monitor to X" with no policy in hand creates a policy,
    // assigns it and attaches the monitor. Those three writes run inside ONE
    // db.transaction so a failure in the second or third does not strand a
    // committed, empty, unassigned policy that nothing will ever clean up (and
    // that a client retry would duplicate).
    const creatingPolicy = !('configPolicyId' in body);
    let configPolicyId: string;
    if ('configPolicyId' in body) {
      const policy = await getConfigPolicy(body.configPolicyId, auth);
      if (!policy) return c.json({ error: 'Configuration policy not found' }, 404);
      // Attaching a monitor to a PARTNER-WIDE policy changes what every org
      // under that partner runs, so it takes the same capability every other
      // partner-wide config write takes (CLAUDE.md "Partner-Wide First" step 2).
      // `policyAccessCondition` admits any partner-scoped caller to these rows
      // and RLS only matches the partner id — the org_access subdivision is
      // app-layer only, which is exactly why this check cannot be skipped.
      if (policy.orgId === null && !canManagePartnerWidePolicies(auth)) {
        return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
      }
      configPolicyId = body.configPolicyId;
    } else {
      // A partner-wide monitor therefore never lands under an org-owned policy,
      // which the compatibility check below would refuse anyway.
      const owner = monitor.orgId
        ? ({ orgId: monitor.orgId } as const)
        : ({ partnerId: monitor.partnerId as string } as const);

      // Creating a PARTNER-WIDE policy here is the same privileged act as
      // creating one through /configuration-policies, and takes the same gate.
      // Partner-wide MONITORS are deliberately readable by any caller carrying
      // a partnerId (monitorService's read branch), so without this an ordinary
      // org technician could reach this branch off a monitor they can merely
      // see.
      if (owner.partnerId && !canManagePartnerWidePolicies(auth)) {
        return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
      }

      const { level } = body.createPolicyFor;
      if (level === 'partner' && !owner.partnerId) {
        return c.json({ error: 'A monitor of one organization cannot be deployed to all organizations' }, 400);
      }
      const targetId = body.createPolicyFor.level === 'partner' ? owner.partnerId as string : body.createPolicyFor.targetId;

      // The assignment target is client-supplied: validate it against the
      // policy's own ownership axis and against the caller's site allowlist,
      // exactly as POST /configuration-policies/:id/assignments does. Without
      // this the route accepts a dangling or out-of-scope target silently.
      const targetValidation = await validateAssignmentTarget(
        { orgId: owner.orgId ?? null, partnerId: owner.partnerId ?? null },
        level,
        targetId,
      );
      if (!targetValidation.valid) {
        return c.json({ error: targetValidation.error }, 403);
      }
      const siteAuth = await authorizeAssignmentTarget(
        auth,
        level,
        targetId,
      );
      if (!siteAuth.valid) {
        return c.json({ error: siteAuth.error }, 403);
      }

      const created = await db.transaction(async () => {
        const policy = await createConfigPolicy(
          owner,
          { name: body.createPolicyFor.name ?? `Monitor: ${monitor.name}` },
          auth.user.id,
        );
        if (!policy) throw new Error('Failed to create configuration policy');
        await assignPolicy(policy.id, level, targetId, 0, auth.user.id);
        return policy;
      });
      configPolicyId = created.id;

      // The entries POST /configuration-policies and its assignments route
      // write (#15859). The assignment's entry names the organization that the
      // policy now reaches, also when the policy itself belongs to the partner.
      const policyEntry = {
        resourceType: 'configuration_policy',
        resourceId: created.id,
        resourceName: created.name,
      };
      writeRouteAudit(c, {
        ...policyEntry,
        orgId: created.orgId,
        action: 'config_policy.create',
        details: {
          ...(created.orgId ? {} : { ownerScope: 'partner', partnerId: created.partnerId }),
          parentPolicyId: created.parentPolicyId ?? null,
          monitorId: monitor.id,
        },
      });
      writeRouteAudit(c, {
        ...policyEntry,
        orgId: created.orgId ?? await organizationOfTarget(level, targetId),
        action: 'config_policy.assign',
        details: { level, targetId, priority: 0 },
      });
    }

    const { linkId, items, inheritance } = await readMonitorsLink(configPolicyId);
    if (items.some((i) => i.monitorId === monitor.id)) {
      return c.json({ error: 'Monitor already attached to this policy' }, 409);
    }
    const nextItems = [
      ...items,
      {
        monitorId: monitor.id,
        enabled: body.enabled ?? true,
        overrides: body.overrides ?? null,
        sortOrder: items.length,
      },
    ];

    // Ownership compatibility is checked HERE, before the write, not by
    // catching the database's own guard: that guard is a DEFERRABLE INITIALLY
    // DEFERRED constraint trigger, and the whole request already runs inside
    // one ambient transaction, so `addFeatureLink`'s db.transaction() is a
    // SAVEPOINT whose release never forces the deferred check. The 23514 would
    // land at the middleware's commit, long after this handler returned 201
    // (same class as #5580). The catch below is kept as a belt-and-braces map
    // for any path that does surface it synchronously.
    if (!(await isMonitorAttachableToPolicy(monitor.id, configPolicyId))) {
      // A policy created a few lines up for a monitor that then turns out not
      // to be attachable would be an orphan; `creatingPolicy` says the caller
      // never had a policy of their own here, so say so in the response rather
      // than leaving them guessing what the id refers to.
      return c.json({ error: 'MONITOR_NOT_ATTACHABLE', ...(creatingPolicy ? { configPolicyId } : {}) }, 400);
    }

    try {
      if (linkId) {
        await updateFeatureLink(linkId, { inlineSettings: monitorsLinkSettings(nextItems, inheritance) }, configPolicyId);
      } else {
        await addFeatureLink(configPolicyId, 'monitors', null, { items: nextItems });
      }
    } catch (error) {
      if (
        pgErrorCode(error) === '23514' &&
        pgErrorConstraint(error) === 'config_policy_monitors_compat'
      ) {
        return c.json({ error: 'MONITOR_NOT_ATTACHABLE' }, 400);
      }
      throw error;
    }

    writeRouteAudit(c, {
      orgId: monitor.orgId ?? undefined,
      action: 'monitor.attach',
      resourceType: 'monitor_definition',
      resourceId: monitor.id,
      resourceName: monitor.name,
      details: { configPolicyId },
    });

    return c.json({ data: { configPolicyId, monitorId: monitor.id } }, 201);
  },
);

// DELETE /monitors/:id/attachments/:attachmentId
monitorDefinitionRoutes.delete(
  '/:id/attachments/:attachmentId',
  requireScope('organization', 'partner', 'system'),
  requireAlertWrite,
  requireMfa(),
  zValidator('param', idParam.extend({ attachmentId: pathId })),
  async (c) => {
    const auth = c.get('auth');
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const monitor = await getMonitorDefinition(c.req.param('id')!, auth);
    if (!monitor) return c.json({ error: 'Monitor not found' }, 404);

    const [attachment] = await db
      .select({
        id: configPolicyMonitors.id,
        featureLinkId: configPolicyMonitors.featureLinkId,
        configPolicyId: configPolicyFeatureLinks.configPolicyId,
      })
      .from(configPolicyMonitors)
      .innerJoin(
        configPolicyFeatureLinks,
        eq(configPolicyFeatureLinks.id, configPolicyMonitors.featureLinkId),
      )
      .where(
        and(
          eq(configPolicyMonitors.id, c.req.param('attachmentId')!),
          eq(configPolicyMonitors.monitorId, monitor.id),
        ),
      )
      .limit(1);
    if (!attachment) return c.json({ error: 'Attachment not found' }, 404);

    const policy = await getConfigPolicy(attachment.configPolicyId, auth);
    if (!policy) return c.json({ error: 'Configuration policy not found' }, 404);
    // Detaching from a partner-wide policy removes the monitor from every org
    // under the partner — same capability as attaching (see the POST handler).
    if (policy.orgId === null && !canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }

    const { items, inheritance } = await readMonitorsLink(attachment.configPolicyId);
    const nextItems = items.filter((i) => i.monitorId !== monitor.id);
    if (shouldRemoveEmptiedLink(nextItems, inheritance)) {
      await removeFeatureLink(attachment.featureLinkId, attachment.configPolicyId);
    } else {
      await updateFeatureLink(
        attachment.featureLinkId,
        { inlineSettings: monitorsLinkSettings(nextItems, inheritance) },
        attachment.configPolicyId,
      );
    }

    writeRouteAudit(c, {
      orgId: monitor.orgId ?? undefined,
      action: 'monitor.detach',
      resourceType: 'monitor_definition',
      resourceId: monitor.id,
      resourceName: monitor.name,
      details: { configPolicyId: attachment.configPolicyId },
    });

    return c.body(null, 204);
  },
);

/** How many devices one answer of `GET /:id/devices` looks at. */
const MAX_DEVICE_CANDIDATES = 1000;

// GET /monitors/:id/devices — which devices this monitor actually resolves to.
// `hasMore`: there are more devices than were looked at. Not the same as a full
// answer, because a device that was looked at and is not covered is left out.
monitorDefinitionRoutes.get(
  '/:id/devices',
  requireScope('organization', 'partner', 'system'),
  requireAlertRead,
  zValidator('param', idParam),
  async (c) => {
    const auth = c.get('auth');
    const monitor = await getMonitorDefinition(c.req.param('id')!, auth);
    if (!monitor) return c.json({ error: 'Monitor not found' }, 404);

    // Candidates come from the assignments of the policies that attach this
    // monitor (plus any policy whose PARENT attaches it), then each candidate
    // is confirmed through the resolver so per-device overrides and a closer
    // `enabled: false` are reported exactly as the sweep will see them.
    const attachingPolicies = await db
      .select({ configPolicyId: configPolicyFeatureLinks.configPolicyId })
      .from(configPolicyMonitors)
      .innerJoin(
        configPolicyFeatureLinks,
        eq(configPolicyFeatureLinks.id, configPolicyMonitors.featureLinkId),
      )
      .where(eq(configPolicyMonitors.monitorId, monitor.id));
    if (attachingPolicies.length === 0) return c.json({ data: [], hasMore: false });

    const policyIds = [...new Set(attachingPolicies.map((p) => p.configPolicyId))];
    const children = await db
      .select({ id: configurationPolicies.id })
      .from(configurationPolicies)
      .where(inArray(configurationPolicies.parentPolicyId, policyIds));
    const allPolicyIds = [...new Set([...policyIds, ...children.map((ch) => ch.id)])];

    const assignments = await db
      .select({ level: configPolicyAssignments.level, targetId: configPolicyAssignments.targetId })
      .from(configPolicyAssignments)
      .where(inArray(configPolicyAssignments.configPolicyId, allPolicyIds));
    if (assignments.length === 0) return c.json({ data: [], hasMore: false });

    const byLevel = (level: string) =>
      assignments.filter((a) => a.level === level).map((a) => a.targetId);
    const orgTargets = [...byLevel('organization')];
    const siteTargets = [...byLevel('site')];
    const groupTargets = [...byLevel('device_group')];
    const deviceTargets = [...byLevel('device')];
    const partnerTargets = [...byLevel('partner')];

    const deviceConditions = [];
    if (orgTargets.length) deviceConditions.push(inArray(devices.orgId, orgTargets));
    if (siteTargets.length) deviceConditions.push(inArray(devices.siteId, siteTargets));
    if (deviceTargets.length) deviceConditions.push(inArray(devices.id, deviceTargets));
    if (groupTargets.length) {
      deviceConditions.push(
        sql`${devices.id} IN (SELECT ${deviceGroupMemberships.deviceId} FROM ${deviceGroupMemberships} WHERE ${inArray(deviceGroupMemberships.groupId, groupTargets)})`,
      );
    }
    if (partnerTargets.length) {
      // Partner-level assignment: every device in every org under that partner.
      deviceConditions.push(
        sql`${devices.orgId} IN (SELECT id FROM organizations WHERE partner_id IN (${sql.join(
          partnerTargets.map((id) => sql`${id}::uuid`),
          sql`, `,
        )}))`,
      );
    }
    if (deviceConditions.length === 0) return c.json({ data: [], hasMore: false });

    // Site axis: RLS does not defend it, so a site-restricted caller is narrowed
    // here, inside the query — filtering after the LIMIT would silently drop
    // in-scope devices. `undefined` = unrestricted; `[]` = no site at all.
    const allowedSiteIds = auth.allowedSiteIds;
    if (allowedSiteIds?.length === 0) return c.json({ data: [], hasMore: false });

    const found = await db
      .select({
        id: devices.id, hostname: devices.hostname, displayName: devices.displayName,
        orgId: devices.orgId,
      })
      .from(devices)
      .where(
        and(
          auth.orgCondition(devices.orgId),
          allowedSiteIds ? inArray(devices.siteId, allowedSiteIds) : undefined,
          sql`(${sql.join(deviceConditions, sql` OR `)})`,
        ),
      )
      // By the name that `deviceName` gives, so that two reads look at the same devices.
      .orderBy(sql`lower(coalesce(nullif(${devices.displayName}, ''), ${devices.hostname}))`, asc(devices.id))
      .limit(MAX_DEVICE_CANDIDATES + 1);
    const hasMore = found.length > MAX_DEVICE_CANDIDATES;
    const candidates = hasMore ? found.slice(0, MAX_DEVICE_CANDIDATES) : found;

    // #5290 — one indexed read of the operational state for the whole monitor,
    // merged onto the resolved devices below. A pair with no state row has
    // simply never been evaluated; it reports lastState 'unknown'.
    const activity = await listMonitorDeviceActivity(monitor.id, auth);
    const activityByDevice = new Map(activity.map((row) => [row.deviceId, row]));

    const resolutions = await resolveMonitorsForDevices(candidates.map((device) => device.id));
    const data: Array<Record<string, unknown>> = [];
    for (const device of candidates) {
      // A device that vanished between the candidate query above and here
      // (raced a delete) resolves as `device_missing`, not a fabricated
      // "zero monitors apply" — either way it drops out of this listing,
      // but the two must stay distinguishable at the resolver (#5677).
      const resolution = resolutions.get(device.id);
      const match =
        resolution?.kind === 'resolved'
          ? resolution.monitors.find((m) => m.monitorId === monitor.id)
          : undefined;
      if (!match) continue;
      const state = activityByDevice.get(device.id);
      data.push({
        deviceId: device.id,
        deviceName: device.displayName || device.hostname,
        orgId: device.orgId,
        enabled: match.enabled,
        overrides: match.overrides,
        sourcePolicyId: match.sourcePolicyId,
        sourceLevel: match.sourceLevel,
        lastState: state?.lastState ?? 'unknown',
        lastEvaluatedAt: state?.lastEvaluatedAt ?? null,
        currentEpisodeId: state?.currentEpisodeId ?? null,
        openSince: state?.openSince ?? null,
        episodesInWindow: state?.episodesInWindow ?? 0,
        windowStartedAt: state?.windowStartedAt ?? null,
        escalatedAt: state?.escalatedAt ?? null,
        escalationAlertId: state?.escalationAlertId ?? null,
        responsesPaused: state?.responsesPaused ?? false,
        resetAt: state?.resetAt ?? null,
        resetBy: state?.resetBy ?? null,
      });
    }

    return c.json({ data, hasMore });
  },
);

// GET /monitor-definitions/:id/episodes — breach history, newest first (#5290).
monitorDefinitionRoutes.get(
  '/:id/episodes',
  requireScope('organization', 'partner', 'system'),
  requireAlertRead,
  zValidator('param', idParam),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.query('deviceId');
    if (deviceId && !pathId.safeParse(deviceId).success) return c.json({ error: 'deviceId must be a UUID' }, 400);
    const monitor = await getMonitorDefinition(c.req.param('id')!, auth);
    if (!monitor) return c.json({ error: 'Monitor not found' }, 404);

    const rawLimit = Number.parseInt(c.req.query('limit') ?? '', 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 200) : 50;
    const cursor = c.req.query('cursor');

    const { episodes, nextCursor } = await listMonitorEpisodes(monitor.id, auth, {
      ...(deviceId ? { deviceId } : {}),
      limit,
      ...(cursor ? { cursor } : {}),
    });
    return c.json({ data: episodes, nextCursor });
  },
);

// POST /monitor-definitions/:id/devices/:deviceId/reset — clear a recurrence
// escalation for one pair (#5290). Does NOT close the open episode and does NOT
// resolve or acknowledge the requires-human alert.
monitorDefinitionRoutes.post(
  '/:id/devices/:deviceId/reset',
  requireScope('organization', 'partner', 'system'),
  requireAlertWrite,
  requireMfa(),
  zValidator('param', idParam.extend({ deviceId: pathId })),
  async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id')!;
    const deviceId = c.req.param('deviceId')!;
    const monitor = await getMonitorDefinition(id, auth);
    if (!monitor) return c.json({ error: 'Monitor not found' }, 404);

    // Site is an app-layer axis only — RLS does not defend it — so the device
    // must pass the canonical org + site gate before its per-device episode
    // state is touched (site-scope coverage contract).
    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) return c.json({ error: 'Access to this site denied' }, 403);
    if (!device) return c.json({ error: 'Device not found' }, 404);

    const result = await resetMonitorEscalation({ monitorId: monitor.id, deviceId: device.id, auth });

    writeRouteAudit(c, {
      orgId: monitor.orgId ?? undefined,
      action: 'monitor.escalation.reset',
      resourceType: 'monitor_definition',
      resourceId: monitor.id,
      resourceName: monitor.name,
      details: { monitorId: monitor.id, deviceId, reset: result.reset },
    });

    return c.json(result);
  },
);

// POST /monitors/:id/test — evaluate the compiled condition against one device.
monitorDefinitionRoutes.post(
  '/:id/test',
  requireScope('organization', 'partner', 'system'),
  requireAlertRead,
  zValidator('param', idParam),
  zValidator('json', z.object({ deviceId: z.string().uuid() })),
  async (c) => {
    const auth = c.get('auth');
    const monitor = await getMonitorDefinition(c.req.param('id')!, auth);
    if (!monitor) return c.json({ error: 'Monitor not found' }, 404);

    const { deviceId } = c.req.valid('json');
    const deviceConditions = [eq(devices.id, deviceId)];
    const orgCondition = auth.orgCondition(devices.orgId);
    if (orgCondition) deviceConditions.push(orgCondition);
    const [device] = await db
      .select({ id: devices.id, siteId: devices.siteId })
      .from(devices)
      .where(and(...deviceConditions))
      .limit(1);
    // Same 404 for a device outside the caller's sites as for a missing one, so
    // a site-restricted technician cannot probe other sites' devices.
    const allowedSiteIds = auth.allowedSiteIds;
    if (!device || (allowedSiteIds && !allowedSiteIds.includes(device.siteId))) {
      return c.json({ error: 'Device not found' }, 404);
    }

    try {
      const result = await evaluateConditions(buildCompiledCondition(monitor), deviceId);
      return c.json({ data: result });
    } catch (error) {
      const mapped = errorResponse(error);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw error;
    }
  },
);

// POST /monitor-definitions/convert-from-rule/:ruleId (#5289)
//
// Thin HTTP shell; the orchestration (and the reason it does not live on
// /alerts/rules/:id) is in services/monitors/ruleConversionService.ts.
monitorDefinitionRoutes.post(
  '/convert-from-rule/:ruleId',
  requireScope('organization', 'partner', 'system'),
  requireAlertWrite,
  requireMfa(),
  zValidator('param', z.object({ ruleId: pathId })),
  async (c) => {
    const auth = c.get('auth');
    const ruleId = c.req.param('ruleId')!;

    try {
      const result = await convertRuleToMonitor(ruleId, auth);
      if (!result.ok) {
        switch (result.failure.kind) {
          case 'rule_not_found':
            return c.json({ error: 'Alert rule not found' }, 404);
          case 'template_not_found':
            return c.json({ error: 'Alert template not found' }, 404);
          case 'already_managed':
            return c.json({ error: 'RULE_ALREADY_MANAGED' }, 409);
          case 'not_convertible':
            return c.json({ error: 'RULE_NOT_CONVERTIBLE' }, 409);
          case 'system_managed':
            return c.json({
              error: 'System-managed rule — it keeps alerting on its own and needs no conversion',
              code: 'RULE_SYSTEM_MANAGED',
            }, 409);
          case 'partner_wide_denied':
            return c.json({ error: result.failure.message }, 403);
          case 'governance_denied':
            return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
        }
      }

      const { monitorId, configPolicyId, ruleName, ruleOrgId } = result.data;
      writeRouteAudit(c, {
        orgId: ruleOrgId ?? undefined,
        action: 'alert_rule.convert_to_monitor',
        resourceType: 'alert_rule',
        resourceId: ruleId,
        resourceName: ruleName,
        details: { monitorId, configPolicyId },
      });

      return c.json({ data: { monitorId, configPolicyId } }, 201);
    } catch (error) {
      // The group converter re-checks access, hashes and state under its own
      // row locks and refuses with a ConversionError (e.g. a concurrent
      // convert of the same group → preview_stale / already_converted).
      const mapped = errorResponse(error) ?? conversionErrorResponse(error);
      if (mapped) return c.json(mapped.body, mapped.status);
      throw error;
    }
  },
);
