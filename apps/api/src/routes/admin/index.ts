import { Hono } from 'hono';
import { platformAdminMiddleware } from '../../middleware/platformAdmin';
import { abuseRoutes } from './abuse';
import { tenantErasureRoutes } from './tenantErasure';
import { tenantExportRoutes } from './tenantExport';
import { desktopFinalizationRoutes } from './desktopFinalization';
import { exchangeRateAdminRoutes } from './exchangeRates';
import { llmProviderCatalogAdminRoutes } from './llmProviderCatalog';
import { aiModelsAdminRoutes } from './aiModels';
import { aiKillStateAdminRoutes } from './aiKillState';
import { aiPromptVariantAdminRoutes } from './aiPromptVariants';
import { aiToolUsageAdminRoutes } from './aiToolUsage';
import { aiBillingAdminRoutes } from './aiBilling';
import { trustAdminRoutes } from './trust';
import { trustActionAdminRoutes } from './trustAct';
import { trustFraudFlagAdminRoutes } from './trustFraudFlags';
import { adminMonitorConversionRoutes } from './monitorConversion';
import { adminSendingDomainsRoutes } from './sendingDomains';
import { deprecationsAdminRoutes } from './deprecations';
import { systemConnectionsAdminRoutes } from './systemConnections';
import { systemConnectionHealthAdminRoutes } from './systemConnectionHealth';
import { systemHealthAdminRoutes } from './systemHealth';
import { adminAutopayRolloutRoutes } from './autopayRollout';
import { entitlementsAdminRoutes } from './entitlements';
import { previewFeaturesAdminRoutes } from './previewFeatures';
import { partnersAdminRoutes } from './partners';
import { wispAdminRoutes } from './wisp';
import { patchAdvisoryAdminRoutes } from './patchAdvisories';

export const adminRoutes = new Hono();

adminRoutes.use('*', platformAdminMiddleware);
adminRoutes.route('/', adminAutopayRolloutRoutes);
adminRoutes.route('/', abuseRoutes);
adminRoutes.route('/', trustAdminRoutes);
adminRoutes.route('/', trustActionAdminRoutes);
adminRoutes.route('/', trustFraudFlagAdminRoutes);
// Task 30 — GDPR org-wide erasure + export.
// Mounted UNDER the platformAdminMiddleware above; tenantErasureRoutes
// adds its own requireMfa() middleware on top.
adminRoutes.route('/tenant-erasure', tenantErasureRoutes);
adminRoutes.route('/tenant-export', tenantExportRoutes);
adminRoutes.route('/desktop-finalizations', desktopFinalizationRoutes);
// Wave 7 (#3779): manual FX overrides. exchange_rates is a GLOBAL table with no
// tenant axis, so a partner-scoped write would move every other partner's
// dashboard — platform-admin only, with MFA on the mutating verbs (same posture
// as tenant-erasure above and third_party_package_catalog).
adminRoutes.route('/exchange-rates', exchangeRateAdminRoutes);
adminRoutes.route('/llm-provider-catalog', llmProviderCatalogAdminRoutes);
// AI model registry W01 (#7599): platform model catalog: prices, option
// support, plan gate, prompt profile, platform offer/default. Global rows, so
// platform-admin (gate above) + MFA on mutations, like the provider catalog.
adminRoutes.route('/ai-models', aiModelsAdminRoutes);
// Wave 6 PR 2 (#3828): the AI kill switch's authorized surface. Global row —
// a flip stops unattended AI for every partner, hence platform-admin + MFA.
// UI: apps/web AiKillSwitch.tsx at /admin/ai-kill-switch (#4208). Runbook
// (including the SQL fallback for when no platform admin exists — true of
// production today): docs/deploy/ai-kill-switch.md.
adminRoutes.route('/ai-kill-state', aiKillStateAdminRoutes);
// #7717: stuck platform AI credit debits (re-drive under the ORIGINAL key and
// amount) and dead pending settlements (replay). Cross-tenant billing state,
// so platform-admin (gate above) + MFA on every mutation inside the router.
adminRoutes.route('/ai-billing', aiBillingAdminRoutes);
// A-W01 (#6148): read-only cross-tenant AI tool-usage report.
adminRoutes.route('/ai', aiToolUsageAdminRoutes);
// AI model registry W11 (#7609): read-only, cross-tenant prompt variant
// comparison (aggregates by variant only). UI: the Prompt variants card on
// /admin/ai-models. Runbook: docs/deploy/ai-prompt-variants.md.
adminRoutes.route('/ai', aiPromptVariantAdminRoutes);
// Partner sending domains W03: cross-partner list plus the kill switch
// (suspend / unsuspend / force-release, spec §9.1). Mounted UNDER the
// platform-admin gate above; the router adds its own requireMfa() on each
// mutating verb.
adminRoutes.route('/sending-domains', adminSendingDomainsRoutes);
// #6605 wave 2: read-only deployment deprecations report behind Settings →
// System → Deprecations. Deployment-wide data, so platform-admin only (the
// gate above); the router has no write verb.
adminRoutes.route('/deprecations', deprecationsAdminRoutes);
// System page W01: read-only connection status (which integrations this
// deployment has configured). Deployment-wide, so platform-admin only via the
// gate above; GET only. Never mount this as api.route('/admin/...') in
// src/index.ts — that would sit outside platformAdminMiddleware.
adminRoutes.route('/system', systemConnectionsAdminRoutes);
// Connection health W4: reconciler / digest liveness (Redis only, GET only).
adminRoutes.route('/system', systemConnectionHealthAdminRoutes);
adminRoutes.route('/system', systemHealthAdminRoutes);

// Hosted conversion sweep: platform-admin gate here, MFA on POSTs in the router.
adminRoutes.route('/monitor-conversion', adminMonitorConversionRoutes);

// Partner Entitlements W1 (#9907): an entitlement is a partner-axis commercial
// fact, so a partner can never self-grant — platform-admin only (gate above),
// with requireMfa() on the mutating verbs inside the router.
adminRoutes.route('/', entitlementsAdminRoutes);
// Preview features per partner (#13604): only a platform administrator switches a
// preview on or off for a partner (platform-admin check above, requireMfa() on writes).
adminRoutes.route('/', previewFeaturesAdminRoutes);
// Partner search for admin pickers (#13604): read-only, platform-admin check above.
adminRoutes.route('/', partnersAdminRoutes);

// Wisp W07 Task 9 (#10141): read-only cross-partner Wisp overview (grants per
// partner, today's assessments / specialists / spend, paused reasons).
// Platform-admin only via the gate above; GET only; 404 `wisp_disabled` while
// BREEZE_WISP_ENABLED is off.
adminRoutes.route('/wisp', wispAdminRoutes);

// Instance advisories for third-party patch versions (#14135, spec §9): cross-partner review of
// candidates computed from several partners' install outcomes. `patch_advisories` is instance-level,
// so platform-admin only (gate above); activate and withdraw add requireMfa() and are audited.
adminRoutes.route('/patch-advisories', patchAdvisoryAdminRoutes);
