import { Hono } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { browserDesktopEnabled, aiOperatorServiceRecoveryEnabled, aiOperatorTasksEnabled, cfAccessTrustEnabled, policyDecideEnabled, sweepActEnabled, toolSourcesEnabled, flowsEnabled, preAssignmentEnrollmentEnabled } from '../config/env';
import { envFlag } from '../utils/envFlag';
import { isS3Configured } from '../services/s3Storage';
import { authMiddleware, requireScope, type AuthContext } from '../middleware/auth';
import { resolveAllMlFeatureFlagsForOrg } from '../services/mlFeatureFlags';
import { isCallerVerificationEnabled } from '../services/callerVerification/gate';
import { isPartnerLaneConfigured } from '../services/emailDomains/config';
import { oemUpdatesFlagOn } from '../services/oemUpdates/flags';
import { ERROR_CODES, type SessionPreviewFeatures } from '@breeze/shared';
import { previewedFeatureKeys } from '../services/featureMaturity';
import { partnerPreviewGrants, previewKeysForGrants, previewPartnerIdForAuth, type PartnerPreviewGrant } from '../services/partnerFeaturePreviews';

export const configRoutes = new Hono();

const mlFeatureFlagsQuerySchema = z.object({
  orgId: z.string().uuid().optional(),
});

// GET /api/v1/config — returns feature flags for the UI. No auth required;
// flags are derived purely from server env, not user state, so self-hosted
// deployments can fetch this before login to decide what to render.
configRoutes.get('/', (c) => {
  const hasExternalServices = !!process.env.BREEZE_BILLING_URL;
  return c.json({
    features: {
      billing: hasExternalServices,
      support: hasExternalServices,
      // W08 of #5205 (#5246) — gates the "Delegate to Operator" action; AND of
      // `AI_OPERATOR_TASKS_ENABLED` and `AI_OPERATOR_RECIPE_SERVICE_RECOVERY_ENABLED`,
      // both default off (decision D2: internal/test orgs only).
      aiOperatorTasks: aiOperatorTasksEnabled() && aiOperatorServiceRecoveryEnabled(),
      // Task A7 (tool-catalog W1) — platform kill switch for tool sources.
      toolSources: toolSourcesEnabled(),
      // Tool Catalog W3 (#5218) — platform kill switch for Flows.
      flows: flowsEnabled(),
      aiAgentsSweepAct: sweepActEnabled(),
      // #9939 — BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED (default off). The
      // approvals inbox reads this before prefetching `GET
      // /ai/agents/graduation` for "Approve and always allow": while it is
      // dark that affordance can never render, so the per-(org, kind) reads
      // are pure waste (and mostly 404s for kinds an org does not run).
      aiAgentsPolicyDecide: policyDecideEnabled(),
      // Caller verification (#6354): W04's UI reads this before showing any
      // verification surface. Exact-'true' contract via the real getter.
      callerVerification: isCallerVerificationEnabled(),
      // Pre-assignment enrollment platform switch (default off): the web
      // shows the Unassigned Devices surface only while it is on. The
      // pre-assignment API routes stay reachable to full partner admins
      // either way, so incident actions work with the flag off.
      preAssignmentEnrollment: preAssignmentEnrollmentEnabled(),
      // Partner sending domains: true only while EMAIL_DOMAINS_PROVIDER names a
      // provider. Off (the default everywhere), every /partner/sending-domains
      // route answers 404, so the partner settings page reads this before it
      // probes the list rather than eating a 404 on every load (#9949).
      sendingDomains: isPartnerLaneConfigured(),
      // Vendor updates (#11249): BREEZE_OEM_UPDATES_ENABLED via the same helper
      // the fleet route and the worker use. Off (every install until the lab
      // waves open), the Patches page hides the Vendor updates tab and never
      // reads GET /oem-updates/fleet. The per-partner allowlist is not applied:
      // this read is unauthenticated and env-only.
      vendorUpdates: oemUpdatesFlagOn(),
      // Browser remote desktop (#9557): BREEZE_BROWSER_DESKTOP_ENABLED, default
      // off. A temporary rollout flag; W7 of the browser remote desktop plan
      // removes it. Nothing reads it yet.
      browserDesktop: browserDesktopEnabled(),
      // OAuth sign-in for programs (MCP): the same test as in index.ts, which mounts its routes.
      mcpOAuth: process.env.MCP_OAUTH_ENABLED === 'true',
    },
    // Feature maturity registry: hidden features this server un-hides
    // (BREEZE_PREVIEW_FEATURES ∩ registry hidden keys), registry order. Absent
    // or [] ⇒ every hidden feature stays hidden in the web.
    previewFeatures: previewedFeatureKeys(),
    cfAccessLogin: {
      enabled: cfAccessTrustEnabled(),
    },
    // Runtime source of truth for whether self-service MSP registration is
    // open. The web bundle can't read PUBLIC_ENABLE_REGISTRATION at runtime
    // (it's frozen into the prebuilt image at build time), so the UI gates the
    // "Register your MSP" link and the register pages on this value instead —
    // keeping it in lockstep with the same ENABLE_REGISTRATION env the
    // /auth/register-partner enforcement reads (issue #1308).
    registration: {
      enabled: envFlag('ENABLE_REGISTRATION', false),
    },
    // Whether software package file uploads can succeed (S3 object storage
    // fully configured). The web uses this to gray out upload affordances up
    // front instead of letting the user pick a file and then hit the 503 the
    // upload routes return when storage is missing.
    softwarePackages: {
      uploadsEnabled: isS3Configured(),
    },
  });
});

configRoutes.get(
  '/ml-feature-flags',
  authMiddleware,
  requireScope('organization', 'partner', 'system'),
  zValidator('query', mlFeatureFlagsQuerySchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const query = c.req.valid('query');
    const orgId = query.orgId ?? auth.orgId;

    if (!orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 400);
    }
    if (!auth.canAccessOrg(orgId)) {
      return c.json({ error: 'Organization not found or access denied', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }

    const flags = await resolveAllMlFeatureFlagsForOrg(orgId);
    return c.json({ orgId, mlFeatureFlags: flags, data: flags });
  }
);

// GET /api/v1/config/preview-features: the preview features this session sees.
// previewFeatures = server-wide keys ∪ the session partner's grants (still hidden and
// partner-previewable). partnerPreviews lists that partner's grants with key and time
// only, never the reason or who; [] for system scope. GET /config above stays env-only.
configRoutes.get(
  '/preview-features',
  authMiddleware,
  requireScope('organization', 'partner', 'system'),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const partnerId = previewPartnerIdForAuth(auth);
    // One read: both fields come from the same grants, so they always agree. A failed read
    // answers no grants (never throws), so previewFeatures is then the server-wide set.
    const grants: readonly PartnerPreviewGrant[] = partnerId ? await partnerPreviewGrants(partnerId) : [];
    const keys = previewKeysForGrants(grants);
    c.header('Cache-Control', 'private, no-store');
    return c.json({
      previewFeatures: [...keys],
      partnerPreviews: grants.map((grant) => ({ key: grant.key, enabledAt: grant.enabledAt.toISOString() })),
    } satisfies SessionPreviewFeatures);
  }
);
