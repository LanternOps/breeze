// Admin content routes. EVERYTHING here except /content/settings
// 404s when content is disabled for the org — but only after adminGate has
// resolved the org, so an unauthenticated probe hits auth first. /content/settings
// is the switch itself and must work while content is disabled.
// DLP runs at ingest, between extraction and persistence; see contentIngestService.
import type { ExtensionLog, WorkspaceAudit, WorkspaceDatabase } from '../hostTypes';
import { Hono } from 'hono';
import { z } from 'zod';
import type { createContentIngestService } from '../services/contentIngestService';
import type { createCrosswalkService } from '../services/crosswalkService';
import type { createEnrichmentService } from '../services/enrichmentService';
import type { createIngestJobsService } from '../services/ingestJobsService';
import type { createIngestJobRunner } from '../services/ingestJobRunner';
import { DEFAULT_DLP_CONFIG, getOrgSettings, putOrgSettings, type DetectorId, type DlpConfig } from '../services/orgSettingsService';
import { isTransientIngestError } from '../services/ingestErrors';
import { adminGate, contentSubpath, WORKSPACE_RESOURCE, type WorkspaceRouteEnv } from './adminGate';
import { DLP_MAX_CUSTOM_RULES, isRetryablePatternCheckReason, validateDlpPattern } from '@breeze/shared/validators';

// Paths exempt from the content-enabled 404 gate below: the settings switch
// itself, and (W3) the admin job API — job visibility (and the ability to
// trigger/advance a job) must survive content-off, same rationale as
// /content/settings.
const CONTENT_FLAG_GATE_EXEMPT_PATHS: ReadonlySet<string> = new Set(['settings', 'jobs', 'jobs/advance']);

export interface ContentRouteDeps {
  contentIngestService: Pick<ReturnType<typeof createContentIngestService>, 'run' | 'status'>;
  /** Absent when ANTHROPIC_API_KEY is not configured → enrich-run answers 503. */
  enrichmentService?: Pick<ReturnType<typeof createEnrichmentService>, 'run'>;
  crosswalkService?: Pick<ReturnType<typeof createCrosswalkService>, 'run'>;
  // W3: the admin job API's create/list surface — advancement lives on ingestRunner.
  ingestJobs: Pick<ReturnType<typeof createIngestJobsService>, 'ensureJob' | 'list'>;
  ingestRunner: Pick<ReturnType<typeof createIngestJobRunner>, 'advance'>;
  /** Backs the org settings routes (getOrgSettings/putOrgSettings). */
  db: WorkspaceDatabase;
  audit: WorkspaceAudit;
  log: ExtensionLog;
}

const ingestRunSchema = z.strictObject({
  batch: z.number().int().min(1).max(100).default(10),
});

// Detector actions and custom-pattern actions are accepted as plain strings
// here — orgSettingsService.normalizeDlp is the one place that validates
// them against the known DlpAction set and collapses anything unrecognized
// (e.g. a typo'd action) to the safe per-detector default. This schema only
// enforces shape and rejects unknown keys.
const DETECTOR_IDS = Object.keys(DEFAULT_DLP_CONFIG.detectors) as [DetectorId, ...DetectorId[]];

const putSettingsSchema = z.strictObject({
  contentEnabled: z.boolean().optional(),
  dlpConfig: z.strictObject({
    // Keys are checked strictly (a typo'd detector id is a 400, not a silent
    // drop); values stay plain strings for normalizeDlp, per the note above.
    detectors: z.partialRecord(z.enum(DETECTOR_IDS), z.string()).optional(),
    customPatterns: z.array(z.strictObject({
      name: z.string(),
      pattern: z.string(),
      action: z.string(),
    })).optional(),
  }).optional(),
});

// W3 admin job API request shapes.
const createJobSchema = z.strictObject({
  sourceId: z.uuid().optional(),
  force: z.boolean().optional(),
});
const advanceJobSchema = z.strictObject({
  budgetMs: z.number().int().min(1).max(15_000).optional(),
  batch: z.number().int().min(1).max(32).optional(),
});

export function createContentRoutes(deps: ContentRouteDeps): Hono<WorkspaceRouteEnv> {
  const routes = new Hono<WorkspaceRouteEnv>();

  // adminGate first so the org is resolved (and unauthenticated probes hit
  // auth) before the per-org content flag is consulted.
  routes.use('/content/*', adminGate);
  routes.use('/content/*', async (c, next) => {
    // /content/settings is the switch that flips contentEnabled, and (W3) the
    // admin job endpoints must stay reachable so job visibility/triggering
    // survives content-off — both are exempt from this gate.
    const subpath = contentSubpath(c.req.path);
    if (subpath !== null && CONTENT_FLAG_GATE_EXEMPT_PATHS.has(subpath)) return next();
    const s = await getOrgSettings(deps.db, c.get('workspaceOrgId'));
    if (!s.contentEnabled) return c.json({ error: 'not found' }, 404);
    await next();
  });

  routes.post('/content/ingest-run', async (c) => {
    const orgId = c.get('workspaceOrgId');
    const auth = c.get('auth');
    let body: unknown = {};
    try {
      const raw = await c.req.text();
      body = raw.trim().length > 0 ? JSON.parse(raw) : {};
    } catch {
      return c.json({ error: 'invalid JSON body' }, 400);
    }
    const parsed = ingestRunSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'invalid request', details: parsed.error.issues }, 400);
    }
    try {
      const result = await deps.contentIngestService.run(orgId, parsed.data.batch);
      await deps.audit({
        actorType: 'user',
        actorId: auth.user.id,
        orgId,
        action: 'workspace.content.ingest_run',
        resourceType: 'workspace_source',
        result: 'success',
        details: {
          processed: result.processed,
          remaining: result.remaining,
          errorCount: result.errors.length,
        },
      });
      return c.json(result);
    } catch (error) {
      await deps.audit({
        actorType: 'user',
        actorId: auth.user.id,
        orgId,
        action: 'workspace.content.ingest_run',
        resourceType: 'workspace_source',
        result: 'failure',
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  });

  routes.get('/content/status', async (c) => {
    const orgId = c.get('workspaceOrgId');
    return c.json(await deps.contentIngestService.status(orgId));
  });

  routes.post('/content/enrich-run', async (c) => {
    if (!deps.enrichmentService) {
      return c.json({ error: 'enrichment unavailable (no model credentials configured)' }, 503);
    }
    const orgId = c.get('workspaceOrgId');
    const auth = c.get('auth');
    let body: unknown = {};
    try {
      const raw = await c.req.text();
      body = raw.trim().length > 0 ? JSON.parse(raw) : {};
    } catch {
      return c.json({ error: 'invalid JSON body' }, 400);
    }
    const parsed = ingestRunSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'invalid request', details: parsed.error.issues }, 400);
    }
    // Task 4 made classifyOne rethrow Anthropic 429/>=500 as a
    // TransientIngestError; surface that as a retryable 503 rather than letting
    // app.onError turn a provider rate cap into an opaque 500. Non-transient
    // failures still propagate to the 500 path.
    let result;
    try {
      result = await deps.enrichmentService.run(orgId, parsed.data.batch);
    } catch (e) {
      if (isTransientIngestError(e)) {
        return c.json({ error: 'enrichment provider unavailable or rate limited; retry later' }, 503);
      }
      throw e;
    }
    if (result.aiUnavailable) {
      // The run degraded on a permanent AI failure — no provider on this
      // deployment (no platform key, no partner BYOK key), AI switched off for
      // the org, a partner plan without AI, or an unpriced model id. The
      // ingest pipeline treats that as a drained phase, but a caller who
      // explicitly asked to enrich gets the same 503 the pre-BYOK
      // missing-credentials guard returned above — and, like ingest-run's
      // failure path, an audit row: an admin action that produced nothing must
      // still leave a trail, not vanish.
      await deps.audit({
        actorType: 'user',
        actorId: auth.user.id,
        orgId,
        action: 'workspace.content.enrich_run',
        resourceType: 'workspace_source',
        result: 'failure',
        errorMessage: 'enrichment unavailable (no usable AI provider for this organization)',
      });
      return c.json({ error: 'enrichment unavailable (no model credentials configured)' }, 503);
    }
    await deps.audit({
      actorType: 'user',
      actorId: auth.user.id,
      orgId,
      action: 'workspace.content.enrich_run',
      resourceType: 'workspace_source',
      result: 'success',
      details: {
        processed: result.processed,
        remaining: result.remaining,
        errorCount: result.errors.length,
      },
    });
    return c.json(result);
  });

  routes.get('/content/settings', async (c) => {
    const orgId = c.get('workspaceOrgId');
    const settings = await getOrgSettings(deps.db, orgId);
    return c.json(settings);
  });

  routes.put('/content/settings', async (c) => {
    const orgId = c.get('workspaceOrgId');
    const auth = c.get('auth');
    let body: unknown = {};
    try {
      const raw = await c.req.text();
      body = raw.trim().length > 0 ? JSON.parse(raw) : {};
    } catch {
      return c.json({ error: 'invalid JSON body' }, 400);
    }
    const parsed = putSettingsSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'invalid request', details: parsed.error.issues }, 400);
    }
    // Turning content extraction on, or touching the DLP config that gates
    // what it exposes, is an execute-tier action — matching every other
    // /content/* route — not a plain configuration write. workspace:write
    // alone may still disable content (contentEnabled: false / omitted) or
    // send a no-op PUT.
    const changesContentGuardrails = parsed.data.contentEnabled === true || parsed.data.dlpConfig !== undefined;
    if (changesContentGuardrails) {
      const authorization = c.get('extensionAuthorization');
      if (!authorization?.hasPermission(WORKSPACE_RESOURCE, 'execute') || !authorization.hasPermission('devices', 'execute')) {
        return c.json({ error: 'Permission denied' }, 403);
      }
    }

    // Reject at write time (not just the cheap re-check normalizeDlp applies
    // on every read): a custom pattern is rejected outright if it exceeds the
    // shared length cap, uses a backreference, matches the nested-quantifier
    // heuristic, or fails the timed-probe check for catastrophic backtracking
    // (packages/shared/src/validators/clientAiDlp.ts). This full check is
    // write-only — it is not safe to run per-request on the ingest read path.
    const customPatterns = parsed.data.dlpConfig?.customPatterns;
    if (customPatterns) {
      if (customPatterns.length > DLP_MAX_CUSTOM_RULES) {
        return c.json({ error: `at most ${DLP_MAX_CUSTOM_RULES} custom DLP patterns are allowed` }, 400);
      }
      const invalid: Array<{ name: string; reason: string }> = [];
      for (const p of customPatterns) {
        const result = validateDlpPattern(p.pattern);
        if (!result.ok) invalid.push({ name: p.name, reason: result.reason });
      }
      // The checks share a per-turn time budget across requests. When every
      // refusal is only because it was spent, the patterns may well be fine:
      // answer "try again" rather than a validation error.
      if (invalid.length > 0 && invalid.every((entry) => isRetryablePatternCheckReason(entry.reason))) {
        c.header('Retry-After', '1');
        return c.json({ error: 'Pattern checks are busy. Try again in a moment.', code: 'pattern_check_busy' }, 503);
      }
      if (invalid.length > 0) {
        return c.json({ error: 'one or more custom DLP patterns are unsafe or invalid', details: invalid }, 400);
      }
    }

    const previousSettings = await getOrgSettings(deps.db, orgId);
    const settings = await putOrgSettings(deps.db, orgId, {
      ...(parsed.data.contentEnabled !== undefined ? { contentEnabled: parsed.data.contentEnabled } : {}),
      // Cast: the schema above validates shape only, not detector/action
      // enum membership — putOrgSettings's normalizeDlp is the source of
      // truth for that and safely defaults anything invalid.
      ...(parsed.data.dlpConfig !== undefined
        ? { dlpConfig: parsed.data.dlpConfig as unknown as DlpConfig }
        : {}),
    });
    await deps.audit({
      actorType: 'user',
      actorId: auth.user.id,
      orgId,
      action: 'workspace.content.settings_update',
      resourceType: 'workspace_org_settings',
      result: 'success',
      details: {
        contentEnabled: settings.contentEnabled,
        ...(parsed.data.dlpConfig !== undefined
          ? { dlpConfigBefore: previousSettings.dlpConfig, dlpConfigAfter: settings.dlpConfig }
          : {}),
      },
    });
    return c.json(settings);
  });

  routes.post('/content/crosswalk-run', async (c) => {
    if (!deps.crosswalkService) return c.json({ error: 'crosswalk unavailable' }, 503);
    const orgId = c.get('workspaceOrgId');
    const auth = c.get('auth');
    const result = await deps.crosswalkService.run(orgId);
    await deps.audit({
      actorType: 'user',
      actorId: auth.user.id,
      orgId,
      action: 'workspace.content.crosswalk_run',
      resourceType: 'workspace_source',
      result: 'success',
      details: { mined: result.mined },
    });
    return c.json(result);
  });

  // W3 admin job API: org-operator scope (adminGate above already enforces
  // partner/system scope), all active sources — NO groupIds/visibility
  // filtering. Exempt from the content-enabled gate above (job visibility
  // must survive content-off).
  routes.post('/content/jobs', async (c) => {
    const orgId = c.get('workspaceOrgId');
    let body: unknown = {};
    try {
      const raw = await c.req.text();
      body = raw.trim().length > 0 ? JSON.parse(raw) : {};
    } catch {
      return c.json({ error: 'invalid JSON body' }, 400);
    }
    const parsed = createJobSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'invalid request', details: parsed.error.issues }, 400);
    }
    const force = parsed.data.force ?? false;
    const { job, created } = await deps.ingestJobs.ensureJob(orgId, {
      sourceId: parsed.data.sourceId,
      crawlRunId: undefined,
      trigger: force ? 'reingest' : 'manual',
      force,
    });
    return c.json({ job, created });
  });

  routes.post('/content/jobs/advance', async (c) => {
    const orgId = c.get('workspaceOrgId');
    let body: unknown = {};
    try {
      const raw = await c.req.text();
      body = raw.trim().length > 0 ? JSON.parse(raw) : {};
    } catch {
      return c.json({ error: 'invalid JSON body' }, 400);
    }
    const parsed = advanceJobSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'invalid request', details: parsed.error.issues }, 400);
    }
    const result = await deps.ingestRunner.advance(orgId, {
      budgetMs: parsed.data.budgetMs,
      batch: parsed.data.batch,
    });
    return c.json(result);
  });

  routes.get('/content/jobs', async (c) => {
    const orgId = c.get('workspaceOrgId');
    const rawLimit = c.req.query('limit');
    const limit = rawLimit !== undefined && Number.isFinite(Number(rawLimit))
      ? Number(rawLimit)
      : undefined;
    const jobs = await deps.ingestJobs.list(orgId, limit);
    return c.json({ jobs });
  });

  return routes;
}
