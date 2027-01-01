/**
 * CONTRACT TEST — organization-keyed configuration writers, and writers that
 * grant standing access to an organization, never target a Breeze-managed
 * org: the holding org (`unassigned_pool`) or the partner's hidden Quick
 * Support org (`quick_support`).
 *
 * These routes, services and AI/MCP tools bind an external tenant, customer,
 * site or account to a Breeze organization the caller names, write
 * configuration owned by it (SSO providers, webhooks, PAM rules, alert
 * channels, backup configs and SLAs, device provisioning, DNS filtering,
 * client AI, portal sign-in tenants), or grant standing access to it (API
 * keys, service principals, customer portal users and their sign-in
 * settings, contacts). For partner callers the holding org is already out of
 * reach, but `canAccessOrg` is true for it under system scope, and the Quick
 * Support org is in every partner member's accessible set (including members
 * limited to selected customers). So each writer (or the helper or service it
 * calls) must refuse both with the shared classification:
 * `managedOrgRefusal(orgId)`, or `managedOrgRefusalForType` /
 * `isHiddenOrgType` when it has already read the target's type.
 *
 * Source-level, and per writer, not per file:
 *   - ROUTE_WRITERS: for each listed route file, EVERY non-GET handler is
 *     named, either in `guarded` (its handler body calls one of
 *     GUARD_FUNCTIONS, an explicit list of functions each named with its
 *     module, and uses the result) or in `exempt` with the reason it may run
 *     on a managed org. A new handler in a listed file, or a guarded one that
 *     loses its guard, fails. Registrations through `.on()`, chained calls
 *     and template-literal paths are parsed; a sub-router a listed file
 *     mounts with `.route()` must be listed too;
 *   - SERVICE_WRITERS: named functions and AI tools whose org comes through a
 *     helper the route parser cannot see; each must call the guard;
 *   - discovery: every route file that takes an org id from the request
 *     (body/query/param, resolveScopedOrgId) AND writes a config-shaped table
 *     must be in ROUTE_WRITERS (so every handler in it is classified) or in
 *     DISCOVERED_EXEMPT with a reason; the discovered count is pinned;
 *   - `isHoldingOrg`, the holding-org-only refusal these writers used to
 *     call, is called nowhere outside HOLDING_ONLY_ALLOWED.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import { dirname, join, relative, resolve } from 'path';

const SRC = resolve(import.meta.dirname, '..');

const strip = (text: string) => text
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .filter((line) => !line.trim().startsWith('//'))
  .join('\n');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (full.endsWith('.ts') && !full.endsWith('.test.ts') && !full.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

const SOURCES = walk(SRC)
  .map((full) => ({ file: relative(SRC, full).replace(/\\/g, '/'), code: strip(readFileSync(full, 'utf8')) }))
  .filter(({ file }) => !file.startsWith('__tests__/'));
const sourceOf = (file: string) => {
  const found = SOURCES.find((s) => s.file === file);
  if (!found) throw new Error(`${file} not found`);
  return found.code;
};

// ── Top-level function bodies, and the guard functions ──────────────────────

const DECL = /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*[(<]|^(?:export\s+)?const\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*(?::[^=]*)?=>/;

/** name -> body of each top-level function or arrow const of that name. */
function topLevelFunctions(code: string): Array<{ name: string; body: string }> {
  const out: Array<{ name: string; body: string }> = [];
  let cur: { name: string; lines: string[] } | null = null;
  const flush = () => { if (cur) out.push({ name: cur.name, body: cur.lines.join('\n') }); cur = null; };
  for (const line of code.split('\n')) {
    const m = line.match(DECL);
    if (m || (/^\S/.test(line) && !/^[})\]]/.test(line))) flush();
    if (m) cur = { name: (m[1] ?? m[2])!, lines: [line] };
    else if (cur) cur.lines.push(line);
  }
  flush();
  return out;
}

/**
 * The guard functions, each named with the module that defines it. A handler
 * refuses a managed org only if it calls one of these, as a plain call (not a
 * method of the same name on some other object) whose result is used, and the
 * name resolves to that module: defined in the handler's own file, or
 * imported from it. A listed helper must itself call a listed guard (checked
 * below). Add a helper here on purpose, never by name matching.
 */
const GUARD_FUNCTIONS: ReadonlyArray<{ module: string; name: string; recordsRefusal?: string; throwsRefusal?: true }> = [
  { module: 'services/unassignedPool/protectedOrg.ts', name: 'managedOrgRefusal' },
  { module: 'services/unassignedPool/protectedOrg.ts', name: 'managedOrgRefusalForType' },
  { module: 'services/unassignedPool/visibility.ts', name: 'isHiddenOrgType' },
  // Route helpers that resolve the request's org and return the refusal.
  { module: 'routes/orgPortalSettings.ts', name: 'resolveWritableOrg' },
  { module: 'routes/orgPortalUsers.ts', name: 'resolveWritableOrg' },
  { module: 'routes/orgContacts.ts', name: 'resolveWritableOrg' },
  { module: 'routes/orgContacts.ts', name: 'resolveWritableContactOrg' },
  { module: 'routes/softwareInventory.ts', name: 'resolveInventoryWriteOrg' },
  // Service entry points that refuse inside.
  // Throw the refusal (protectedOrg()), so a bare call refuses.
  { module: 'services/portalEntraTenantProof.ts', name: 'proveEntraTenantFromM365Connection', throwsRefusal: true },
  { module: 'services/portalEntraTenantProof.ts', name: 'recordEntraTenantProof', throwsRefusal: true },
  { module: 'services/orgImport/index.ts', name: 'previewOrgImport' },
  { module: 'services/orgImport/index.ts', name: 'commitOrgImport' },
  {
    module: 'services/orgImport/index.ts',
    name: 'annotateGroups',
    recordsRefusal: 'deriveGroupAnnotation records the refusal on each row group, which preview and commit read',
  },
  { module: 'services/orgImport/index.ts', name: 'deriveGroupAnnotation' },
  // Throws the refusal (a 409 service error), so a bare call refuses.
  { module: 'services/ticketConfigService.ts', name: 'assertCustomerDomainOrg', throwsRefusal: true },
];
const BASE_GUARD_MODULES = new Set(['services/unassignedPool/protectedOrg.ts', 'services/unassignedPool/visibility.ts']);

/** Resolves a relative import specifier of `file` to a source file path. */
function resolveImport(file: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = join(dirname(file), spec).replace(/\\/g, '/').replace(/\.js$/, '');
  for (const candidate of [`${base}.ts`, `${base}/index.ts`]) {
    if (SOURCES.some((s) => s.file === candidate)) return candidate;
  }
  return null;
}

/** local name -> { module, imported name } for every named import of `file`. */
function importsOf(file: string, code: string): Map<string, { module: string; name: string }> {
  const out = new Map<string, { module: string; name: string }>();
  for (const m of code.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    const module = resolveImport(file, m[2]!);
    if (!module) continue;
    for (const part of m[1]!.split(',')) {
      const [imported, local] = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/);
      if (imported) out.set((local ?? imported).trim(), { module, name: imported.trim() });
    }
  }
  return out;
}

/** The guard functions callable by bare name in `file`, as local names. */
function guardsIn(file: string, code: string): Array<{ local: string; guard: (typeof GUARD_FUNCTIONS)[number] }> {
  const imports = importsOf(file, code);
  const out: Array<{ local: string; guard: (typeof GUARD_FUNCTIONS)[number] }> = [];
  for (const g of GUARD_FUNCTIONS) {
    if (g.module === file) out.push({ local: g.name, guard: g });
    for (const [local, target] of imports) {
      if (target.module === g.module && target.name === g.name) out.push({ local, guard: g });
    }
  }
  return out;
}

const guardNamesIn = (file: string, code: string) => guardsIn(file, code).map((g) => g.local);

const escapeName = (name: string) => name.replace(/\$/g, '\\$');

/** A plain call of `name` (not another object's method of that name). */
const plainCall = (body: string, name: string) => new RegExp(`(?<![.\\w$])${escapeName(name)}\\(`).test(body);

/**
 * True when `body` calls `name` as a plain call whose result is used: not
 * `x.name(` (another object's method), not a bare statement
 * `[await] name(...);` that discards the refusal, and not a result assigned
 * to a name that no later condition, return or operator reads.
 */
function callsUsing(body: string, name: string): boolean {
  const n = escapeName(name);
  for (const m of body.matchAll(new RegExp(`(?<![.\\w$])${n}\\(`, 'g'))) {
    const before = body.slice(0, m.index!).replace(/\s*(?:await\s+)?$/, '');
    // A call that starts a statement discards the refusal.
    if (before.length === 0 || ';{}'.includes(before.slice(-1))) continue;
    const assigned = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=$/.exec(before.trimEnd());
    if (assigned) {
      const v = `(?<![.\\w$])${escapeName(assigned[1]!)}\\b`;
      const after = body.slice(m.index!);
      const decides = new RegExp(`\\bif\\s*\\([^)]*${v}|\\breturn\\b[^;]*${v}|${v}\\s*(?:\\?|&&|\\|\\|)`);
      if (!decides.test(after)) continue;
    }
    return true;
  }
  return false;
}

/** Index just past the group opened at `open` (`(` or `{`), or -1 when unclosed. */
function closeOf(text: string, open: number): number {
  const [o, c] = text[open] === '{' ? ['{', '}'] : ['(', ')'];
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === o) depth++;
    else if (text[i] === c && --depth === 0) return i + 1;
  }
  return -1;
}

/** Whether the statement after an if condition ending at `end` returns or throws. */
function consequentExits(text: string, end: number): boolean {
  const lead = end + /^\s*/.exec(text.slice(end))![0].length;
  if (text[lead] === '{') {
    const close = closeOf(text, lead);
    return /\b(?:return|throw)\b/.test(text.slice(lead, close < 0 ? text.length : close));
  }
  return /^(?:return|throw)\b/.test(text.slice(lead));
}

/** Every `if (cond)` of `text`: where it starts and where its condition ends. */
function ifConditions(text: string): Array<{ start: number; open: number; end: number }> {
  return [...text.matchAll(/\bif\s*\(/g)].flatMap((m) => {
    const open = m.index! + m[0].length - 1;
    const end = closeOf(text, open);
    return end < 0 ? [] : [{ start: m.index!, open, end }];
  });
}

/** Offset of the first `.insert(` / `.update(` in `body`, or Infinity. */
function firstWriteIn(body: string): number {
  const at = body.search(/\.\s*(?:insert|update)\s*\(/);
  return at < 0 ? Infinity : at;
}

/**
 * True when `body` calls `name` as a plain call and its result decides an
 * early exit before the first `.insert(` / `.update(` of the body: the call
 * sits in an `if (…)` condition whose branch returns or throws, or its
 * result is returned, or it is assigned to a name that such an `if (…)` or a
 * `return` reads. A result that only feeds a log line, or a decision made
 * after the first write, does not count.
 */
function refusesBeforeWrite(body: string, name: string): boolean {
  const firstWrite = firstWriteIn(body);
  const ifs = ifConditions(body);
  const exitIf = (pattern: RegExp, from: number) => ifs.find((i) => i.start >= from
    && pattern.test(body.slice(i.open, i.end)) && consequentExits(body, i.end));
  for (const m of body.matchAll(new RegExp(`(?<![.\\w$])${escapeName(name)}\\(`, 'g'))) {
    const at = m.index!;
    if (at >= firstWrite) break;
    const before = body.slice(0, at).replace(/\s*(?:await\s+)?$/, '');
    // Inside an `if (…)` condition whose branch exits.
    const enclosing = ifs.filter((i) => i.open < at && at < i.end).pop();
    if (enclosing && consequentExits(body, enclosing.end) && enclosing.end <= firstWrite) return true;
    // Returned directly.
    if (/\breturn$/.test(before)) return true;
    // Part of the value a declaration assigns (directly, or through a
    // conditional), and that name decides an exit before the first write.
    const statement = before.slice(Math.max(...[';', '{', '}'].map((ch) => before.lastIndexOf(ch))) + 1).trim();
    const assigned = /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=/.exec(statement);
    if (!assigned) continue;
    const v = new RegExp(`(?<![.\\w$])${escapeName(assigned[1]!)}\\b`);
    const decidingIf = exitIf(v, at);
    const returnAt = [...body.slice(at).matchAll(/\breturn\b[^;]*/g)]
      .find((r) => v.test(r[0]))?.index;
    const decision = Math.min(decidingIf?.start ?? Infinity, returnAt === undefined ? Infinity : at + returnAt);
    if (decision < firstWrite) return true;
  }
  return false;
}

/** Whether `body`, in `file`, refuses a managed org through a listed guard. */
function refusesIn(file: string, code: string, body: string): boolean {
  const firstWrite = firstWriteIn(body);
  return guardsIn(file, code).some(({ local, guard }) => {
    if (!guard.throwsRefusal) return refusesBeforeWrite(body, local);
    // A guard that throws refuses with a bare call, made before the first write.
    const call = new RegExp(`(?<![.\\w$])${escapeName(local)}\\(`).exec(body);
    return call !== null && call.index < firstWrite;
  });
}

const ROUTE_METHODS = 'get|post|put|patch|delete';

/** String constants of a file (`const BASE = '/x'`), for template-literal paths. */
function stringConstants(code: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of code.matchAll(/\bconst\s+([A-Za-z0-9_$]+)\s*=\s*(['"`])([^'"`$]*)\2/g)) out.set(m[1]!, m[3]!);
  return out;
}

/**
 * Every route registration in a file, `METHOD /path`, with its handler text:
 * `<x>.post('/path'`, a chained `).patch('/path'`, `<x>.on('PATCH', '/path'`,
 * and template-literal paths built from the file's string constants. A
 * handler's text ends at the next registration or the next top-level
 * declaration, so a helper defined after the last handler is not part of it.
 */
function routeHandlers(code: string): Array<{ key: string; body: string }> {
  const constants = stringConstants(code);
  const re = new RegExp(
    `(?:[A-Za-z0-9_$)]\\s*\\.\\s*(${ROUTE_METHODS})\\(|\\.\\s*on\\(\\s*['"](GET|POST|PUT|PATCH|DELETE)['"]\\s*,)\\s*(?:(['"\`])([^'"\`]*)\\3|([A-Za-z_$][A-Za-z0-9_$]*)\\s*,)`,
    'gi',
  );
  // The literal path, or the value of the string constant named as the path.
  const rawPath = (m: RegExpMatchArray) => m[4] ?? constants.get(m[5]!) ?? '';
  const matches = [...code.matchAll(re)].filter((m) => {
    const path = rawPath(m);
    return path.startsWith('/') || path.startsWith('${');
  });
  return matches.map((m, i) => {
    // A constant the parser cannot read (a loop variable) stays as `${name}`.
    const path = rawPath(m).replace(/\$\{([A-Za-z0-9_$]+)\}/g, (all, name: string) => constants.get(name) ?? all);
    const end = matches[i + 1]?.index ?? code.length;
    let body = code.slice(m.index!, end);
    const decl = body.slice(1).search(/\n(?:export\s+)?(?:async\s+)?function\b|\n(?:export\s+)?(?:const|let|class)\s/);
    if (decl >= 0) body = body.slice(0, decl + 1);
    return { key: `${(m[1] ?? m[2])!.toUpperCase()} ${path}`, body };
  });
}

/** Sub-routers a file mounts: `.route('/x', ident)` -> the imported file. */
function mountedSubRouters(file: string, code: string): Array<{ ident: string; file: string | null }> {
  const imports = importsOf(file, code);
  return [...code.matchAll(/\.\s*route\(\s*['"`][^'"`]*['"`]\s*,\s*([A-Za-z0-9_$]+)\s*\)/g)].map((m) => ({
    ident: m[1]!,
    file: imports.get(m[1]!)?.module ?? null,
  }));
}

// ── Exemption reasons ───────────────────────────────────────────────────────

const REMOVES = 'removes the configuration or access; stays allowed so rows written before the refusal can be cleared';
const EXERCISES = 'exercises the stored configuration (test, sync, retry) without changing it or whom it reaches';
const PARTNER_LEVEL = 'writes a partner-level row, not one owned by an organization';
const USER_FLOW = 'a signed-in user\'s own sign-in or linking step, not organization configuration';
const DRY_RUN = 'a preview that writes nothing';
const OPERATIONAL = 'acts on a device or a pending request, not on organization configuration';
const IMPORT_FILTERED = 'the importer resolves organizations through a snapshot that leaves Breeze-managed orgs out (services/contacts/import.ts)';
const PUBLIC_INBOUND = 'an inbound delivery from the vendor, authenticated by its own secret';
const PSA_PARTNER_WIDE = 'acts only on a partner-wide PSA connection; loadTarget refuses an org-owned one';
const CLIENT_AI_CONTENT = 'prompt-template text, not access or a binding; it reaches only users the org\'s AI for Office tenant mapping admits, and that mapping and the org\'s client AI policy are refused for a managed org (routes/clientAi/admin.ts)';

interface RouteWriterSpec {
  /** Handlers that must refuse a Breeze-managed org. */
  guarded: string[];
  /** Handlers allowed on a managed org, with the reason. */
  exempt?: Record<string, string>;
}

/** Every listed route file: every non-GET handler classified. */
const ROUTE_WRITERS: Record<string, RouteWriterSpec> = {
  'routes/huntress.ts': {
    guarded: ['POST /organizations/map'],
    exempt: {
      'POST /webhook': PUBLIC_INBOUND,
      'POST /integration': PARTNER_LEVEL,
      'DELETE /integration': PARTNER_LEVEL,
      'POST /sync': EXERCISES,
    },
  },
  'routes/sentinelOne.ts': {
    guarded: ['POST /organizations/map'],
    exempt: {
      'POST /integration': PARTNER_LEVEL,
      'DELETE /integration': PARTNER_LEVEL,
      'POST /isolate': OPERATIONAL,
      'POST /threat-action': OPERATIONAL,
      'POST /sync': EXERCISES,
    },
  },
  // Mounted by routes/psa.ts. A path built from a loop variable keeps its
  // `${...}` in the key.
  'routes/psaAlertTicketing.ts': {
    guarded: [],
    exempt: {
      'PUT /:id/alert-ticketing': PSA_PARTNER_WIDE,
      'POST /:id/alert-ticketing/redrive': PSA_PARTNER_WIDE,
      'POST /ticket-mappings/:id/${action}': PSA_PARTNER_WIDE,
    },
  },
  'routes/psa.ts': {
    guarded: [
      'POST /connections',
      'PATCH /connections/:id',
      'POST /connections/:id/test',
      'POST /connections/:id/status',
      'POST /connections/:id/import/preview',
      'POST /connections/:id/import',
    ],
    exempt: {
      'DELETE /connections/:id': REMOVES,
      'POST /connections/:id/sync': EXERCISES,
    },
  },
  'routes/clientAi/admin.ts': {
    guarded: ['PUT /orgs/:orgId/tenant-mapping', 'PUT /orgs/:orgId/policy'],
    exempt: { 'DELETE /orgs/:orgId/tenant-mapping': REMOVES },
  },
  // Mounted by routes/clientAi/admin.ts.
  'routes/clientAi/adminAddins.ts': { guarded: [] },
  'routes/clientAi/adminOrgs.ts': { guarded: [] },
  'routes/clientAi/adminUsage.ts': { guarded: [] },
  'routes/clientAi/adminSessions.ts': {
    guarded: [],
    exempt: {
      'POST /sessions/:id/flag': 'marks an existing chat session for review; grants nothing and changes no configuration',
      'DELETE /sessions/:id/flag': REMOVES,
    },
  },
  'routes/clientAi/adminTemplates.ts': {
    guarded: [],
    exempt: {
      'POST /templates': CLIENT_AI_CONTENT,
      'PUT /templates/:id': CLIENT_AI_CONTENT,
      'DELETE /templates/:id': REMOVES,
    },
  },
  'routes/m365.ts': {
    guarded: ['POST /connection'],
    exempt: { 'DELETE /connection': REMOVES },
  },
  'routes/m365CustomerGraphRead.ts': {
    guarded: [
      'POST /connections/customer-graph-read/consent',
      'POST /connections/customer-graph-read/consent/continue',
      'POST /connections/:id/upgrade-consent',
    ],
    exempt: {
      'POST /connections/customer-graph-read/consent/cancel': REMOVES,
      'POST /connections/:id/retest': EXERCISES,
      'POST /connections/:id/sync': EXERCISES,
      'POST /connections/:id/disconnect': REMOVES,
    },
  },
  'routes/m365CustomerGraphActions.ts': {
    guarded: [
      'POST /connections/consent',
      'POST /connections/consent/continue',
      'POST /connections/:id/upgrade-consent',
    ],
    exempt: {
      'POST /connections/consent/cancel': REMOVES,
      'POST /connections/:id/retest': EXERCISES,
      'POST /connections/:id/disconnect': REMOVES,
    },
  },
  'routes/c2c/connections.ts': {
    guarded: ['POST /connections'],
    exempt: { 'DELETE /connections/:id': REMOVES, 'POST /connections/:id/test': EXERCISES },
  },
  // The consent URL is a GET that starts the connection; it is pinned here.
  'routes/c2c/m365Auth.ts': { guarded: ['GET /m365/consent-url'] },
  'routes/google.ts': {
    guarded: ['POST /connection'],
    exempt: { 'DELETE /connection': REMOVES },
  },
  'routes/dnsSecurity.ts': {
    guarded: ['POST /integrations', 'PATCH /integrations/:id', 'POST /policies', 'PATCH /policies/:id/domains'],
    exempt: { 'DELETE /integrations/:id': REMOVES, 'POST /integrations/:id/sync': EXERCISES },
  },
  // W12 (#6782): the default allow/blocklist config-policy writes live in
  // services/softwareInventoryPolicy.ts; the route refuses before calling it.
  'routes/softwareInventory.ts': { guarded: ['POST /approve', 'POST /deny', 'POST /clear'] },
  // SSO first: an org-axis provider with automatic provisioning would add
  // standing members to the org, so an existing one may not be edited or
  // re-enabled there either.
  'routes/sso.ts': {
    guarded: [
      'POST /providers',
      'PATCH /providers/:id',
      'POST /providers/:id/status',
      'POST /providers/enforcement-preflight',
      'POST /domains',
      'POST /domains/:id/verify',
      'POST /providers/:id/redirect-uri-mode',
    ],
    exempt: {
      'DELETE /providers/:id': REMOVES,
      'POST /providers/:id/test': EXERCISES,
      'POST /providers/:id/callback-test': EXERCISES,
      'DELETE /domains/:id': REMOVES,
      'POST /link/start/:providerId': USER_FLOW,
      'POST /reauth/start': USER_FLOW,
      'POST /exchange': USER_FLOW,
      'POST /link/confirm': USER_FLOW,
    },
  },
  'routes/webhooks.ts': {
    guarded: ['POST /', 'PATCH /:id'],
    exempt: { 'DELETE /:id': REMOVES, 'POST /:id/test': EXERCISES, 'POST /:id/retry/:deliveryId': EXERCISES },
  },
  'routes/pam.ts': {
    guarded: ['POST /rules', 'PATCH /rules/:id', 'PUT /config', 'POST /signer-groups', 'PATCH /signer-groups/:id'],
    exempt: {
      'POST /elevation-requests/:id/assertion-challenge': OPERATIONAL,
      'POST /elevation-requests/:id/respond': OPERATIONAL,
      'POST /elevation-requests/:id/revoke': OPERATIONAL,
      'POST /rules/preview': DRY_RUN,
      'DELETE /rules/:id': REMOVES,
      'DELETE /signer-groups/:id': REMOVES,
    },
  },
  // Mounted by routes/pam.ts.
  'routes/pamAuditExport.ts': { guarded: [] },
  'routes/alerts/channels.ts': {
    guarded: ['POST /channels', 'PUT /channels/:id'],
    exempt: { 'DELETE /channels/:id': REMOVES, 'POST /channels/:id/test': EXERCISES },
  },
  'routes/backup/configs.ts': {
    guarded: ['POST /configs', 'PATCH /configs/:id'],
    exempt: { 'DELETE /configs/:id': REMOVES, 'POST /configs/:id/test': EXERCISES },
  },
  'routes/backup/sla.ts': {
    guarded: ['POST /configs', 'PATCH /configs/:id'],
    exempt: { 'DELETE /configs/:id': REMOVES },
  },
  'routes/devices/provision.ts': { guarded: ['POST /provision'] },
  'routes/orgPortalEntraTenant.ts': {
    guarded: [
      'POST /organizations/:id/portal-entra-tenant/prove-from-connection',
      'POST /organizations/:id/portal-entra-tenant/proof-links',
    ],
    exempt: {
      'DELETE /organizations/:id/portal-entra-tenant': REMOVES,
      'POST /organizations/:id/portal-entra-tenant/password-fallback/dismiss': 'hides a notice for the signed-in user; changes no sign-in setting',
    },
  },
  'routes/siteLocation.ts': { guarded: ['POST /sites/:id/location'] },
  // Standing access: an org API key or service principal authenticates as
  // the org without a person behind it.
  'routes/apiKeys.ts': {
    guarded: ['POST /', 'PATCH /:id', 'POST /:id/rotate'],
    exempt: { 'DELETE /:id': REMOVES },
  },
  'routes/servicePrincipals.ts': {
    guarded: ['POST /', 'POST /:id/rotate', 'POST /:id/migrate-key'],
    exempt: { 'POST /:id/disable': REMOVES },
  },
  // Standing access: customer portal sign-in and what it shows.
  'routes/orgPortalUsers.ts': {
    guarded: [
      'POST /organizations/:id/portal-users/invite',
      // Guarded except for a body that only disables the user, which removes
      // access and resolves the org without the managed-org refusal.
      'PATCH /organizations/:id/portal-users/:userId',
      'POST /organizations/:id/portal-users/:userId/resend-invite',
      'POST /organizations/:id/portal-users/bulk-invite',
      'POST /organizations/:id/portal-users/sso-invite',
      'POST /organizations/:id/portal-users/:userId/browser-access',
      'POST /organizations/:id/portal-users/invite-contacts',
    ],
    exempt: { 'DELETE /organizations/:id/portal-users/:userId': REMOVES },
  },
  'routes/orgPortalSettings.ts': { guarded: ['PATCH /organizations/:id/portal-settings'] },
  // A verified customer domain routes self-registration and access requests
  // to its org; approving a request creates a portal user.
  'routes/orgCustomerDomains.ts': {
    guarded: [
      'POST /organizations/:id/customer-domains',
      'PATCH /organizations/:id/customer-domains/:domainId',
      'POST /organizations/:id/customer-domains/:domainId/verification/dns',
      'POST /organizations/:id/customer-domains/:domainId/verification/check',
    ],
    exempt: {
      'DELETE /organizations/:id/customer-domains/:domainId': REMOVES,
      'DELETE /organizations/:id/customer-domains/:domainId/verification': REMOVES,
    },
  },
  'routes/orgPortalAccessRequests.ts': {
    guarded: [
      'POST /organizations/:id/portal-access-requests/decide',
      'POST /organizations/:id/portal-access-requests/:requestId/approve',
    ],
    exempt: { 'POST /organizations/:id/portal-access-requests/:requestId/deny': REMOVES },
  },
  'routes/orgPortalAccessPolicy.ts': {
    guarded: ['PATCH /organizations/:id/portal-access-policy'],
    exempt: {
      'POST /organizations/:id/portal-access-policy/sso-only-impact': DRY_RUN,
      'PATCH /partners/me/portal-access-policy': PARTNER_LEVEL,
      'POST /partners/me/portal-access-policy/sso-only-impact': DRY_RUN,
    },
  },
  'routes/orgPortalScim.ts': {
    guarded: ['POST /organizations/:id/portal-scim/tokens'],
    exempt: { 'DELETE /organizations/:id/portal-scim/tokens/:tokenId': REMOVES },
  },
  'routes/orgPortalDirectory.ts': {
    guarded: [
      'POST /organizations/:id/portal-directory/runs/:runId/apply',
      'POST /organizations/:id/portal-users/:userId/identities/:identityId/restore',
    ],
    exempt: {
      'POST /organizations/:id/portal-directory/runs/:runId/dismiss': 'discards a pending directory run; applies nothing',
      'DELETE /organizations/:id/portal-users/:userId/identities/:identityId': REMOVES,
    },
  },
  'routes/orgContacts.ts': {
    guarded: [
      'POST /organizations/:id/contacts',
      'PATCH /contacts/:contactId',
      'POST /contacts/:contactId/confirm-requester',
      'POST /organizations/:id/contacts/confirm-requester',
    ],
    exempt: {
      'POST /contacts/import/preview': IMPORT_FILTERED,
      'POST /contacts/import': IMPORT_FILTERED,
      'DELETE /contacts/:contactId': REMOVES,
    },
  },
};

describe('contract: every write handler in a listed route file is classified', () => {
  it.each(Object.entries(ROUTE_WRITERS))('%s', (file, spec) => {
    const code = sourceOf(file);
    const handlers = routeHandlers(code);
    const keys = handlers.map((h) => h.key);
    const exempt = spec.exempt ?? {};

    // Named handlers exist (catches a renamed path leaving a stale entry).
    expect([...spec.guarded, ...Object.keys(exempt)].filter((k) => !keys.includes(k))).toEqual([]);
    // Guarded handlers refuse a managed org.
    const unguarded = handlers.filter((h) => spec.guarded.includes(h.key) && !refusesIn(file, code, h.body)).map((h) => h.key);
    expect(unguarded).toEqual([]);
    // Every other write handler is classified.
    const unclassified = handlers
      .filter((h) => !h.key.startsWith('GET ') && !spec.guarded.includes(h.key) && !(h.key in exempt))
      .map((h) => h.key);
    expect(unclassified).toEqual([]);
  });
});

/**
 * Writers the route parser cannot see: `fn:<name>` is a top-level function of
 * the file, `tool:<name>` an AI/MCP tool registered in it (its definition up
 * to the next registration). Each must call the guard.
 */
const SERVICE_WRITERS: Record<string, string[]> = {
  'services/pax8SyncService.ts': ['fn:mapPax8Company'],
  'services/unifi/unifiMappingWrites.ts': ['fn:resolveUnifiMappingTargets'],
  'services/backupProviders/mapping.ts': ['fn:remapCustomer'],
  'services/edrProviders/mapping.ts': ['fn:remapEdrTenant'],
  'services/c2cConfigService.ts': ['fn:createC2cConfig'],
  'services/portalEntraTenantProof.ts': ['fn:recordEntraTenantProof', 'fn:proveEntraTenantFromM365Connection'],
  'services/aiToolsPamRules.ts': ['fn:writeOrg'],
  'services/aiToolsOrgPortalSettings.ts': ['fn:write'],
  'services/aiToolsOrgs.ts': ['fn:handleUpdateOrg', 'fn:handleCreateSite', 'fn:handleAddContact'],
  'services/aiToolsSoftwareInventory.ts': ['fn:registerSoftwareInventoryTools'],
  'services/aiToolsAlerts.ts': ['tool:manage_notification_channels'],
  'services/aiToolsPolicyPrereqs.ts': ['tool:manage_backup_configs'],
  'services/aiToolsSLABackup.ts': ['tool:configure_backup_sla'],
  'services/aiToolsDns.ts': ['tool:manage_dns_policy'],
  // Customer email domains are also written through /ticket-config.
  'services/ticketConfigService.ts': ['fn:createCustomerEmailDomain', 'fn:updateCustomerEmailDomain'],
};

function toolDefinition(code: string, tool: string): string | null {
  const start = code.search(new RegExp(`name:\\s*['"\`]${tool}['"\`]`));
  if (start < 0) return null;
  const rest = code.slice(start + 1);
  const next = rest.search(/\bregisterTool\(\s*\{|\baiTools\.set\(/);
  return next < 0 ? rest : rest.slice(0, next);
}

describe('contract: named service writers and AI tools refuse a managed org', () => {
  const entries = Object.entries(SERVICE_WRITERS).flatMap(([file, names]) => names.map((n) => [file, n] as const));
  it.each(entries)('%s %s', (file, name) => {
    const code = sourceOf(file);
    const [kind, id] = name.split(':') as ['fn' | 'tool', string];
    const body = kind === 'fn'
      ? topLevelFunctions(code).filter((f) => f.name === id).map((f) => f.body).join('\n') || null
      : toolDefinition(code, id);
    expect(body, `${name} not found in ${file}`).not.toBeNull();
    expect(refusesIn(file, code, body!)).toBe(true);
  });
});

const ORG_FROM_REQUEST = /resolveScopedOrgId\(|\bbody\.orgId\b|\bdata\.orgId\b|\bpayload\.orgId\b|c\.req\.query\('orgId'\)|c\.req\.param\('orgId'\)/;
const CONFIG_WRITE = /\.(?:insert|update)\(\s*([A-Za-z0-9_]+)\s*\)/g;
const CONFIG_TABLE = /connection|integration|mapping|provider|sso|tenant|link|credential|webhook|mailbox|channel|config/i;

/** Discovered files that cannot target a Breeze-managed org, with the reason. */
const DISCOVERED_EXEMPT: Record<string, string> = {
  'routes/pax8.ts': 'writes only partner-level integration rows; its org mapping is guarded in services/pax8SyncService.ts',
};

/** Pinned: files the discovery finds (classified + exempt). Update on purpose. */
// 19 -> 18 (W12, #6782): routes/softwareInventory.ts no longer writes config tables itself (see ROUTE_WRITERS).
// 18 -> 17 (W17, #6788): routes/c2c/configs.ts no longer writes config tables itself (see SERVICE_WRITERS).
const DISCOVERED_FILES = 17;

describe('contract: discovered org-targeted config writers are classified per handler', () => {
  const discovered = SOURCES
    .filter(({ file }) => file.startsWith('routes/'))
    .filter(({ code }) => ORG_FROM_REQUEST.test(code)
      && [...code.matchAll(CONFIG_WRITE)].some((m) => CONFIG_TABLE.test(m[1]!)));

  it('discovers exactly the pinned number of files', () => {
    expect(discovered.length).toBe(DISCOVERED_FILES);
  });

  it('every discovered file is in ROUTE_WRITERS, or exempt with a reason', () => {
    const unlisted = discovered
      .filter(({ file }) => !(file in ROUTE_WRITERS) && !(file in DISCOVERED_EXEMPT))
      .map(({ file }) => file);
    expect(unlisted).toEqual([]);
  });

  it('has no stale exemptions', () => {
    const names = discovered.map((d) => d.file);
    expect(Object.keys(DISCOVERED_EXEMPT).filter((f) => !names.includes(f))).toEqual([]);
  });
});

describe('contract: the per-handler check discriminates', () => {
  // A synthetic route file next to the real ones, importing the guard the way
  // route files do.
  const FILE = 'routes/zzContractSelfTest.ts';
  const IMPORT = "import { managedOrgRefusal } from '../services/unassignedPool/protectedOrg';\n";
  const check = (body: string) => {
    const code = strip(IMPORT + body);
    return routeHandlers(code).map((h) => [h.key, refusesIn(FILE, code, h.body)]);
  };

  it('a file with one guarded and one unguarded writer is caught', () => {
    expect(check([
      "routes.post('/a', async (c) => { const r = await managedOrgRefusal(id); if (r) return c.json(r, 409); });",
      "routes.patch('/a/:id', async (c) => { await db.update(things).set({}); });",
    ].join('\n'))).toEqual([['POST /a', true], ['PATCH /a/:id', false]]);
  });

  it('a request accessor such as c.get(\'auth\') is not mistaken for a route', () => {
    expect(check("routes.post('/a', async (c) => { const auth = c.get('auth'); const r = await managedOrgRefusal(x); if (r) return c.json(r, 409); });"))
      .toEqual([['POST /a', true]]);
  });

  it('a method that shares a name with a guard function is not a guard', () => {
    // A name collision made `stream.write(` count as a guard once.
    const code = strip("import { write } from '../services/aiToolsOrgPortalSettings';\n"
      + "routes.post('/a', async (c) => { await db.update(things).set({}); stream.write('done'); });");
    const [handler] = routeHandlers(code);
    expect(refusesIn(FILE, code, handler!.body)).toBe(false);
    expect(check("routes.post('/a', async (c) => { other.managedOrgRefusal(id); });")).toEqual([['POST /a', false]]);
  });

  it('a guard function of the same name from another module is not a guard', () => {
    const code = strip("import { managedOrgRefusal } from './somewhereElse';\n"
      + "routes.post('/a', async (c) => { const r = await managedOrgRefusal(id); if (r) return c.json(r, 409); });");
    const [handler] = routeHandlers(code);
    expect(refusesIn(FILE, code, handler!.body)).toBe(false);
  });

  it('a guard call whose result is ignored does not refuse', () => {
    expect(check("routes.post('/a', async (c) => { await managedOrgRefusal(id); await db.insert(t).values({}); });"))
      .toEqual([['POST /a', false]]);
  });

  it('a guard result that is assigned but never decides anything does not refuse', () => {
    expect(check([
      "routes.post('/a', async (c) => { const r = await managedOrgRefusal(id); await db.insert(t).values({}); });",
      "routes.post('/b', async (c) => { const r = await managedOrgRefusal(id); console.warn(r); await db.insert(t).values({}); });",
      // The refusal must be an early exit before the first write; a write
      // nested under `if (!r)` is not that form.
      "routes.post('/c', async (c) => { const r = await managedOrgRefusal(id); if (!r) { await db.insert(t).values({}); } });",
      "routes.post('/d', async (c) => { const r = await managedOrgRefusal(id); return r ? c.json(r, 409) : next(); });",
    ].join('\n'))).toEqual([['POST /a', false], ['POST /b', false], ['POST /c', false], ['POST /d', true]]);
  });

  it('a guard assigned through a conditional counts; one returned into a discarded call does not', () => {
    expect(check([
      "routes.post('/a', async (c) => { const org = approve ? await managedOrgRefusal(c) : null; if (org) return org; await db.insert(t).values({}); });",
      "routes.post('/b', async (c) => { await run(() => managedOrgRefusal(id)); await db.insert(t).values({}); });",
    ].join('\n'))).toEqual([['POST /a', true], ['POST /b', false]]);
  });

  it('a guard result that only logs does not refuse', () => {
    expect(check([
      "routes.post('/a', async (c) => { const r = await managedOrgRefusal(id); if (r) logger.warn('managed'); await db.insert(t).values({}); });",
      "routes.post('/b', async (c) => { const r = await managedOrgRefusal(id); if (r) { logger.warn(r); } await db.insert(t).values({}); });",
      "routes.post('/c', async (c) => { if (await managedOrgRefusal(id)) console.warn('managed'); await db.update(t).set({}); });",
    ].join('\n'))).toEqual([['POST /a', false], ['POST /b', false], ['POST /c', false]]);
  });

  it('a guard that decides only after the first write does not refuse', () => {
    expect(check([
      "routes.post('/a', async (c) => { await db.insert(t).values({}); const r = await managedOrgRefusal(id); if (r) return c.json(r, 409); });",
      "routes.post('/b', async (c) => { const r = await managedOrgRefusal(id); await db.update(t).set({}); if (r) return c.json(r, 409); });",
    ].join('\n'))).toEqual([['POST /a', false], ['POST /b', false]]);
  });

  it('a guard in an if that returns or throws before the first write refuses', () => {
    expect(check([
      "routes.post('/a', async (c) => { if (await managedOrgRefusal(id)) return c.json({}, 409); await db.insert(t).values({}); });",
      "routes.post('/b', async (c) => { const r = await managedOrgRefusal(id); if (r) { logger.warn(r); return c.json(r, 409); } await db.insert(t).values({}); });",
      "routes.post('/c', async (c) => { const r = await managedOrgRefusal(id); if (r && !force) throw new HTTPException(409); await db.update(t).set({}); });",
    ].join('\n'))).toEqual([['POST /a', true], ['POST /b', true], ['POST /c', true]]);
  });

  it('a guarded helper defined after the last handler is not part of it', () => {
    expect(check([
      "routes.post('/a', async (c) => { await db.insert(t).values({}); });",
      "async function later(id) { const r = await managedOrgRefusal(id); return r; }",
    ].join('\n'))).toEqual([['POST /a', false]]);
  });

  it('sees .on(), chained and template-literal registrations', () => {
    expect(check([
      "const BASE = '/organizations/:id/things';",
      "routes.on('PATCH', '/x', async (c) => { await db.update(t).set({}); });",
      "routes.post('/y', h1).patch('/z', async (c) => { const r = await managedOrgRefusal(id); return r; });",
      "routes.delete(`${BASE}/:thingId`, async (c) => { await db.delete(t); });",
      "routes.post(BASE, async (c) => { await db.insert(t).values({}); });",
      "const lookup = map.get(key, fallback);",
    ].join('\n'))).toEqual([
      ['PATCH /x', false],
      ['POST /y', false],
      ['PATCH /z', true],
      ['DELETE /organizations/:id/things/:thingId', false],
      ['POST /organizations/:id/things', false],
    ]);
  });
});

describe('contract: the guard functions', () => {
  it.each(GUARD_FUNCTIONS.map((g) => [g.module, g.name] as const))('%s %s refuses a managed org', (module, name) => {
    const code = sourceOf(module);
    const bodies = topLevelFunctions(code).filter((f) => f.name === name).map((f) => f.body);
    expect(bodies.length, `${name} is not defined in ${module}`).toBeGreaterThan(0);
    if (BASE_GUARD_MODULES.has(module)) return;
    // A helper: every definition in its module calls another listed guard,
    // using its result (or, for one that records the refusal, at all).
    const records = GUARD_FUNCTIONS.find((g) => g.module === module && g.name === name)?.recordsRefusal;
    for (const body of bodies) {
      const others = guardNamesIn(module, code).filter((n) => n !== name);
      const ok = others.some((n) => callsUsing(body, n) || (records !== undefined && plainCall(body, n)));
      expect(ok, `${module} ${name} calls no listed guard`).toBe(true);
    }
  });
});

describe('contract: sub-routers mounted by a listed route file are classified', () => {
  it.each(Object.keys(ROUTE_WRITERS))('%s', (file) => {
    const unclassified = mountedSubRouters(file, sourceOf(file))
      .filter((r) => !r.file || !(r.file in ROUTE_WRITERS))
      .map((r) => `${r.ident} -> ${r.file ?? 'unresolved'}`);
    expect(unclassified).toEqual([]);
  });
});

/**
 * Files that may call isHoldingOrg, with the reason the Quick Support org is
 * allowed through there (or the call is not a write refusal).
 */
const HOLDING_ONLY_ALLOWED: Record<string, string> = {
  'services/unassignedPool/protectedOrg.ts': 'defines isHoldingOrg and the managed-org classification itself',
};

describe('contract: no configuration writer refuses only the holding org', () => {
  it('isHoldingOrg is called only where allowed with a reason', () => {
    const offenders = SOURCES
      .filter(({ file }) => !(file in HOLDING_ONLY_ALLOWED))
      .filter(({ code }) => /\bisHoldingOrg\(/.test(code))
      .map(({ file }) => file);
    expect(offenders).toEqual([]);
  });
});
