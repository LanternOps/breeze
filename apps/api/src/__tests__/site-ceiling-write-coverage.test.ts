/**
 * CONTRACT TEST — every caller-facing write to an org-wide GOVERNANCE object
 * must consult `canMutateOrgWideGovernance` (contract-site-ceiling-gate).
 *
 * Owner decision (2026-09-10): a caller with a defined site ceiling
 * (`allowedSiteIds` set, including `[]`) may not create/update/delete/enable/
 * test an org-wide governance object: webhooks, notification channels,
 * software policies, peripheral policies, configuration-policy parents +
 * feature links, PAM org config + signer groups, and backup configs +
 * profiles. There is no per-site ownership model for these objects.
 *
 * Mirrors `partner-wide-write-coverage.test.ts` exactly, on the OTHER,
 * orthogonal axis: that file asks "may this caller act at partner breadth";
 * this one asks "does this caller's site ceiling block them from org-wide
 * objects at all". Both gates can apply to the same route.
 *
 * Per §7C of the contract, the seven GOVERNANCE TABLES are hand-specified
 * (they are a fixed, named list of objects with no per-site ownership model —
 * not something derivable from a schema shape the way the partner-axis test
 * derives its table set), but the FILE list that touches them is walked
 * mechanically, never hand-listed. A file under `src/routes/**` or
 * `src/services/**` that mutates one of these tables must mention
 * `canMutateOrgWideGovernance` or carry a documented allowlist exemption.
 *
 * The check is textual (does the file mention the helper?), not semantic — it
 * cannot prove the gate is placed correctly or that it fires before the
 * write, only that the author was made to think about it. Per-route
 * `*.siteScope.test.ts` files assert the 403 actually fires before any DB
 * access. A grep-level guard that fires on every real gap is worth far more
 * than a clever one that ships.
 *
 * Adding a file here: FIRST convince yourself the write genuinely cannot be
 * reached by a site-restricted caller (e.g. it always reloads by id from a
 * queued job in system context, with no caller-supplied identity). Then add
 * it to ALLOWED_WITHOUT_CEILING_CHECK with a reason. An entry with no reason
 * is a bug you have not found yet.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, resolve } from 'path';

const CAPABILITY_FN = 'canMutateOrgWideGovernance';
const API_SRC = resolve(__dirname, '..');

/**
 * The org-wide governance tables named in the contract. Hand-specified
 * on purpose (§7C) — this is a fixed policy decision (which object CLASSES
 * have no per-site ownership model), not a structural property of the schema
 * the way the partner-axis table set is.
 */
const GOVERNANCE_TABLE_NAMES = [
  'webhooks',
  'notificationChannels',
  'softwarePolicies',
  'peripheralPolicies',
  'configurationPolicies',
  'configPolicyFeatureLinks',
  'pamOrgConfig',
  'pamSignerGroups',
  'backupConfigs',
  'backupProfiles',
  // A monitor definition's `responses` compile verbatim into a managed
  // automation that runs as SYSTEM on every device an attaching org-wide
  // policy reaches (`services/monitors/monitorCompiler.ts`), and the
  // service itself carries no site axis to narrow that reach — same
  // no-per-site-ownership shape as every other table in this list.
  // `configPolicyMonitors` is the attachment join row (attach/detach).
  'monitorDefinitions',
  'configPolicyMonitors',
  // Identity-tenant connections: an M365 connection IS the org's whole Entra
  // tenant and a Google Workspace connection IS its whole Workspace customer
  // (the DWD service account behind every mutating google_* tool). Connecting
  // or severing one turns the entire m365_*/google_* surface on or off for the
  // organization at once, and there is no per-site slice of it.
  'm365Connections',
  'googleWorkspaceConnections',
  // A DNS allow/block policy is pushed to the org's DNS filtering provider and
  // applies to every device behind it; the table has no site axis.
  'dnsPolicies',
  // YARA rule sets (#6263 W03a) are scanned by every device of every policy
  // that attaches them (and may auto-quarantine there); no site axis.
  'yaraRuleSets',
  'yaraRules',
  // A generic deployment has no site column: its target (all devices, a
  // filter, groups or a device list) resolves against the whole organization
  // at initialization, so creating or driving one is an org-wide change.
  'deployments',
  // AI for Office: the Entra tenant mapping and the policy both apply to the
  // whole organization (sign-in, user access, providers, write mode).
  'clientAiTenantMappings',
  'clientAiOrgPolicies',
  // AI for Office prompt templates are organization- or partner-scoped.
  'clientAiPromptTemplates',
  // An audit baseline is evaluated on every device of the organization with
  // its system; the table has no site axis.
  'auditBaselines',
] as const;

/**
 * Files that mutate a governance table but legitimately do not need the
 * site-ceiling gate. Every entry carries the reason it is exempt.
 */
const ALLOWED_WITHOUT_CEILING_CHECK: Record<string, string> = {
  // The assistant's `create` calls orgWideWriteDenied (which wraps
  // canMutateOrgWideGovernance) before it reads or writes anything.
  'services/aiToolsAuditBaselines.ts':
    'its one auditBaselines write (create) runs orgWideWriteDenied, the assistant wrapper of canMutateOrgWideGovernance, first — verify that call when editing this file',
  // Switches off the active baseline inside the transaction of the two callers
  // above, POST /audit-baselines and the assistant's create.
  'services/auditBaselineActivation.ts':
    'runs only inside the transaction of routes/auditBaselines.ts POST / and services/aiToolsAuditBaselines.ts create, which gate first — verify both callers when editing this file',
  // Seeds the built-in inactive templates for every organization at startup.
  'services/auditBaselineService.ts':
    'seeds the built-in inactive baseline templates for all organizations in system context — no caller-scoped auth object reaches this path',
  // #7947: the one write of an organization's Default Allowlist / Default
  // Blocklist. It takes no caller identity; every caller gates first: the row
  // routes and POST /software-inventory/bulk (routes/softwareInventory.ts,
  // routes/softwareInventoryBulk.ts) call canMutateOrgWideGovernance, and the
  // AI tool (services/aiToolsSoftwareInventory.ts) calls orgWideWriteDenied.
  'services/softwareInventoryDefaultLists.ts':
    'reached only through writeInventoryDefaultLists, whose callers (routes/softwareInventory.ts, routes/softwareInventoryBulk.ts, services/aiToolsSoftwareInventory.ts) run canMutateOrgWideGovernance / orgWideWriteDenied first — verify every caller still gates when editing this file',
  // #8959 W4a: keep removing / stop removing write the Default Blocklist.
  'services/softwareKeepRemoving.ts':
    'reached only through routes/softwareInventoryRemoval.ts (POST /keep-removing, /stop-removing, and /remove with keepRemoving), which calls canMutateOrgWideGovernance first — verify every caller still gates when editing this file',
  // Portal Entra tenant proof writes to the AI for Office tenant mapping table.
  // recordEntraTenantProof, removePortalEntraTenant and
  // proveEntraTenantFromM365Connection are reached only through
  // routes/orgPortalEntraTenant.ts (requireScope('partner', 'system'); those
  // scopes never carry a site ceiling) and the public portal tenant-proof
  // callback (routes/portal/oidcTenantProof.ts), which re-authorizes the
  // partner-scope link creator. The organization-scope writers of the same
  // table (routes/clientAi/admin.ts) call canMutateOrgWideGovernance.
  'services/portalEntraTenantProof.ts':
    'reached only through partner/system-scope routes in routes/orgPortalEntraTenant.ts and the portal tenant-proof callback (routes/portal/oidcTenantProof.ts), neither of which a site-restricted caller reaches — verify both callers when editing this file',
  // Generic deployment state transitions take a deployment id and no caller.
  // Their only caller is routes/deployments.ts, whose initialize/pause/resume/
  // cancel routes run requireUnrestrictedDeploymentAccess
  // (canMutateOrgWideGovernance) before reading the deployment.
  'services/deploymentEngine.ts':
    'initialize/pause/resume/cancel are called only from routes/deployments.ts routes that run canMutateOrgWideGovernance first — verify every caller still gates when editing this file',
  // Marks a deployment completed/failed once its last member device settles;
  // runs in the reaper worker in system context with no caller identity.
  'jobs/staleCommandReaper.ts':
    'sets a deployment completed/failed after its last member device settles, from the reaper worker in system context — no caller-scoped auth object reaches this path',
  // #6263 W03a. Called only from the mutating routes in
  // routes/security/yara.ts, each of which runs writeDenial
  // (canMutateOrgWideGovernance) before reaching it.
  'services/yaraBuiltinPackStore.ts':
    'boot-only system-scope upsert of THE built-in set (no org, no site); no caller, so no site-restricted actor can reach it (#6263 W03b)',
  'services/yaraRuleSetPublisher.ts':
    'reached only through routes/security/yara.ts and services/yaraIocImportService.ts mutations, which call canMutateOrgWideGovernance (writeDenial / create) first — verify when editing any of these files',
  'services/yaraIocImportService.ts':
    'every mutation runs writeDenial (services/yaraRuleSetAccess.ts: canMutateOrgWideGovernance + canManagePartnerWidePolicies) first; 403s pinned in yaraIocImportService.test.ts and routes/security/yaraIocImport.test.ts (#6263 W04; extracted for the AI ioc_hunt import_iocs path, #6268)',
  // Background probe of a destination's create-only write support, started
  // after a brokered backup write is issued. Writes only the
  // provider_capabilities.conditionalWrites record, in system context; no
  // caller-facing request reaches it.
  'services/backupStorageCapabilityProbe.ts':
    'writes only provider_capabilities.conditionalWrites from a background system-context probe; no caller-facing write path reaches it',
  'services/deviceGroupDelete.ts':
    'writes only updated_at, on the policies whose assignment to a partner-owned group the delete removed; the one caller that deletes a partner-owned group, routes/groups.ts DELETE /:id, requires canManagePartnerWidePolicies first',
  // Apart from that timestamp, configurationPolicy.ts is the ONLY place that literally calls
  // .insert/.update/.delete(configurationPolicies | configPolicyFeatureLinks)
  // — routes/configurationPolicies/{crud,featureLinks}.ts and
  // services/aiToolsConfigPolicy.ts delegate to it and are gated themselves
  // (they each call canMutateOrgWideGovernance before invoking these
  // functions). Verify both callers still gate before editing this file.
  'services/configurationPolicy.ts':
    'mutations here are reached only through routes/configurationPolicies/{crud,featureLinks}.ts, services/aiToolsConfigPolicy.ts, routes/monitorDefinitions.ts (attach/detach) and services/aiToolsMonitors.ts (attach/detach), which each call canMutateOrgWideGovernance before invoking these functions — verify all four callers still gate when editing this file',

  // create/update/delete are reached only through callers that already gate:
  // routes/monitorDefinitions.ts, routes/monitorDefinitionsBulk.ts and
  // services/aiToolsMonitors.ts each call canMutateOrgWideGovernance before
  // invoking these functions;
  // services/monitors/conversion/{convert,equivalence}.ts gate internally
  // (same import, `convert.ts:180,385`); services/fleetDesign/{apply,
  // monitorAttachments}.ts are reached only through routes/fleetDesign.ts's
  // apply/apply-preview routes, which refuse any site-restricted caller via
  // `siteRestricted(c)` before calling. Verify all six callers still gate
  // when editing this file.
  'services/monitors/monitorService.ts':
    'create/update/delete are reached only through gated callers: routes/monitorDefinitions.ts, routes/monitorDefinitionsBulk.ts and services/aiToolsMonitors.ts (all call canMutateOrgWideGovernance before invoking), services/monitors/conversion/{convert,equivalence}.ts (gated internally with the same import), and services/fleetDesign/{apply,monitorAttachments}.ts (gated by routes/fleetDesign.ts\'s siteRestricted() check before calling) — verify all six callers still gate when editing this file',

  // Compiles a definition INSIDE monitorService's own transaction
  // (createValidatedMonitorInTx / updateMonitorDefinition) — reached only
  // through monitorService.ts's create/update paths, which are themselves
  // reached only through gated callers (see the monitorService.ts entry
  // above). Never called directly from a route, AI tool or worker.
  'services/monitors/monitorCompiler.ts':
    'compiles a definition inside monitorService\'s own transaction — reached only through monitorService.ts\'s create/update, which is itself reached only through gated callers (see the monitorService.ts entry above)',

  // Provisions the eight PARTNER-WIDE built-in default monitors on partner
  // creation (inside createPartner's own transaction), a system-scope
  // POST /orgs/partners route, and a detached post-listen boot backfill —
  // never from a caller-supplied site-restricted identity, and it always
  // inserts a fixed catalog with no caller-chosen target.
  'services/monitors/builtInMonitors.ts':
    'provisions built-in partner-wide monitors from createPartner (system), the system-scope POST /orgs/partners route, and a detached boot backfill — no caller-scoped site-restricted identity ever reaches this path',

  // Worker-side delivery-outcome bookkeeping (successCount/failureCount/
  // lastDeliveryAt only — never enabled/url/secret/events) runs inside
  // runWithSystemDbAccess after the webhook delivery WORKER finishes an
  // attempt. There is no caller-scoped auth object on this path at all — it
  // is invoked from workers/webhookDelivery.ts's own result handling, never
  // from an HTTP route or AI tool.
  'services/webhookDeliveryRecord.ts':
    'updates only successCount/failureCount/lastDeliveryAt after a delivery attempt, invoked from the delivery worker in system context (runWithSystemDbAccess) — no caller-scoped auth object reaches this path',

  // #6960 / #8736. Writes the software policy GENERATED for a
  // `security_agents` feature link, inside the link-write transaction.
  // syncManagedSoftwarePolicy is reached only through
  // services/configurationPolicy.ts addFeatureLink / updateFeatureLink for a
  // security_agents link, whose only callers for that feature type are
  // routes/configurationPolicies/featureLinks.ts (POST + PATCH),
  // services/aiToolsConfigPolicy.ts (`manage_policy_feature_link`) and
  // services/configPolicyCopy.ts (Copy, #12309) — all call
  // canMutateOrgWideGovernance before invoking them (the monitor-family callers
  // currently pass only `monitors` links). The caller set is pinned by
  // services/securityAgents/managedPolicyGenerator.callers.contract.test.ts.
  // The other caller is the
  // repairManagedSoftwarePolicies sweep in jobs/softwareComplianceWorker.ts,
  // which reloads links by id in system context with no caller identity.
  'services/securityAgents/managedPolicyGenerator.ts':
    'derived write inside the security_agents link-write transaction — reached only through configurationPolicy.ts add/updateFeatureLink from routes/configurationPolicies/featureLinks.ts (POST/PATCH) services/aiToolsConfigPolicy.ts manage_policy_feature_link and services/configPolicyCopy.ts copyConfigPolicy (POST /:id/copy), which all call canMutateOrgWideGovernance first, plus the system-context repair sweep in jobs/softwareComplianceWorker.ts — verify those callers still gate when editing this file',

  // Security-scan dispatch flips a grandfathered legacy link to 'revoked' when
  // its policy creator no longer holds devices:execute. Runs in the scan
  // worker's system context; it only ever narrows (stops auto-quarantine), and
  // writes nothing but execution_authority_legacy.
  'services/securityScanQuarantineAuthority.ts':
    'sets only execution_authority_legacy grandfathered -> revoked from the security-scan dispatch worker (system context) — fail-safe narrowing, no caller-scoped auth object reaches this path',

  // configureDefaults creates a default notification channel as part of
  // MCP-invite PARTNER BOOTSTRAP — the caller is a freshly-minted partner
  // API key with no org-scoped `allowedSiteIds` at all (site ceilings only
  // ever apply to organization-scope callers), and the tool always targets
  // the org being bootstrapped, never one chosen by a site-restricted
  // caller.
  // The M365 control-plane connection lifecycle (consent / upgrade-consent /
  // retest / sync / disconnect, for BOTH the customer-graph-read and
  // customer-graph-actions profiles). Every caller-facing entry point is
  // gated by its ROUTE: routes/m365CustomerGraphRead.ts (7 POST handlers, incl.
  // the W03 confirm-tenant continue/cancel) and routes/m365CustomerGraphActions.ts
  // (5) each call
  // canMutateOrgWideGovernance before they resolve the org. The only other
  // caller, routes/m365ConsentCallback.ts, is the Microsoft admin-consent
  // redirect landing — it runs no authMiddleware and never reads `auth` at
  // all (the one-time state cookie is its binding), so there is no
  // caller-scoped auth object on that path to gate on. Verify both route
  // files still gate before editing this file.
  'services/m365ControlPlane/connectionService.ts':
    'every caller-facing entry point is gated at its route — routes/m365CustomerGraphRead.ts and routes/m365CustomerGraphActions.ts both call canMutateOrgWideGovernance before invoking these functions; the remaining caller, routes/m365ConsentCallback.ts, is the Microsoft consent redirect landing with no authMiddleware and no auth object to gate on',

  // A test-only seeder: it inserts a connection row directly so integration
  // suites can start from a connected tenant. Never imported by routes,
  // services, jobs or workers — it is reached only from *.test.ts files,
  // which the walk itself excludes.
  'services/m365ControlPlane/__testHelpers__/seedActionsConnection.ts':
    'test-only fixture seeder for integration suites — inserts a connection row directly and is imported exclusively by *.test.ts files, so no caller-scoped auth ever reaches it',

  // DNS policy sync worker: records syncStatus/lastSynced/syncError after
  // pushing an already-saved policy to the provider. Runs in system context
  // from the BullMQ job, reloading the policy by id; no caller-scoped auth
  // object reaches it. The caller-facing writers (routes/dnsSecurity.ts,
  // services/aiToolsDns.ts) gate before enqueueing.
  'jobs/dnsSyncJob.ts':
    'updates only syncStatus/lastSynced/syncError on a saved DNS policy from the sync worker in system context (runWithSystemDbAccess) — no caller-scoped auth object reaches this path',

  // DNS integration background delete (#10019): removes the policies of an
  // integration the DELETE route already deactivated. That route is the
  // caller-facing gate (requireOrgWideIntegrationAccess rejects any site
  // ceiling); the worker reloads the row by id in system context.
  'jobs/dnsSecurityRetention.ts':
    'deletes dns_policies only for an integration already marked deleting by DELETE /dns-security/integrations/:id (site-ceiling gated by requireOrgWideIntegrationAccess); runs in a BullMQ worker in system context — no caller-scoped auth object reaches this path',

  'modules/mcpInvites/tools/configureDefaults.ts':
    'creates the default admin-email notification channel during MCP-invite partner bootstrap — the caller is a partner-bootstrap key, not a site-restricted org-scope caller, and the target org is fixed by the bootstrap context, not caller-chosen',
  'modules/mcpInvites/tools/configureDefaults.monitors.ts':
    'called only by the configureDefaults bootstrap handler; routes/mcpServer.ts unconditionally rejects this fixed Tier 3 tool with MCP_APPROVAL_REQUIRED before dispatch, so site-restricted callers cannot reach these writes — require the site-ceiling gate before re-enabling bootstrap dispatch',
};

/**
 * Local identifiers a file's mutations might use for a given table: the
 * table's own export name, plus any `<table> as <alias>` rename found in the
 * file's own `import { ... } from '.../db/schema...'` — e.g.
 * `routes/webhooks.ts` imports `webhooks as webhooksTable` and mutates via
 * `webhooksTable`, never the bare export name.
 */
function localIdentifiers(source: string, table: string): string[] {
  const identifiers = new Set([table]);
  const aliasRe = new RegExp(`\\b${table}\\s+as\\s+(\\w+)`, 'g');
  for (const match of source.matchAll(aliasRe)) {
    identifiers.add(match[1]!);
  }
  return [...identifiers];
}

/**
 * Tables this file passes to `.insert()` / `.update()` / `.delete()`.
 *
 * Matches both the bare identifier (`.update(webhooksTable)`) and a
 * namespace-qualified reference (`.insert(schema.webhooks)`) — the latter
 * has no current call site in this repo, but the check should not go blind
 * to it the moment one appears.
 *
 * Out of reach by construction: a raw `sql`` UPDATE (e.g.
 * `services/orgMergeCustomExecutors.ts`'s system-only `backup_configs`
 * repoint during an org merge) never matches `.insert/.update/.delete(`, so
 * this guard cannot see it. That's an accepted gap, not an oversight — org
 * merge runs in system context with no caller-scoped auth to gate on.
 */
function mutatedTables(source: string, tableNames: readonly string[]): string[] {
  return tableNames.filter((table) =>
    localIdentifiers(source, table).some((id) =>
      new RegExp(`\\.(insert|update|delete)\\(\\s*(?:\\w+\\.)?${id}\\s*[,)]`).test(source)
    )
  );
}

function collectSourceFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!full.endsWith('.ts')) continue;
      if (full.endsWith('.test.ts') || full.endsWith('.d.ts')) continue;
      files.push(full);
    }
  };
  walk(join(API_SRC, 'routes'));
  walk(join(API_SRC, 'services'));
  walk(join(API_SRC, 'jobs'));
  walk(join(API_SRC, 'workers'));
  // Non-core write surfaces that can still reach a governance table: modules
  // are self-contained feature packages (e.g. MCP-invite partner-bootstrap
  // tools) and extensions are the ee/ built-in extension host. Both are
  // optional dirs — skip silently if absent rather than requiring every
  // checkout to have them.
  for (const dir of ['modules', 'extensions']) {
    const full = join(API_SRC, dir);
    try {
      if (statSync(full).isDirectory()) walk(full);
    } catch {
      // dir doesn't exist — nothing to walk.
    }
  }
  return files.sort();
}

describe('site-ceiling write coverage (contract-site-ceiling-gate)', () => {
  it('every caller-facing governance-table write site consults the capability helper', () => {
    const violations: string[] = [];

    for (const file of collectSourceFiles()) {
      const source = readFileSync(file, 'utf8');
      const tables = mutatedTables(source, GOVERNANCE_TABLE_NAMES);
      if (tables.length === 0) continue;

      const rel = relative(API_SRC, file);
      if (rel in ALLOWED_WITHOUT_CEILING_CHECK) continue;
      if (source.includes(CAPABILITY_FN)) continue;

      violations.push(`${rel} mutates ${tables.join(', ')} without calling ${CAPABILITY_FN}()`);
    }

    expect(
      violations,
      `Site-ceiling write sites missing the ${CAPABILITY_FN}() gate.\n` +
        'Add the gate (403 + SITE_CEILING_WRITE_DENIED_MESSAGE), or, if the write genuinely ' +
        'cannot be reached by a site-restricted caller (e.g. a worker reloading by id in ' +
        'system context), add the file to ALLOWED_WITHOUT_CEILING_CHECK with a reason.\n' +
        violations.join('\n')
    ).toEqual([]);
  }, 30_000);

  it('the allowlist has no stale entries', () => {
    const stillMutating = new Set(
      collectSourceFiles()
        .filter((file) => mutatedTables(readFileSync(file, 'utf8'), GOVERNANCE_TABLE_NAMES).length > 0)
        .map((file) => relative(API_SRC, file))
    );

    const stale = Object.keys(ALLOWED_WITHOUT_CEILING_CHECK).filter((rel) => !stillMutating.has(rel));
    expect(stale, `Remove these from ALLOWED_WITHOUT_CEILING_CHECK: ${stale.join(', ')}`).toEqual([]);
  }, 30_000);

  it('every allowlist entry documents why it is exempt', () => {
    const undocumented = Object.entries(ALLOWED_WITHOUT_CEILING_CHECK)
      .filter(([, reason]) => reason.trim().length < 20)
      .map(([rel]) => rel);
    expect(undocumented).toEqual([]);
  });

  it('the ten call sites fixed by this contract carry the gate', () => {
    const fixed = [
      'routes/webhooks.ts',
      // Identity-tenant connection surfaces (M365 / Google Workspace).
      'routes/m365.ts',
      'routes/google.ts',
      'routes/m365CustomerGraphActions.ts',
      'routes/m365CustomerGraphRead.ts',
      'routes/alerts/channels.ts',
      'routes/softwarePolicies.ts',
      'routes/softwareInventory.ts',
      'routes/peripheralControl.ts',
      'routes/configurationPolicies/crud.ts',
      'routes/configurationPolicies/featureLinks.ts',
      'routes/pam.ts',
      'routes/backup/configs.ts',
      'routes/backup/profiles.ts',
      'services/aiToolsPeripherals.ts',
      'services/aiToolsConfigPolicy.ts',
      'services/aiToolsPolicyPrereqs.ts',
      'services/aiToolsCompliance.ts',
      'services/aiToolsAlerts.ts',
      'services/aiToolsFleet.ts',
      'services/aiToolsIntegrations.ts',
      // Monitor-definition writes (SEC facet a hardening): every writer
      // route and its AI-tool twin.
      'routes/monitorDefinitions.ts',
      'routes/monitorDefinitionsBulk.ts',
      'services/aiToolsMonitors.ts',
      // Org-wide user-risk policy (weights, thresholds, interventions).
      'routes/userRisk.ts',
      // Org-wide DNS allow/block policies (route + AI-tool twin).
      'routes/dnsSecurity.ts',
      'services/aiToolsDns.ts',
      // Organization-wide audit baselines.
      'routes/auditBaselines.ts',
    ];

    for (const rel of fixed) {
      const source = readFileSync(join(API_SRC, rel), 'utf8');
      expect(source.includes(CAPABILITY_FN), `${rel} lost its ${CAPABILITY_FN}() gate`).toBe(true);
    }
  });
});

/**
 * Site-ceiling gate contract §3/§7E — in-flight job protection. Three of the
 * ten governance tables (webhooks, softwarePolicies, backupConfigs) carry an
 * `approval_generation` column that every caller-facing write must bump, so
 * a job already queued against the OLD generation can tell it was
 * superseded (see `services/approvalGeneration.ts`).
 *
 * This is the SAME kind of mechanical, textual check as the capability-gate
 * guard above, on the orthogonal §3 axis: does the FILE that writes one of
 * these three tables also reference `approvalGeneration`? It cannot prove
 * every individual `.update().set()` call site in that file bumps it (a
 * file with multiple update sites, only some of which bump, still passes) —
 * only that the author was made to think about it. Real coverage comes from
 * the per-route/service tests that assert on the actual `.set()` payload
 * (e.g. `routes/webhooks.test.ts`, `services/aiToolsCompliance
 * .auditAndArming.test.ts`).
 */
describe('approval_generation bump coverage (contract-site-ceiling-gate §3/§7E)', () => {
  const GENERATION_TABLE_NAMES = ['webhooks', 'softwarePolicies', 'backupConfigs'] as const;
  const GENERATION_TOKEN = 'approvalGeneration';

  const ALLOWED_WITHOUT_GENERATION_BUMP: Record<string, string> = {
    // Worker-side delivery-outcome bookkeeping — never a governing edit
    // (enabled/url/secret/events) a queued job needs to detect. Same file,
    // same reasoning as its entry in ALLOWED_WITHOUT_CEILING_CHECK above.
    'services/webhookDeliveryRecord.ts':
      'updates only successCount/failureCount/lastDeliveryAt after a delivery attempt — never a governing edit a queued job needs to detect',
    // A probed capability of the destination, not a governing edit: a queued
    // backup needs no new approval because the destination learned it
    // supports a create-only condition.
    'services/backupStorageCapabilityProbe.ts':
      'records only a probed destination capability (provider_capabilities.conditionalWrites) — never a governing edit a queued job needs to detect',
  };

  it('every file that writes a generation-tracked table also references approvalGeneration', () => {
    const violations: string[] = [];

    for (const file of collectSourceFiles()) {
      const source = readFileSync(file, 'utf8');
      const tables = mutatedTables(source, GENERATION_TABLE_NAMES);
      if (tables.length === 0) continue;

      const rel = relative(API_SRC, file);
      if (rel in ALLOWED_WITHOUT_GENERATION_BUMP) continue;
      if (source.includes(GENERATION_TOKEN)) continue;

      violations.push(`${rel} writes ${tables.join(', ')} without referencing ${GENERATION_TOKEN}`);
    }

    expect(
      violations,
      `Write sites missing an ${GENERATION_TOKEN} bump (contract §3/§7E).\n` +
        'Bump it via services/approvalGeneration.ts\'s bumpApprovalGeneration(), or, if the write ' +
        'genuinely never needs to be detected by a queued job, add the file to ' +
        'ALLOWED_WITHOUT_GENERATION_BUMP with a reason.\n' +
        violations.join('\n')
    ).toEqual([]);
  }, 30_000);

  it('the generation-bump allowlist has no stale entries', () => {
    const stillMutating = new Set(
      collectSourceFiles()
        .filter((file) => mutatedTables(readFileSync(file, 'utf8'), GENERATION_TABLE_NAMES).length > 0)
        .map((file) => relative(API_SRC, file))
    );

    const stale = Object.keys(ALLOWED_WITHOUT_GENERATION_BUMP).filter((rel) => !stillMutating.has(rel));
    expect(stale, `Remove these from ALLOWED_WITHOUT_GENERATION_BUMP: ${stale.join(', ')}`).toEqual([]);
  }, 30_000);
});
