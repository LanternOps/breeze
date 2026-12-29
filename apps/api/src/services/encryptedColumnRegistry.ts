import { sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../db';
import { getActiveSecretEncryptionKeyId, isEncryptedSecret } from './secretCrypto';
import { decryptMfaTotpSecret, isMfaEncryptedSecret, isMfaEncryptionKeyConfigured } from './mfaSecretCrypto';
import { BACKUP_PROVIDER_CONFIG_COLUMN } from './backupProviderConfigSealing';
import { MAIL_LINK_PAYLOAD_COLUMN } from './mailLinks/payload';
import {
  isSecretJsonPath,
  openSealedLeaves,
  transformEncryptedColumnValue,
  type EncryptedColumnSpec,
} from './encryptedColumnTransform';
import { sealedKeyIds } from './secretRotationKeyIds';
import {
  activeKeyRefusal,
  KeyProofTally,
  unprovenActiveKeyWarning,
  type KeyProof,
} from './secretRotationKeyProof';

export {
  columnAad,
  countPlaintextSecretValues,
  countUnopenableSealedValues,
  openSealedLeaves,
  isSecretJsonPath,
  transformEncryptedColumnValue,
  type EncryptedColumnSpec,
} from './encryptedColumnTransform';

export interface ReencryptSecretsOptions {
  dryRun?: boolean;
  batchSize?: number;
  registry?: EncryptedColumnSpec[];
  executor?: SecretReencryptionExecutor;
  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
  /**
   * Own-key columns: rewrap legacy rows even when the values already under the
   * column's own key do not prove that key (none exist, or some open and some
   * do not). Off by default; the operator checks the key by hand first
   * (docs/operations/SECRET_ROTATION.md). Never overrides "none open".
   */
  allowUnprovenMfaKey?: boolean;
  /**
   * Write even when stored values do not prove this environment's material
   * for the active key id (none exist yet, or some open and some do not). Off
   * by default; the operator compares digests with the running API first (docs/operations/SECRET_ROTATION.md).
   * Never overrides a refusal where values under the active key id exist and
   * none of them open.
   */
  allowUnprovenActiveKey?: boolean;
  /** Values opened per key id other than the active one by the pre-write key proof (default 50). */
  keyProofSamplePerKey?: number;
}

export interface SecretReencryptionExecutor {
  execute(query: unknown): Promise<unknown>;
}

export interface ReencryptSecretsStats {
  activeKeyId: string;
  dryRun: boolean;
  scanned: number;
  changed: number;
  updated: number;
  /** Rows changed by a concurrent write between read and re-seal; not written. */
  contended: number;
  skippedMissingTables: string[];
  /** Registered `table.column` locations whose table exists but whose column does not. */
  skippedMissingColumns: string[];
  errors: Array<{ table: string; column: string; id: string; error: string }>;
  /** Locations the walker would not touch at all, with why; nothing in them was written. */
  refused: Array<{ table: string; column: string; reason: string; rowsLeft: number }>;
  /** Per key id, how many sampled stored values opened with this environment's material. */
  keyProof: KeyProof;
  /** Set when the run wrote nothing because the active key id is not proved; see `activeKeyRefusal`. */
  keyRefusal: string | null;
  /**
   * Own-key columns whose key is proved (some values under it open) but where
   * some values under it do not: rows damaged or sealed under an earlier key.
   * Ids are row ids (user ids for `users.mfa_secret`); not secret.
   */
  unopenableOwnKeyRows: Array<{ table: string; column: string; rows: number; ids: string[] }>;
}

/** At most this many row ids are kept per location for the operator; the count stays exact. */
export const MAX_LISTED_ROW_IDS = 100;

/**
 * Opens every stored general-key value under the active key id, and up to
 * `samplePerKey` per other key id, across the registry with this environment's material and the column binding, the agent
 * update signing key first (it exists wherever an agent update was ever
 * served, and is the worst value to lose), then in registry order. Read-only;
 * runs before the walker writes anything.
 */
export async function collectKeyProof(
  executor: SecretReencryptionExecutor,
  registry: readonly EncryptedColumnSpec[],
  activeKeyId: string,
  batchSize: number,
  samplePerKey: number | null,
): Promise<KeyProof> {
  const tally = new KeyProofTally(samplePerKey, activeKeyId);
  const isSigningKey = (spec: EncryptedColumnSpec) => spec.table === 'manifest_signing_keys';
  const ordered = [...registry.filter(isSigningKey), ...registry.filter((spec) => !isSigningKey(spec))];
  for (const spec of ordered) {
    if ((await locationState(executor, spec)) !== 'present') continue; // the walker reports it
    let lastId = '00000000-0000-0000-0000-000000000000';
    while (true) {
      const rows = await fetchBatch(executor, spec, lastId, batchSize);
      if (rows.length === 0) break;
      for (const row of rows) {
        lastId = row.id;
        if (!sealedKeyIds(row.value).some((label) => tally.wants(label))) continue;
        let leaves: ReturnType<typeof openSealedLeaves> = [];
        try {
          leaves = openSealedLeaves(spec, row.value, row.id);
        } catch {
          // A row the binding cannot be derived for: not evidence either way.
        }
        for (const leaf of leaves) tally.add(leaf.keyLabel, leaf.opened);
      }
    }
  }
  return tally.result(activeKeyId);
}

/**
 * Secrets in the `settings` JSON columns (organizations, partners, sites) that
 * are identified by path: notification-channel destinations and credentials.
 * A Slack incoming-webhook URL and the extra webhook URLs carry their
 * credential in the URL itself; the Pushover application token and user key
 * are the same pair a Pushover channel config seals (notificationChannelSecrets
 * `secretKeysForType('pushover')`). Shared with response masking
 * (settingsSecretMasking.ts), which serves all three columns.
 */
export const SETTINGS_SECRET_JSON_PATHS: readonly (readonly string[])[] = [
  ['notifications', 'slackWebhookUrl'],
  ['notifications', 'webhooks'],
  ['notifications', 'pushoverAppToken'],
  ['notifications', 'pushoverDefaultUser'],
];

/**
 * UniFi Site Manager API keys (#11808). The W1 migration copied each key's
 * ciphertext byte for byte out of `unifi_integrations.api_key_encrypted`, so the
 * AAD tag stays that column's identity (the #6379 moved-column precedent). The
 * old column is unused since #12279 and dropped a release later; the tag outlives it.
 * Column-bound, not row-bound, exactly as the value was sealed before the move.
 * Seal and open it only via `columnAad(UNIFI_KEY_COLUMN_SPEC)`; never call
 * `decryptForColumn('unifi_integration_keys', ...)`. Never rename the tag.
 */
export const UNIFI_KEY_COLUMN_SPEC = {
  table: 'unifi_integration_keys',
  column: 'api_key_encrypted',
  kind: 'text',
  aadTag: 'unifi_integrations.api_key_encrypted',
  alwaysAad: true,
  readersPassBinding: true,
  description: 'UniFi Site Manager API key (#11808): moved verbatim from unifi_integrations.api_key_encrypted, keeps its column-bound AAD tag',
} satisfies EncryptedColumnSpec;

export const encryptedColumnRegistry: EncryptedColumnSpec[] = [
  UNIFI_KEY_COLUMN_SPEC,
  { table: 'billing_link_tokens', column: 'token_ct', kind: 'text', aadBinding: 'row', description: 'Autopay bearer link token, encrypted and bound to its row id' },
  MAIL_LINK_PAYLOAD_COLUMN,
  { table: 'ticket_mailbox_connections', column: 'imap_password_encrypted', kind: 'text', aadBinding: 'row', description: 'IMAP mailbox password, bound to its mailbox connection id' },
  { table: 'caller_verifications', column: 'sealed_link_token', kind: 'text', aadBinding: 'row', description: 'Caller verification SMS/email link token (#6354 W03), sealed for post-commit (re)delivery and bound to its row id' },

  { table: 'sso_providers', column: 'client_secret', kind: 'text', readersPassBinding: true, description: 'OIDC client secret' },
  { table: 'user_sso_identities', column: 'access_token', kind: 'text', readersPassBinding: true, description: 'SSO access token' },
  { table: 'user_sso_identities', column: 'refresh_token', kind: 'text', readersPassBinding: true, description: 'SSO refresh token' },
  { table: 'c2c_connections', column: 'client_secret', kind: 'text', readersPassBinding: true, description: 'C2C OAuth client secret' },
  { table: 'c2c_connections', column: 'refresh_token', kind: 'text', readersPassBinding: true, description: 'C2C OAuth refresh token' },
  { table: 'c2c_connections', column: 'access_token', kind: 'text', readersPassBinding: true, description: 'C2C OAuth access token' },
  { table: 'webhooks', column: 'url', kind: 'text', readersPassBinding: true, description: 'outbound webhook delivery URL (may embed credentials in userinfo/query)' },
  { table: 'webhooks', column: 'secret', kind: 'text', readersPassBinding: true, description: 'outbound webhook signing secret' },
  { table: 'webhooks', column: 'headers', kind: 'json', readersPassBinding: true, isSecretLeaf: isWebhookHeaderValuePath, description: 'outbound webhook encrypted headers' },
  // Moved off notification_channels (#6379); the AAD tag keeps its old
  // location so existing ciphertext decrypts (notificationChannelSecrets.ts).
  { table: 'notification_channel_configs', column: 'config', kind: 'json', idColumn: 'channel_id', aadTag: 'notification_channels.config', readersPassBinding: true, description: 'notification channel secret config' },
  { table: 'discovery_profiles', column: 'snmp_communities', kind: 'text-array', readersPassBinding: true, description: 'SNMP community strings' },
  { table: 'discovery_profiles', column: 'snmp_credentials', kind: 'json', readersPassBinding: true, description: 'SNMP credential secrets' },
  { table: 'snmp_devices', column: 'community', kind: 'text', readersPassBinding: true, description: 'SNMP v1/v2c community string' },
  { table: 'snmp_devices', column: 'auth_password', kind: 'text', readersPassBinding: true, description: 'SNMP v3 auth password' },
  { table: 'snmp_devices', column: 'priv_password', kind: 'text', readersPassBinding: true, description: 'SNMP v3 privacy password' },
  { table: 'automations', column: 'trigger', kind: 'json', readersPassBinding: true, description: 'automation webhook trigger secret' },
  { table: 'psa_connections', column: 'credentials', kind: 'json', readersPassBinding: true, description: 'PSA connection credentials' },
  { table: 'stripe_connect_accounts', column: 'credentials', kind: 'json', readersPassBinding: true, description: 'Stripe Connect OAuth token (deauthorize use)' },
  { table: 'stripe_connect_accounts', column: 'api_key', kind: 'text', readersPassBinding: false, description: 'Per-partner Stripe secret/restricted key (API-key billing model)' },
  // AI model registry W02 (#7600, quorum #13): the retired legacy table's rows
  // were copied to partner_ai_connections with the SAME id, so the AAD tag stays
  // the legacy column's logical identity and every stored ciphertext decrypts
  // unchanged (the #6379 moved-column precedent). Row-bound: a blob pasted into
  // another partner's connection does not decrypt. Never rename the tag.
  { table: 'partner_ai_connections', column: 'api_key_encrypted', kind: 'text', aadBinding: 'row', aadTag: 'partner_llm_configs.api_key_encrypted', description: 'Per-partner AI connection key (#7600) — legacy AAD tag (id-preserving copy), bound to the row id' },
  { table: 'huntress_integrations', column: 'api_key_encrypted', kind: 'text', readersPassBinding: false, description: 'Huntress API key' },
  { table: 'huntress_integrations', column: 'webhook_secret_encrypted', kind: 'text', readersPassBinding: true, description: 'Huntress webhook secret' },
  { table: 'cipp_integrations', column: 'client_secret_encrypted', kind: 'text', readersPassBinding: true, description: 'CIPP API client secret' },
  { table: 'pax8_integrations', column: 'client_id_encrypted', kind: 'text', readersPassBinding: true, description: 'Pax8 OAuth client id' },
  { table: 'pax8_integrations', column: 'client_secret_encrypted', kind: 'text', readersPassBinding: true, description: 'Pax8 OAuth client secret' },
  { table: 'pax8_integrations', column: 'access_token_encrypted', kind: 'text', readersPassBinding: true, description: 'Pax8 OAuth access token cache' },
  { table: 'pax8_integrations', column: 'webhook_secret_encrypted', kind: 'text', readersPassBinding: true, description: 'Pax8 webhook secret' },
  { table: 'documentation_integrations', column: 'api_key_encrypted', kind: 'text', readersPassBinding: true, description: 'Weavestream (documentation) API key' },
  { table: 'accounting_connections', column: 'realm_id_encrypted', kind: 'text', readersPassBinding: false, description: 'QBO realmId / Xero tenantId' },
  { table: 'accounting_connections', column: 'access_token_encrypted', kind: 'text', readersPassBinding: false, description: 'Accounting provider OAuth access token' },
  { table: 'accounting_connections', column: 'refresh_token_encrypted', kind: 'text', readersPassBinding: false, description: 'Accounting provider OAuth refresh token (rotates)' },
  { table: 'accounting_connections', column: 'webhook_verifier_token_encrypted', kind: 'text', readersPassBinding: true, description: 'QBO webhook verifier token' },
  { table: 's1_integrations', column: 'api_token_encrypted', kind: 'text', readersPassBinding: true, description: 'SentinelOne API token' },
  { table: 'dns_filter_integrations', column: 'api_key', kind: 'text', readersPassBinding: true, description: 'DNS filter API key' },
  { table: 'dns_filter_integrations', column: 'api_secret', kind: 'text', readersPassBinding: true, description: 'DNS filter API secret' },
  { table: 'storage_encryption_keys', column: 'encrypted_private_key', kind: 'text', readersPassBinding: true, description: 'backup private key material' },
  { table: 'organizations', column: 'settings', kind: 'json', secretJsonPaths: SETTINGS_SECRET_JSON_PATHS, readersPassBinding: true, description: 'organization settings with encrypted log-forwarding and notification-channel secrets' },
  { table: 'partners', column: 'settings', kind: 'json', secretJsonPaths: SETTINGS_SECRET_JSON_PATHS, readersPassBinding: true, description: 'partner settings with encrypted remote-access launcher passwords (#716) and notification-channel secrets' },
  { table: 'sites', column: 'settings', kind: 'json', secretJsonPaths: SETTINGS_SECRET_JSON_PATHS, readersPassBinding: true, description: 'site-level settings with encrypted overrides' },
  { table: 'td_synnex_digital_bridge_integrations', column: 'credentials', kind: 'json', readersPassBinding: true, description: 'TD SYNNEX Digital Bridge API credentials' },
  { table: 'td_synnex_ec_express_integrations', column: 'credentials', kind: 'json', readersPassBinding: true, description: 'TD SYNNEX EC Express API credentials' },
  { table: 'td_synnex_sftp_integrations', column: 'credentials', kind: 'json', readersPassBinding: true, description: 'TD SYNNEX nightly SFTP P&A password (credentials.password)' },
  { table: 'device_recovery_keys', column: 'encrypted_key', kind: 'text', readersPassBinding: true, description: 'escrowed BitLocker/FileVault recovery key (#2021)' },
  { table: 'tenant_variables', column: 'value', kind: 'text', aadBinding: 'row', description: 'tenant variable value (#3409) — AAD bound to the row id' },
  { table: 'device_network_isolations', column: 'break_glass_secret_enc', kind: 'text', aadBinding: 'row', description: 'per-episode network-isolation break-glass secret (#10089) — AAD bound to the episode id, so a secret swapped onto another episode never decrypts' },
  { table: 'invoices', column: 'public_link_token_ct', kind: 'text', aadBinding: 'row', description: 'public invoice-link bearer token (row-bound: swapping ciphertext between invoices would move a live credential across tenants)' },
  { table: 'tool_sources', column: 'auth_config_encrypted', kind: 'text', aadBinding: 'row', description: 'external tool source credential JSON (#5216, spec 2026-09-07 §5.2) — AAD bound to the row id' },
  { table: 'backup_storage_credential_history', column: 'sealed_previous_secret', kind: 'text', aadBinding: 'row', description: 'replaced S3 backup destination connection settings (endpoint, bucket, key pair), kept only to check the old key is disabled — AAD bound to the row id' },
  { table: 'ticket_push_preferences', column: 'pushover_user_key_encrypted', kind: 'text', idColumn: 'user_id', aadBinding: 'row', description: 'per-user Pushover user key for ticket-assignment pushes — AAD bound to the user id when an encryption key id is configured' },
  { table: 'backup_provider_connections', column: 'credentials_encrypted', kind: 'text', aadBinding: 'row', description: 'external backup provider console credentials JSON (#6008 W01) — AAD bound to the row id, so a blob pasted into another partner\'s connection does not decrypt' },
  { table: 'flows', column: 'webhook_secret_encrypted', kind: 'text', aadBinding: 'row', aadTag: 'flows.webhook_secret_encrypted', description: 'flow webhook signing secret (#5220 W5) — AAD bound to the row id, so a blob pasted onto another flow does not decrypt' },
  { table: 'edr_connections', column: 'credentials_encrypted', kind: 'text', aadBinding: 'row', description: 'EDR vendor console credential JSON (#8164 W01) — AAD bound to the row id' },
  { table: 'edr_connections', column: 'webhook_secret_encrypted', kind: 'text', aadBinding: 'row', description: 'EDR push/webhook shared secret Breeze generates (#8164 W03) — AAD bound to the row id' },
  { table: 'edr_tenants', column: 'installer_secret_encrypted', kind: 'text', aadBinding: 'row', description: 'per-vendor-tenant installer token / link (#8164 W06) — AAD bound to the row id' },
  { table: 'ticket_import_sources', column: 'credentials_encrypted', kind: 'text', aadBinding: 'row', description: 'ticket import source credential JSON (#8313 W4, spec 2026-10-19 §5.6) — AAD bound to the row id, so a blob pasted into another partner\'s source does not decrypt' },
  { table: 'support_sessions', column: 'code_encrypted', kind: 'text', aadBinding: 'row', description: 'Quick Support one-time code (#11836), readable to the technician only while the session is pending and cleared on every transition out of it — AAD bound to the session id (when an active key id is set)' },
  { table: 'trust_signing_keys', column: 'private_key_enc', kind: 'text', alwaysAad: true, readersPassBinding: true, description: 'Trust attestation ES256 private JWK (W3b)' },
  // Agents pin this key and a replacement must be delegated by the current one,
  // so losing it is the costliest outcome of a rotation; the verify mode checks
  // it first (secretRotationVerify.ts).
  { table: 'manifest_signing_keys', column: 'private_key_enc', kind: 'text', readersPassBinding: true, description: 'agent update manifest Ed25519 signing seed' },
  { table: 'm365_connections', column: 'client_secret', kind: 'text', readersPassBinding: true, description: 'Microsoft 365 app registration client secret' },
  { table: 'google_workspace_connections', column: 'service_account_key', kind: 'text', readersPassBinding: true, description: 'Google Workspace service-account key JSON' },
  { table: 'unifi_collectors', column: 'local_api_key_encrypted', kind: 'text', alwaysAad: true, readersPassBinding: true, description: 'UniFi on-site collector local API key' },
  // The UniFi cloud key's pre-move column. No code reads or writes it (#12279),
  // but it stays for one release and can still hold sealed keys (step 1 cleared
  // only values a key row also holds), and the drop migration copies a key that
  // exists only there. So a rotation must keep
  // re-sealing it, and --verify must keep counting it, until the drop removes
  // this entry.
  { table: 'unifi_integrations', column: 'api_key_encrypted', kind: 'text', alwaysAad: true, readersPassBinding: true, description: 'UniFi Site Manager API key, legacy column: unused, dropped one release after #12279' },
  { table: 'huntress_integrations', column: 'account_key_encrypted', kind: 'text', alwaysAad: true, readersPassBinding: true, description: 'Huntress account key (agent installer)' },
  { table: 's1_org_mappings', column: 'registration_token', kind: 'text', alwaysAad: true, readersPassBinding: true, description: 'SentinelOne site registration token (agent installer)' },
  // Superseded partner Stripe keys, copied byte for byte from
  // stripe_connect_accounts.api_key and kept for the dispute window
  // (stripeCredentialArchive.ts), so the AAD tag is the live column's.
  { table: 'stripe_connect_credentials', column: 'api_key', kind: 'text', aadTag: 'stripe_connect_accounts.api_key', readersPassBinding: false, description: 'archived superseded Stripe key, kept to revoke sessions it minted' },
  // Written by the workspace extension through the extension host's
  // encryptForColumn (column AAD). The table exists only where the extension's
  // migrations ran; the walker skips it elsewhere.
  { table: 'workspace_sources', column: 'credential_enc', kind: 'text', alwaysAad: true, readersPassBinding: true, description: 'workspace SMB source credential JSON' },
  // MFA secrets have their own key; rows that predate it were sealed with the
  // general key. The walker rewraps those under the MFA key instead of
  // re-sealing them, so the column stops depending on the general key.
  { table: 'users', column: 'mfa_secret', kind: 'text', ownKey: 'mfa', description: 'TOTP secret: legacy general-key rows rewrapped under MFA_ENCRYPTION_KEY' },
  // Sealed/opened by the column type itself (db/schema/backup.ts); listed here
  // so key rotation re-seals it.
  BACKUP_PROVIDER_CONFIG_COLUMN,
];

/**
 * `isSecretJsonPath` for the `settings` columns. Response masking
 * (services/settingsSecretMasking.ts) and partner-lock checks use this, so a
 * leaf sealed on write is always masked on read.
 */
/**
 * A header value in a stored `webhooks.headers` value, in either shape the
 * writer seals (`notificationChannelSecrets.ts`): an array entry's `value`
 * (`[{ key, value }]`), or any top-level value of the earlier
 * `{ name: value }` record. A header name is never a secret.
 */
export function isWebhookHeaderValuePath(path: readonly string[]): boolean {
  return path.length === 1 && path[0] !== 'key';
}

export function isSettingsSecretPath(path: readonly string[]): boolean {
  return isSecretJsonPath(path, SETTINGS_SECRET_JSON_PATHS);
}

export function rowsFromResult(result: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(result)) return result as Array<Record<string, unknown>>;
  if (result && typeof result === 'object' && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: Array<Record<string, unknown>> }).rows;
  }
  return [];
}

function valuesEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Encrypt secret-bearing fields inside a registered table.column value before
 * writing it to the database.
 *
 * Mutating routes that set `partners.settings` / `sites.settings` /
 * `organizations.settings` (or any other registered column) MUST run their
 * incoming value through this helper. Otherwise a UI edit silently re-writes
 * the column as plaintext — undoing the at-rest guarantee from the deploy-day
 * batch re-encrypt. See PR #716 and the registry walker `reencryptRegisteredSecrets`
 * for the reference path.
 *
 * No-op when the table/column is not registered (returns the value unchanged)
 * — callers can guard registered and unregistered columns with the same code.
 *
 * THROWS for `aadBinding: 'row'` columns: their AAD needs a row id this helper
 * has no way to know, and sealing under the wrong AAD would produce a row that
 * can never be decrypted again. Also THROWS for `ownKey` columns, which are not
 * sealed with the general key at all. Both have a dedicated writer instead.
 */
export function encryptColumnValueForWrite(table: string, column: string, value: unknown): unknown {
  const spec = encryptedColumnRegistry.find((s) => s.table === table && s.column === column);
  if (!spec) return value;
  if (spec.ownKey) {
    throw new Error(`${table}.${column} has its own key and its own writer; it cannot be sealed with the general key`);
  }
  return transformEncryptedColumnValue(spec, value);
}

export async function tableExists(executor: SecretReencryptionExecutor, table: string): Promise<boolean> {
  const rows = rowsFromResult(await executor.execute(sql`
    SELECT to_regclass(${`public.${table}`}) IS NOT NULL AS present
  `));
  return rows[0]?.present === true;
}

/**
 * Whether a registered location can be read. A missing column is normal after a
 * rollback: the older release still registers a column that the newer one
 * dropped. It holds nothing to rotate, so it is skipped and reported, never an
 * error. A mistyped registry row is caught by encryptedColumnCoverage.test.ts,
 * not here. Reads pg_attribute because information_schema also hides columns the
 * role may not read, and that must stay an error.
 */
export async function locationState(
  executor: SecretReencryptionExecutor,
  spec: Pick<EncryptedColumnSpec, 'table' | 'column'>,
): Promise<'present' | 'missing-table' | 'missing-column'> {
  const regclass = sql`to_regclass(${`public.${spec.table}`})`;
  const [row] = rowsFromResult(await executor.execute(sql`
    SELECT ${regclass} IS NOT NULL AS present,
      NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_attribute
        WHERE attrelid = ${regclass} AND attname = ${spec.column} AND attnum > 0 AND NOT attisdropped
      ) AS column_missing
  `));
  if (row?.present !== true) return 'missing-table';
  return row.column_missing === true ? 'missing-column' : 'present';
}

/** The one operator line for a registered column the database does not have. */
export function missingColumnLine(spec: Pick<EncryptedColumnSpec, 'table' | 'column'>): string {
  return `[secret-rotation] Skipping missing column ${spec.table}.${spec.column}`;
}

export async function fetchBatch(
  executor: SecretReencryptionExecutor,
  spec: EncryptedColumnSpec,
  lastId: string,
  batchSize: number,
): Promise<Array<{ id: string; value: unknown }>> {
  const idColumn = spec.idColumn ?? 'id';
  const rows = rowsFromResult(await executor.execute(sql`
    SELECT ${sql.identifier(idColumn)}::text AS id, ${sql.identifier(spec.column)} AS value
    FROM ${sql.identifier(spec.table)}
    WHERE ${sql.identifier(spec.column)} IS NOT NULL
      AND ${sql.identifier(idColumn)} > ${lastId}
    ORDER BY ${sql.identifier(idColumn)}
    LIMIT ${batchSize}
  `));

  return rows
    .filter((row) => typeof row.id === 'string')
    .map((row) => ({ id: row.id as string, value: row.value }));
}

/**
 * Writes the re-sealed value only if the row still holds exactly what was
 * read (compare-and-set). A concurrent save — a credential edit landing
 * between the read and this write — must never be overwritten with the
 * re-sealed OLD value. Returns false when the row changed; the next run picks
 * it up.
 */
async function updateValue(
  executor: SecretReencryptionExecutor,
  spec: EncryptedColumnSpec,
  id: string,
  previous: unknown,
  value: unknown,
): Promise<boolean> {
  const idColumn = spec.idColumn ?? 'id';
  const target = sql.identifier(spec.column);
  let assignment;
  let unchanged;
  if (spec.kind === 'json') {
    assignment = sql`${JSON.stringify(value)}::jsonb`;
    unchanged = sql`${target} = ${JSON.stringify(previous)}::jsonb`;
  } else if (spec.kind === 'text-array') {
    // Bound as ONE jsonb parameter: Drizzle expands a JS array into a
    // parenthesised parameter list, which `::text[]` cannot cast.
    assignment = sql`ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(value)}::jsonb))`;
    unchanged = sql`to_jsonb(${target}) = ${JSON.stringify(previous)}::jsonb`;
  } else {
    assignment = sql`${value as string}`;
    unchanged = sql`${target} = ${previous as string}`;
  }
  const updated = rowsFromResult(await executor.execute(sql`
    UPDATE ${sql.identifier(spec.table)}
    SET ${target} = ${assignment}
    WHERE ${sql.identifier(idColumn)} = ${id} AND ${unchanged}
    RETURNING 1 AS updated
  `));
  return updated.length > 0;
}

interface OwnKeyProof {
  /** Values still under the general key: what a rewrap would write. */
  legacyRows: number;
  /** Values already under the column's own key. */
  ownKeyRows: number;
  /** Of those, values that do not open with this process's own key. */
  unopenedRows: number;
  /** Row ids of those (at most MAX_LISTED_ROW_IDS). */
  unopenedIds: string[];
}

/**
 * Opens every value already under the column's own key with this process's
 * key. All of them, not a sample: one AES-GCM open per enrolled user is cheap
 * next to the scan itself, and a single value that does not open means the key
 * here is not the key the API uses.
 */
async function proveOwnKey(
  executor: SecretReencryptionExecutor,
  spec: EncryptedColumnSpec,
  batchSize: number,
): Promise<OwnKeyProof> {
  const proof: OwnKeyProof = { legacyRows: 0, ownKeyRows: 0, unopenedRows: 0, unopenedIds: [] };
  const keyConfigured = isMfaEncryptionKeyConfigured();
  let lastId = '00000000-0000-0000-0000-000000000000';
  while (true) {
    const rows = await fetchBatch(executor, spec, lastId, batchSize);
    if (rows.length === 0) break;
    for (const row of rows) {
      lastId = row.id;
      if (typeof row.value !== 'string') continue;
      if (isMfaEncryptedSecret(row.value)) {
        proof.ownKeyRows++;
        if (!keyConfigured) continue;
        let opened: string | null = null;
        try {
          opened = decryptMfaTotpSecret(row.value);
        } catch {
          // Error text is not kept: it can describe the value.
        }
        if (!opened) {
          proof.unopenedRows++;
          if (proof.unopenedIds.length < MAX_LISTED_ROW_IDS) proof.unopenedIds.push(row.id);
        }
      } else if (isEncryptedSecret(row.value)) {
        proof.legacyRows++;
      }
    }
  }
  return proof;
}

const SEALED_TOKEN_TEXT = /(?:enc:v[123]:|mfa:v1:)[A-Za-z0-9._:-]*/g;

/**
 * A row error as the walker reports it. A failed statement's message carries
 * the statement's parameters, which for the compare-and-set UPDATE are the
 * old and the new sealed value, so a database error is reported by its
 * SQLSTATE code only. Any other message has every sealed token replaced.
 */
export function describeRowError(err: unknown): string {
  const isQueryError = err instanceof Error
    && (err.name === 'DrizzleQueryError' || err.message.startsWith('Failed query:') || 'params' in err);
  if (isQueryError) {
    const cause = (err as { cause?: unknown }).cause;
    const code = cause && typeof cause === 'object' && typeof (cause as { code?: unknown }).code === 'string'
      ? (cause as { code: string }).code
      : null;
    return code ? `database error (SQLSTATE ${code})` : 'database error';
  }
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(SEALED_TOKEN_TEXT, '[sealed value]').slice(0, 300);
}

/** The operator line for own-key values that do not open beside others that do. */
export function ownKeyUnopenableLine(input: { unopenedRows: number; ownKeyRows?: number; ids: readonly string[] }): string {
  const listed = input.ids.length < input.unopenedRows ? ` (first ${input.ids.length})` : '';
  return `${input.unopenedRows} value(s) under the MFA key do not open although ${input.ownKeyRows === undefined ? 'others' : `${input.ownKeyRows - input.unopenedRows} other(s)`} do. `
    + `User id(s)${listed}: ${input.ids.join(', ')}. If MFA_ENCRYPTION_KEY here matches the API's (compare digests), these `
    + 'rows are damaged or were sealed under an earlier MFA key: reset these users\' second factor so they enrol again '
    + '(docs/operations/SECRET_ROTATION.md); verify fails on them until then';
}

/** Why an own-key column must not be rewrapped in this run, or null to go ahead. */
function ownKeyRefusal(proof: OwnKeyProof, allowUnproven: boolean): string | null {
  if (proof.legacyRows === 0) return null;
  if (!isMfaEncryptionKeyConfigured()) {
    return 'MFA_ENCRYPTION_KEY is not set in this environment; set it to the value the API uses and re-run';
  }
  // An AES-GCM value opens only with the key that sealed it, so "none open"
  // says the key is wrong. "Some open, some not" proves only that this key
  // sealed the ones that open: they may be the API's current rows (the rest
  // damaged or from an earlier MFA key), or rows from an earlier key that this
  // environment still holds (the rest the API's). Only comparing the key with
  // the API's tells them apart, so that case needs the operator's check.
  if (proof.unopenedRows > 0 && proof.unopenedRows === proof.ownKeyRows) {
    return `none of the ${proof.ownKeyRows} value(s) already under the MFA key open with MFA_ENCRYPTION_KEY `
      + 'in this environment, so it is not the key the API uses; no row was rewrapped';
  }
  if (proof.unopenedRows > 0 && !allowUnproven) {
    const opened = proof.ownKeyRows - proof.unopenedRows;
    return `${opened} of ${proof.ownKeyRows} value(s) already under the MFA key open and ${proof.unopenedRows} do not `
      + '(user ids listed): either those rows are damaged or were sealed under an earlier MFA key, or MFA_ENCRYPTION_KEY here '
      + 'is an earlier key and those rows are current; no row was rewrapped. Compare its digest with the API\'s '
      + '(docs/operations/SECRET_ROTATION.md); if they match, re-run with --allow-unproven-mfa-key and reset the listed users\' '
      + 'second factor';
  }
  if (proof.ownKeyRows === 0 && !allowUnproven) {
    return 'no value under the MFA key exists to prove MFA_ENCRYPTION_KEY against; enrol MFA on one account through the app '
      + 'and re-run, or check the key by hand and pass --allow-unproven-mfa-key (docs/operations/SECRET_ROTATION.md)';
  }
  return null;
}

export async function reencryptRegisteredSecrets(options: ReencryptSecretsOptions = {}): Promise<ReencryptSecretsStats> {
  const activeKeyId = getActiveSecretEncryptionKeyId();
  if (!activeKeyId) {
    throw new Error('APP_ENCRYPTION_KEY_ID is required before running registered secret re-encryption');
  }

  const executor = options.executor ?? db;
  const batchSize = Math.max(1, Math.min(options.batchSize ?? 250, 1000));
  const dryRun = options.dryRun ?? true;
  const logger = options.logger ?? console;
  const stats: ReencryptSecretsStats = {
    activeKeyId,
    dryRun,
    scanned: 0,
    changed: 0,
    updated: 0,
    contended: 0,
    skippedMissingTables: [],
    skippedMissingColumns: [],
    errors: [],
    refused: [],
    keyProof: { activeKeyId, entries: [], samplePerKey: null },
    keyRefusal: null,
    unopenableOwnKeyRows: [],
  };
  const registry = options.registry ?? encryptedColumnRegistry;
  const samplePerKey = Math.max(1, options.keyProofSamplePerKey ?? 50);

  const run = async () => {
    // Prove the general key before writing anything: every value written
    // below is sealed with this environment's material for the active key id,
    // and a value sealed with material the API does not hold is one it can
    // never open.
    stats.keyProof = await collectKeyProof(executor, registry, activeKeyId, batchSize, samplePerKey);
    stats.keyRefusal = activeKeyRefusal(stats.keyProof, options.allowUnprovenActiveKey === true);
    if (stats.keyRefusal) {
      logger.error(`[secret-rotation] Refused: ${stats.keyRefusal}`);
      return;
    }
    const unproven = unprovenActiveKeyWarning(stats.keyProof);
    if (unproven) logger.warn(unproven);

    for (const spec of registry) {
      const state = await locationState(executor, spec);
      if (state === 'missing-table') {
        stats.skippedMissingTables.push(spec.table);
        logger.warn(`[secret-rotation] Skipping missing table ${spec.table}`);
        continue;
      }
      if (state === 'missing-column') {
        stats.skippedMissingColumns.push(`${spec.table}.${spec.column}`);
        logger.warn(missingColumnLine(spec));
        continue;
      }

      if (spec.ownKey) {
        // Prove the key before writing anything: a rewrap under a key the API
        // does not hold destroys the value for good.
        const proof = await proveOwnKey(executor, spec, batchSize);
        const reason = ownKeyRefusal(proof, options.allowUnprovenMfaKey === true);
        if (proof.unopenedRows > 0 && proof.unopenedRows < proof.ownKeyRows) {
          stats.unopenableOwnKeyRows.push({ table: spec.table, column: spec.column, rows: proof.unopenedRows, ids: proof.unopenedIds });
          logger.warn(`[secret-rotation] ${spec.table}.${spec.column}: ${ownKeyUnopenableLine({ unopenedRows: proof.unopenedRows, ownKeyRows: proof.ownKeyRows, ids: proof.unopenedIds })}`);
        }
        if (reason) {
          stats.refused.push({ table: spec.table, column: spec.column, reason, rowsLeft: proof.legacyRows });
          logger.error(`[secret-rotation] Refused ${spec.table}.${spec.column}: ${reason} (${proof.legacyRows} legacy row(s) left unchanged)`);
          continue;
        }
        if (proof.legacyRows > 0 && proof.unopenedRows > 0) {
          logger.warn(`[secret-rotation] ${spec.table}.${spec.column}: rewrapping ${proof.legacyRows} row(s) on the operator's check of the MFA key (--allow-unproven-mfa-key)`);
        }
        if (proof.legacyRows > 0 && proof.ownKeyRows === 0) {
          logger.warn(`[secret-rotation] ${spec.table}.${spec.column}: rewrapping ${proof.legacyRows} row(s) under an MFA key no stored value proves (--allow-unproven-mfa-key)`);
        }
      }

      let lastId = '00000000-0000-0000-0000-000000000000';
      while (true) {
        const rows = await fetchBatch(executor, spec, lastId, batchSize);
        if (rows.length === 0) break;

        for (const row of rows) {
          lastId = row.id;
          stats.scanned++;

          try {
            // row.id is threaded through so row-bound columns rebuild exactly
            // the AAD their write path used; ignored by column-bound specs.
            const transformed = transformEncryptedColumnValue(spec, row.value, row.id);
            if (valuesEqual(transformed, row.value)) {
              continue;
            }

            stats.changed++;
            if (!dryRun) {
              if (await updateValue(executor, spec, row.id, row.value, transformed)) {
                stats.updated++;
              } else {
                stats.contended++;
                logger.warn(`[secret-rotation] ${spec.table}.${spec.column} row ${row.id} changed while being re-sealed; left for the next run`);
              }
            }
          } catch (err) {
            const message = describeRowError(err);
            stats.errors.push({ table: spec.table, column: spec.column, id: row.id, error: message });
            logger.error(`[secret-rotation] Failed ${spec.table}.${spec.column} row ${row.id}: ${message}`);
          }
        }
      }
    }
  };

  if (options.executor) {
    await run();
  } else {
    await withSystemDbAccessContext(run);
  }

  return stats;
}
