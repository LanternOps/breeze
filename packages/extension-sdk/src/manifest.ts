import { valid as validSemver, validRange } from 'semver';
import { z } from 'zod';

export const SUPPORTED_EXTENSION_CAPABILITIES = [
  'server.routes.v1',
  'server.agent-routes.v1',
  'server.jobs.v1',
  'server.ai-tools.v1',
  'server.db.rls.v1',
  'server.secrets.v1',
  'server.audit.v1',
  'web.pages.v1',
  'web.navigation.v1',
  'web.slots.v1',
] as const;

/**
 * Route namespaces already owned by the Breeze API.
 *
 * `apps/api/src/extensions/reservedRouteNamespaces.test.ts` DERIVES the core
 * mount list from apps/api/src/index.ts at test time and fails if a new core
 * mount isn't reserved here — this list is checked, not hand-trusted. (The test
 * lives over there because that file is its ground truth.)
 *
 * Exception: `api.route('/', subRouter)` mounts declare their segments in
 * another file and are reserved by hand; the same test pins which sub-routers
 * are root-mounted so a change there cannot slip past unnoticed.
 */
export const RESERVED_ROUTE_NAMESPACES = new Set([
  'access-reviews', 'accounting', 'action-intents', 'admin', 'agent-versions', 'agent-ws',
  'agents', 'agreements', 'ai', 'alert-templates', 'alerts', 'analytics', 'api-keys',
  'approvals', 'audit-baselines', 'audit-logs', 'auth', 'authenticator', 'automations', 'autopay',
  'backup', 'billing', 'billing-profiles', 'browser-security', 'business-calendars', 'c2c', 'catalog', 'changes',
  'circuits', 'cis',
  'client-ai', 'config', 'configuration-policies', 'connection-health', 'contracts',
  'custom-fields', 'deliverable-templates', 'deployments', 'desktop-ws', 'dev', 'device-groups',
  'devices', 'discovery', 'dns-security', 'docs', 'dr', 'edr', 'email', 'endpoint-messages', 'enrollment-keys',
  'events', 'ext', 'extensions', 'filters', 'fix-memory', 'fleet', 'flows', 'google', 'groups', 'helper',
  'huntress',
  'incidents', 'installer', 'integrations', 'internal', 'invoices', 'logs',
  'm365', 'maintenance', 'mcp', 'me', 'metrics', 'migration-windows', 'mobile', 'monitor-definitions',
  'monitoring', 'monitors', 'nav', 'network', 'notifications', 'oauth', 'oem-updates', 'office-addin',
  'onedrive', 'orgs',
  'pam', 'partner', 'partner-api', 'partner-service-principals', 'partners',
  'patch-policies', 'patches', 'pax8',
  'peripherals', 'permissions', 'playbooks', 'plugins', 'policies',
  'portal', 'pre-assignment', 'psa', 'quotes', 'reliability', 'remediation-suggestions',
  'remote', 'reports', 'roles', 's', 's1', 'scim', 'script-library', 'scripts',
  'search', 'security', 'sensitive-data', 'service-catalog', 'service-principals', 'settings',
  'snmp', 'software',
  'software-inventory', 'software-policies', 'sso', 'support',
  'system', 'system-tools', 'tags', 'tenant-variables', 'third-party-catalog',
  'ticket-approval-requests', 'ticket-categories', 'ticket-checklist-templates', 'ticket-config', 'ticket-forms', 'ticket-imports',
  'ticket-response-templates', 'ticket-routing-rules', 'ticketing', 'tickets', 'time-entries', 'time-status', 'tool-sources', 'topology', 'trust', 'trust-page-template', 'tunnel-http', 'tunnel-ws',
  'tunnels', 'unifi', 'update-rings', 'user-risk', 'users', 'verify', 'viewers',
  'vnc-exchange', 'vnc-viewer', 'vulnerabilities', 'webhooks', 'wisp',
]);

export const SHARED_TABLE_ALLOWLIST: ReadonlySet<string> = new Set(['memory_blocks']);

export const TENANT_SCOPE_COLUMNS: readonly string[] = [
  'org_id',
  'partner_id',
  'site_id',
  'device_id',
];

const NAME_RE = /^[a-z][a-z0-9-]{1,31}$/;
const IDENTIFIER_RE = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
const CUSTOM_ELEMENT_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/;

function isSafeRelativePath(value: string): boolean {
  if (value.startsWith('/') || value.includes('\\')) return false;
  const segments = value.split('/');
  return segments.every((segment) => (
    segment !== ''
    && segment !== '.'
    && segment !== '..'
    && /^[A-Za-z0-9._-]+$/.test(segment)
  ));
}

const nonemptyString = z.string().trim().min(1);
const identifier = z.string().regex(IDENTIFIER_RE);
const semver = z.string().refine((value) => validSemver(value) !== null, {
  message: 'must be a valid semantic version',
});
const semverRange = nonemptyString.refine((value) => validRange(value) !== null, {
  message: 'must be a valid semantic-version range',
});
const safeRelativePath = z.string().min(1).refine(isSafeRelativePath, {
  message: 'must be a safe relative path without traversal or backslashes',
});
const safeJavaScriptPath = safeRelativePath.refine((value) => /\.(?:c|m)?js$/.test(value), {
  message: 'must point to a .js, .cjs, or .mjs file',
});
const absoluteWebPath = z
  .string()
  .regex(/^\/[a-zA-Z0-9\-_./]*$/, { message: 'must be an absolute web path' })
  .refine((value) => !value.split('/').includes('..'), { message: 'must not traverse parent paths' });
/**
 * A `web.pages[].path` or `web.navigation[].path`. It is relative to the
 * extension: `/sources` is served at `/extensions/<name>/sources`, and the
 * host adds the `/extensions/<name>` prefix itself (sidebar links) or strips
 * it (the page route). A path whose first segment is `extensions` repeats
 * that prefix, so it is rejected (#13372).
 */
const extensionRelativeWebPath = absoluteWebPath.refine(
  (value) => value.split('/')[1] !== 'extensions',
  {
    message: 'must be relative to the extension (e.g. "/dashboard"); the host adds the /extensions/<name> prefix',
  },
);

function uniqueBy<T>(values: readonly T[], key: (value: T) => string | undefined): boolean {
  const seen = new Set<string>();
  for (const value of values) {
    const current = key(value);
    if (current === undefined) continue;
    if (seen.has(current)) return false;
    seen.add(current);
  }
  return true;
}

/** A bare SQL column name — no expressions, no quoting (spliced as an identifier). */
const SQL_COLUMN_RE = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * How org MERGE treats one of the extension's org-cascade tables (#4165).
 *
 * A strict subset of the host's `OrgMergePolicy` union: only the kinds the
 * generic merge engine executes from data alone. `custom` (needs a host-side
 * executor), `derived`/`follows-parent` (describe core FK/trigger shapes) and
 * `loser-shell`/`blocks-merge` (host-owned semantics) are not declarable.
 * A dedupe key is plain column names only — manifests never contribute SQL
 * expressions or predicates to the merge statements.
 *
 * - `repoint`            UPDATE org_id loser → survivor (no org-scoped unique index can collide)
 * - `keep-survivor`      singleton per org (UNIQUE/PK on org_id): the survivor's row wins
 * - `repoint-dedupe`     drop loser rows colliding with a survivor row on `key` (optionally only
 *                        among rows matching `where`, for a partial unique index), repoint the rest
 * - `leave-for-erasure`  rows stay with the loser shell and are erased with it
 */
const orgMergePolicySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('repoint') }).strict(),
  z.object({ kind: z.literal('keep-survivor') }).strict(),
  z.object({
    kind: z.literal('repoint-dedupe'),
    key: z.array(z.string().regex(SQL_COLUMN_RE)).min(1).refine(
      (key) => new Set(key).size === key.length && !key.includes('org_id'),
      { message: 'key columns must be unique and must not include org_id (the org is implicit)' },
    ),
    /**
     * Mirror of a PARTIAL unique index's predicate, restricted to
     * `column IN (<literals>)` — only rows matching it (on both sides) are
     * considered colliding. Without it a partial index's out-of-predicate
     * rows would be dropped instead of repointed. Values are bare lowercase
     * literals (enum labels / status strings), never SQL.
     */
    where: z.object({
      column: z.string().regex(SQL_COLUMN_RE),
      in: z.array(z.string().regex(/^[a-z0-9_]{1,63}$/)).min(1),
    }).strict().optional(),
  }).strict(),
  z.object({ kind: z.literal('leave-for-erasure'), note: nonemptyString }).strict(),
]);

const tenancySchema = z.object({
  orgCascadeDeleteTables: z.array(z.string()).default([]),
  /**
   * One merge policy per `orgCascadeDeleteTables` entry. Optional at parse
   * time (like `orgExportColumns`); completeness is enforced by the host when
   * it builds the merge registry, which fails closed on a missing entry.
   */
  orgMergePolicies: z.record(z.string(), orgMergePolicySchema).default({}),
  orgExportColumns: z.record(
    z.string(),
    z.object({
      include: z.array(z.string()),
      exclude: z.array(z.string()),
    }).strict(),
  ).default({}),
  deviceCascadeDeleteTables: z.array(z.string()).default([]),
  deviceOrgDenormalizedTables: z.array(z.string()).default([]),
  deviceOrgMoveDeleteTables: z.array(z.string()).optional(),
  nonTenantTables: z.array(z.string()).optional(),
  /**
   * Install scoping. RESERVED — the host has no per-org install gate: it
   * removed `extension_org_installs` and every dispatch path that read it, so
   * every loaded extension is effectively server-scoped and
   * `ExtensionRuntimeContext.tenancy.installedOrgs()` always throws. The field
   * stays in the v1 wire schema (which is `.strict()`, so removing it would
   * reject manifests that declare it) but declaring 'org' buys nothing today.
   * Do not treat it as an authorization control.
   */
  installScope: z.enum(['server', 'org']).default('server'),
}).strict();

const pageSchema = z.object({
  id: identifier.optional(),
  path: extensionRelativeWebPath,
  element: z.string().regex(CUSTOM_ELEMENT_RE),
}).strict();

const navigationSchema = z.object({
  id: identifier.optional(),
  label: nonemptyString,
  path: extensionRelativeWebPath,
  order: z.number().int().finite().optional(),
}).strict();

const slotSchema = z.object({
  id: identifier.optional(),
  slot: identifier,
  contractVersion: z.number().int().positive(),
  element: z.string().regex(CUSTOM_ELEMENT_RE),
  label: nonemptyString.optional(),
  order: z.number().int().finite().optional(),
}).strict();

const webSchema = z.object({
  entry: safeJavaScriptPath,
  pages: z.array(pageSchema),
  navigation: z.array(navigationSchema),
  slots: z.array(slotSchema),
}).strict();

const jobSchema = z.object({
  name: identifier,
  cron: nonemptyString,
}).strict();

const aiToolSchema = z.object({
  name: identifier,
}).strict();

const capabilitySchema = z.enum(SUPPORTED_EXTENSION_CAPABILITIES);

const manifestSchemaV1 = z.object({
  apiVersion: z.literal('breeze.extensions/v1'),
  name: z.string().regex(NAME_RE).refine((name) => name !== 'plugins', {
    message: '"plugins" collides with the existing plugin-catalog feature',
  }),
  version: semver,
  routeNamespace: z.string().regex(NAME_RE).refine(
    (namespace) => !RESERVED_ROUTE_NAMESPACES.has(namespace),
    { message: 'routeNamespace collides with a core /api/v1 mount' },
  ),
  requires: z.object({
    breeze: semverRange,
    serverSdk: semverRange,
    webSdk: semverRange.optional(),
    capabilities: z.array(capabilitySchema).refine(
      (capabilities) => new Set(capabilities).size === capabilities.length,
      { message: 'capabilities must be unique' },
    ),
  }).strict(),
  server: z.object({ entry: safeJavaScriptPath }).strict(),
  web: webSchema.optional(),
  migrationsDir: safeRelativePath.default('migrations'),
  schemaCompatibilityFloor: semver,
  publicRoutes: z.array(
    z.string()
      .regex(/^\/[a-zA-Z0-9\-_./]*(\/\*)?$/, {
        message: 'publicRoutes entries must be absolute sub-paths like "/health" or "/webhooks/*"',
      })
      .refine((path) => !path.split('/').some((segment) => segment === '.' || segment === '..'), {
        message: 'publicRoutes entries may not contain "." or ".." path segments',
      })
      .refine((path) => path !== '/' && path !== '/*', {
        message: 'publicRoutes may not blanket the whole namespace',
      })
      .refine((path) => path !== '/agent' && !path.startsWith('/agent/'), {
        message: 'publicRoutes may not expose /agent/ paths',
      }),
  ).optional(),
  agentRoutes: z.boolean().optional(),
  // TODO(runtime-platform): carry legacy helperRoutes forward as capability
  // 'server.helper-routes.v1' (see internal/plans/2026-07-18-workspace-finder-phase3-plan.md).
  jobs: z.array(jobSchema),
  aiTools: z.array(aiToolSchema),
  tenancy: tenancySchema.default({
    orgCascadeDeleteTables: [],
    orgExportColumns: {},
    orgMergePolicies: {},
    deviceCascadeDeleteTables: [],
    deviceOrgDenormalizedTables: [],
    installScope: 'server',
  }),
}).strict().superRefine((manifest, ctx) => {
  if (manifest.web && !manifest.requires.webSdk) {
    ctx.addIssue({ code: 'custom', path: ['requires', 'webSdk'], message: 'webSdk is required when web is declared' });
  }
  if (!uniqueBy(manifest.jobs, (job) => job.name)) {
    ctx.addIssue({ code: 'custom', path: ['jobs'], message: 'job names must be unique' });
  }
  if (!uniqueBy(manifest.aiTools, (tool) => tool.name)) {
    ctx.addIssue({ code: 'custom', path: ['aiTools'], message: 'AI tool names must be unique' });
  }
  if (manifest.web && (
    !uniqueBy(manifest.web.pages, (page) => page.id)
    || !uniqueBy(manifest.web.pages, (page) => page.path)
  )) {
    ctx.addIssue({ code: 'custom', path: ['web', 'pages'], message: 'page declarations must be unique' });
  }
  if (manifest.web && (
    !uniqueBy(manifest.web.slots, (slot) => slot.id)
    || !uniqueBy(manifest.web.slots, (slot) => `${slot.slot}:${slot.element}`)
  )) {
    ctx.addIssue({ code: 'custom', path: ['web', 'slots'], message: 'slot declarations must be unique' });
  }

  const tenantTables = [
    ...manifest.tenancy.orgCascadeDeleteTables,
    ...manifest.tenancy.deviceCascadeDeleteTables,
    ...manifest.tenancy.deviceOrgDenormalizedTables,
    ...(manifest.tenancy.deviceOrgMoveDeleteTables ?? []),
  ];
  const nonTenantTables = manifest.tenancy.nonTenantTables ?? [];
  for (const table of [...tenantTables, ...nonTenantTables]) {
    if (!SHARED_TABLE_ALLOWLIST.has(table) && !table.startsWith(`${manifest.name}_`)) {
      ctx.addIssue({ code: 'custom', path: ['tenancy'], message: `table "${table}" must be prefixed "${manifest.name}_" (or be an allowlisted shared table)` });
    }
  }
  const orgCascade = new Set(manifest.tenancy.orgCascadeDeleteTables);
  for (const table of Object.keys(manifest.tenancy.orgMergePolicies)) {
    if (!orgCascade.has(table)) {
      ctx.addIssue({ code: 'custom', path: ['tenancy', 'orgMergePolicies', table], message: `table "${table}" has a merge policy but is not in tenancy.orgCascadeDeleteTables` });
    }
  }
  const tenantSet = new Set(tenantTables);
  for (const table of nonTenantTables) {
    if (tenantSet.has(table)) {
      ctx.addIssue({ code: 'custom', path: ['tenancy'], message: `table "${table}" is declared in BOTH a tenancy array and tenancy.nonTenantTables` });
    }
  }
});

export type ExtensionCapability = (typeof SUPPORTED_EXTENSION_CAPABILITIES)[number];
type ParsedExtensionTenancyDeclaration = z.infer<typeof tenancySchema>;
export type ExtensionTenancyDeclaration =
  Omit<ParsedExtensionTenancyDeclaration, 'orgExportColumns' | 'orgMergePolicies' | 'installScope'>
  & Partial<Pick<ParsedExtensionTenancyDeclaration, 'orgExportColumns' | 'orgMergePolicies' | 'installScope'>>;

export type ExtensionOrgMergePolicy = z.infer<typeof orgMergePolicySchema>;

type ParsedExtensionManifestV1 = z.infer<typeof manifestSchemaV1>;
export type ExtensionManifestV1 =
  Omit<ParsedExtensionManifestV1, 'tenancy'>
  & { tenancy: ExtensionTenancyDeclaration };

export function parseExtensionManifestV1(raw: unknown): ExtensionManifestV1 {
  try {
    return manifestSchemaV1.parse(raw);
  } catch (error) {
    if (error instanceof z.ZodError) throw new Error(z.prettifyError(error));
    throw error;
  }
}

/**
 * Non-throwing counterpart to {@link parseExtensionManifestV1}. Returns the raw
 * Zod result so callers (e.g. the conformance testkit) can enumerate every issue
 * with its structured `path`/`code`, rather than a flattened, prettified string.
 */
export function safeParseExtensionManifestV1(
  raw: unknown,
): z.ZodSafeParseResult<ExtensionManifestV1> {
  return manifestSchemaV1.safeParse(raw);
}
