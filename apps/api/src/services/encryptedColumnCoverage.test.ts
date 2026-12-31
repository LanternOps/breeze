import { describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: {},
  withSystemDbAccessContext: vi.fn(),
}));

import { encryptedColumnRegistry } from './encryptedColumnRegistry';
import { TRANSIENT_SECRET_HOLDERS } from './secretRotationTransientHolders';
import { callsPerFunction, exportedReachers, importingCallers, readSource, schemaFiles } from './__tests__/sourceCensus';
import { SEAL_FUNCTIONS, SEAL_WRAPPERS, type Hold } from './__tests__/encryptedColumnCoverage.manifest';

/**
 * Key rotation re-seals only what the encrypted-column registry lists. This
 * contract makes a new general-key value impossible to add silently: every
 * function with a seal call, every exported function that reaches one (a seal
 * wrapper) and every file that uses such a wrapper, and every secret-named
 * schema column must map to a registry row, to a transient holder the
 * rotation tool reports, or to an exclusion with a stated reason. Adding a
 * call (even in a function already listed), a new user of a wrapper, or a
 * column changes the census and fails here until it is mapped. The manifests
 * are in __tests__/encryptedColumnCoverage.manifest.ts.
 *
 * What it does not see: callers are followed one level. A new use of a seal
 * helper inside its own file (an existing helper called once more by a
 * function already in the file, for a new column) changes no count here, and
 * a wrapper's callers' callers are not followed. The schema census
 * (secret-named columns) is the backstop for a new column; when you add a
 * column, map it here whatever the census says.
 */

/** Reasons a seal call site writes nothing the rotation walker needs to visit. */
const CALL_SITE_EXCLUSIONS: Record<string, string> = {
  'rotation-transform': 'the registry transform itself; it writes only registered columns',
  'extension-host-bridge': 'the extension host seal bridge; each extension column it serves is registered on its own (workspace_sources.credential_enc)',
  'sdk-interface': 'type declaration of the extension secrets interface, not a call',
  'in-memory-integration-settings': 'integration compatibility settings are held in per-process maps (routes/integrations.ts) and never persisted',
  'paging-cursor': 'a position in a list that the caller holds and sends back; never persisted, and one that no longer opens is refused',
};

const SEAL_NAMES = ['encryptSecret', 'reencryptSecret', 'encryptForColumn'] as const;

/**
 * Schema columns whose name looks like a secret but which hold no value
 * sealed with the general application key, each with the reason.
 */
const SCHEMA_EXCLUSIONS: Record<string, string> = {
  'accounting_entity_mappings.remote_sync_token': 'provider optimistic-concurrency version number, not a credential',
  'agreement_requests.accept_token_jti': 'JWT id of an acceptance token, not the token',
  'agreement_requests.accept_token_kid': 'signing key id of an acceptance token, not the token',
  'c2c_backup_jobs.delta_token': 'provider delta-query cursor, not a credential; never sealed',
  'customer_email_domains.verification_token': 'domain verification token; never sealed',
  'devices.agent_token_suspended_reason': 'free-text reason, not a credential',
  'device_network_isolations.release_token_public_key': 'public key',
  'google_workspace_connections.service_account_email': 'identity (an email address), not a credential',
  'installer_bootstrap_tokens.token': 'legacy pre-hashing column: unsealed, short-lived, never written by new rows',
  'm365_connections.credential_domain': 'credential metadata (domain label), not a secret',
  'm365_connections.credential_version': 'credential metadata (version label), not a secret',
  'mobile_devices.apns_token': 'push delivery address; never sealed',
  'mobile_devices.fcm_token': 'push delivery address; never sealed',
  'mobile_sessions.refresh_token': 'no writer in the tree',
  'oauth_refresh_tokens.successor_sealed': 'sealed under a key derived from the row\'s own raw token, not the application key',
  'partner_sending_domains.ownership_verify_token': 'public DNS ownership token published in a TXT record',
  'partner_ai_models.token_limit_field': 'name of an LLM request field (max_tokens / max_completion_tokens), not a credential',
  'pax8_integrations.token_url': 'OAuth endpoint URL',
  'portal_access_policies.password_mode': 'policy enum',
  'portal_session_revocations.token_digest': 'one-way digest',
  'provision_credential_handles.credentials': 'unsealed by design: single-use, short-TTL, deleted on fetch',
  'provision_credential_handles.token': 'single-use fetch handle; never sealed',
  'quote_acceptances.acceptance_token_jti': 'JWT id of an acceptance token, not the token',
  'quotes.accept_token_jti': 'JWT id of an acceptance token, not the token',
  'quotes.accept_token_kid': 'signing key id of an acceptance token, not the token',
  'security_status.password_policy_summary': 'policy summary, not a credential',
  'sso_providers.token_url': 'OAuth endpoint URL',
  'sso_verified_domains.verification_token': 'public domain verification token; never sealed',
  'tool_sources.credential_origin': 'origin URL the credential is bound to, not the credential',
  'topology_telemetry_arms.credential_digest': 'one-way digest',
};

/** Name shapes that mark a column as a sealed secret. */
const SECRET_NAME = /(encrypted|_enc$|_ct$|sealed|secret|private_key|api_key|account_key|service_account|password|credential|token|passphrase|community)/;
/** Derived companions that are never sealed values themselves. */
const DERIVED_NAME = /(_hash|_last4|_hint|_fingerprint|_prefix|_count|_expires|_at|_id)$/;

/** Every secret-named column as `table.column`, read from the schema sources. */
export function censusSecretColumns(): string[] {
  const columns = new Set<string>();
  {
    for (const file of schemaFiles()) {
      const source = readSource(file);
      const tables = [...source.matchAll(/pgTable\(\s*['"]([a-z0-9_]+)['"]/g)].map((m) => ({ at: m.index!, name: m[1]! }));
      for (const match of source.matchAll(/\b(?:text|jsonb|json|varchar|bytea)\(\s*['"]([a-z0-9_]+)['"]/g)) {
        const column = match[1]!;
        if (!SECRET_NAME.test(column) || DERIVED_NAME.test(column)) continue;
        const table = tables.filter((t) => t.at < match.index!).pop();
        if (table) columns.add(`${table.name}.${column}`);
      }
    }
  }
  return [...columns].sort();
}

const REGISTERED = new Set(encryptedColumnRegistry.map((s) => `${s.table}.${s.column}`));
const TRANSIENT = new Set(TRANSIENT_SECRET_HOLDERS.map((h) => h.name));

function holdProblem(hold: Hold): string | null {
  if (hold.startsWith('transient:')) return TRANSIENT.has(hold.slice('transient:'.length)) ? null : `unknown transient holder ${hold}`;
  if (hold.startsWith('excluded:')) return CALL_SITE_EXCLUSIONS[hold.slice('excluded:'.length)] ? null : `unknown exclusion ${hold}`;
  return REGISTERED.has(hold) ? null : `${hold} is not in encryptedColumnRegistry`;
}

/**
 * Registered columns that already left the Drizzle schema and wait for the
 * release that drops them. Rotation skips a column the database does not have
 * (encryptedColumnRegistry.ts), so a mistyped name would never fail there: a
 * registry row must be a schema column or be listed here, with the reason.
 */
const BEING_REMOVED: Record<string, string> = {
  'unifi_integrations.api_key_encrypted': 'unused since #12279; dropped one release later, and its values must stay readable until then',
};

/** Registry rows whose column is neither in its own table's schema source nor being removed. */
function unknownRegistryRows(registry: ReadonlyArray<{ table: string; column: string }>): string[] {
  // Scoped to the row's own pgTable() call: another table in the same file may have a column of that name.
  const tables = schemaFiles().map((f) => readSource(f)).flatMap((source) => source.split(/(?=\bpgTable\(\s*['"])/).slice(1));
  return registry.filter((spec) => !tables.some((source) =>
    new RegExp(`^pgTable\\(\\s*['"]${spec.table}['"]`).test(source)
    && new RegExp(`\\(\\s*['"]${spec.column}['"]`).test(source)))
    .map((spec) => `${spec.table}.${spec.column}`)
    .filter((location) => !(location in BEING_REMOVED));
}

describe('encrypted column coverage contract', () => {
  it('every function with a seal call is listed with its exact call count', () => {
    const census = callsPerFunction(SEAL_NAMES);
    const expected = Object.fromEntries(Object.entries(SEAL_FUNCTIONS).map(([site, f]) => [site, f.calls]));
    expect(census).toEqual(expected);
  });

  it('every exported function reaching a seal call is a listed wrapper, with the exact uses in every file that imports it', () => {
    const files = [...new Set(Object.keys(SEAL_FUNCTIONS).map((site) => site.split('#')[0]!))];
    const census: Record<string, Record<string, number>> = {};
    for (const file of files) {
      const direct = new Set(Object.keys(SEAL_FUNCTIONS).filter((s) => s.startsWith(`${file}#`)).map((s) => s.split('#')[1]!));
      for (const fn of exportedReachers(file, direct)) census[`${file}#${fn}`] = importingCallers(file, fn);
    }
    const expected = Object.fromEntries(Object.entries(SEAL_WRAPPERS).map(([site, w]) => [site, w.callers]));
    expect(census).toEqual(expected);
  });

  it('every function and wrapper maps to a registry row, a reported transient holder or a reasoned exclusion', () => {
    const problems = [...Object.entries(SEAL_FUNCTIONS), ...Object.entries(SEAL_WRAPPERS)].flatMap(([site, entry]) =>
      entry.holds.length === 0
        ? [`${site}: no holds`]
        : entry.holds.map(holdProblem).filter((p): p is string => p !== null).map((p) => `${site}: ${p}`));
    expect(problems).toEqual([]);
  });

  it('a wrapper writes only where the seal calls in its file write', () => {
    const problems = Object.entries(SEAL_WRAPPERS).flatMap(([site, wrapper]) => {
      const file = site.split('#')[0]!;
      const fileHolds = new Set(Object.entries(SEAL_FUNCTIONS).filter(([s]) => s.startsWith(`${file}#`)).flatMap(([, f]) => f.holds));
      return wrapper.holds.filter((h) => !fileHolds.has(h)).map((h) => `${site}: ${h} is not sealed by any function of ${file}`);
    });
    expect(problems).toEqual([]);
  });

  it('every secret-named schema column is registered or excluded with a reason', () => {
    const unmapped = censusSecretColumns().filter((c) => !REGISTERED.has(c) && !(c in SCHEMA_EXCLUSIONS));
    expect(unmapped).toEqual([]);
  });

  it('every exclusion still names a real column, so the list cannot rot', () => {
    const columns = new Set(censusSecretColumns());
    expect(Object.keys(SCHEMA_EXCLUSIONS).filter((c) => !columns.has(c))).toEqual([]);
  });

  it('finds schema files by content, including every first-party extension schema', () => {
    const files = schemaFiles();
    expect(files.some((f) => f.startsWith('apps/api/src/db/schema/'))).toBe(true);
    expect(files.some((f) => f.startsWith('ee/workspace/'))).toBe(true);
  });

  it('every registry row is a real schema column, or one being removed', () => {
    // A registry row naming a column that does not exist would let a typo pass
    // as coverage. Columns not secret-named (settings, config, url) are checked
    // by finding the column name in the table's schema source.
    expect(unknownRegistryRows(encryptedColumnRegistry)).toEqual([]);
  });

  it('a mistyped registry row is caught, also when another table in the file has that column', () => {
    expect(unknownRegistryRows([
      { table: 'snmp_devices', column: 'comunity' },
      { table: 'unifi_sites', column: 'api_key_encrypted' },
      { table: 'snmp_devices', column: 'community' },
    ])).toEqual(['snmp_devices.comunity', 'unifi_sites.api_key_encrypted']);
  });

  it('every column being removed is still registered and gone from the schema, so the list cannot rot', () => {
    const schemaColumns = new Set(censusSecretColumns());
    expect(Object.keys(BEING_REMOVED).filter((c) => !REGISTERED.has(c) || schemaColumns.has(c))).toEqual([]);
  });
});
