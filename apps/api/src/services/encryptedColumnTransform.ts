import {
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
  reencryptSecret,
  shouldReencryptSecret,
} from './secretCrypto';
import { decryptMfaTotpSecret, encryptMfaTotpSecret, isMfaEncryptedSecret } from './mfaSecretCrypto';
import { sealedKeyIds, V1_KEY_LABEL } from './secretRotationKeyIds';

/**
 * The pure half of the encrypted-column registry: the column spec type, the
 * AAD constructor and the value transform that seals plaintext secrets and
 * re-seals ciphertext under the active key. No database import, so a schema
 * module (db/schema/backup.ts's sealed provider_config column) can use the
 * exact transform the rotation walker in encryptedColumnRegistry.ts runs —
 * the two can never disagree on which leaves are secret or which AAD binds
 * them. encryptedColumnRegistry.ts re-exports everything here.
 */

export type EncryptedColumnKind = 'text' | 'text-array' | 'json';

export interface EncryptedColumnSpec {
  table: string;
  column: string;
  kind: EncryptedColumnKind;
  idColumn?: string;
  /**
   * How the ciphertext is bound to its location.
   *
   * 'column' (default) — AAD is `table.column`. Stops a blob being moved
   * between COLUMNS, which is all the historical columns need: their rows are
   * addressed by an id the tenant cannot choose.
   *
   * 'row' — AAD is `table.column:<row id>`. Additionally stops a blob being
   * moved between ROWS, which for a tenant-owned column means between TENANTS:
   * without it, someone with DB write access could paste another tenant's
   * ciphertext into their own row and have the application decrypt it back to
   * them. Row-bound columns must be written by a caller that knows the row id
   * (see services/tenantVariables.ts) — the generic
   * `encryptColumnValueForWrite` helper refuses them rather than sealing a
   * value under the wrong AAD.
   */
  aadBinding?: 'column' | 'row';
  /**
   * Override the `table.column` part of the AAD. Only for a column MOVED to a
   * new table, whose existing ciphertext was sealed under its old location:
   * the tag stays the column's logical identity so every stored value still
   * decrypts (notification channel config, #6379).
   */
  aadTag?: string;
  /**
   * Column-bound columns only: every writer seals with the column AAD and
   * every reader opens with it. The rotation walker then binds every value it
   * re-seals (an unbound legacy value is upgraded), whatever ENABLE_AAD_V3
   * says. Requires `readersPassBinding: true`. Row-bound columns behave this
   * way already.
   */
  alwaysAad?: boolean;
  /**
   * Column-bound columns: whether EVERY reader of the column opens it with the
   * column AAD. A bound (v3) value opens only for a reader that passes the
   * binding, so the walker upgrades an unbound value to bound (with
   * ENABLE_AAD_V3=true) only when this is true, and the rotation verify pass
   * counts a bound value in a column where it is false as unopenable.
   * Required on every column-bound row; kept true by the reader census in
   * services/__tests__/encryptedColumnReaders.contract.test.ts.
   */
  readersPassBinding?: boolean;
  /**
   * The column has its own key, and values sealed with the general
   * application key are legacy. The rotation walker opens those with the
   * column AAD and rewraps them under the column's own key, so the column
   * stops depending on the general key; values already under the own key and
   * unsealed values are left alone. The column has a dedicated writer:
   * `encryptColumnValueForWrite` refuses it.
   *
   * 'mfa' — `users.mfa_secret`, own key `MFA_ENCRYPTION_KEY` (mfaSecretCrypto.ts).
   */
  ownKey?: 'mfa';
  /**
   * JSON columns only: secret leaves identified by WHERE they sit, in addition
   * to the global `SECRET_JSON_KEYS` names. For a key too generic to seal in
   * every registered JSON column (`webhooks`), or one that only names a
   * credential in one place. Each path is object keys from the column root;
   * array positions are not segments, so a path to an array covers every
   * string entry in it.
   */
  secretJsonPaths?: readonly (readonly string[])[];
  /**
   * JSON columns only: a column-specific predicate over the leaf's path (object
   * keys from the column root), checked in addition to `SECRET_JSON_KEYS` and
   * `secretJsonPaths`. For a column whose secret names are a pattern rather
   * than a fixed list, or whose secrets can be objects whose every leaf must be
   * sealed (a backup destination's service-account credentials). Must be the
   * same predicate the column's response masking uses, so a leaf sealed at rest
   * is also masked on read.
   */
  isSecretLeaf?: (path: readonly string[]) => boolean;
  description: string;
}

/**
 * The AAD string for a registered column. The single constructor for both the
 * write path and the rotation walker, so the two can never derive a different
 * binding for the same column.
 */
export function columnAad(spec: EncryptedColumnSpec, rowId?: string): string {
  const base = spec.aadTag ?? `${spec.table}.${spec.column}`;
  if (spec.aadBinding !== 'row') return base;
  if (!rowId) {
    throw new Error(`${base} is row-bound: a row id is required to derive its AAD`);
  }
  return `${base}:${rowId}`;
}

const SECRET_JSON_KEYS = new Set([
  'secret',
  'webhookSecret',
  'clientSecret',
  'accessToken',
  'refreshToken',
  'token',
  'apiKey',
  'apiSecret',
  'apiKeyValue',
  'authToken',
  'authPassword',
  'routingKey',
  'integrationKey',
  'webhookUrl',
  'password',
  'privateKey',
  'encrypted',
  'elasticsearchApiKey',
  'elasticsearchPassword',
  'community',
  'authPassphrase',
  'privacyPassphrase',
  'authPassword',
  'privPassword',
]);

/** Whether `key` is one of the secret names sealed in every registered JSON column. */
export function isSecretJsonKey(key: string): boolean {
  return SECRET_JSON_KEYS.has(key);
}

function pathsEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((segment, index) => segment === b[index]);
}

/**
 * Whether the leaf at `path` (object keys from the column root) inside a
 * registered JSON column is a secret: its key is one of `SECRET_JSON_KEYS`, or
 * the path is one of the column's `secretJsonPaths`. The single definition
 * behind at-rest sealing below.
 */
export function isSecretJsonPath(
  path: readonly string[],
  secretPaths: readonly (readonly string[])[] = [],
): boolean {
  const key = path[path.length - 1];
  if (key !== undefined && SECRET_JSON_KEYS.has(key)) return true;
  return secretPaths.some((secretPath) => pathsEqual(secretPath, path));
}

// Gate AAD-binding rollout behind an env var so this branch can ship the
// machinery without forcing a v2 -> v3 rewrite across all production secrets
// at the same time. Flip to default-on once the rotation script has been run
// at least once with ENABLE_AAD_V3=true.
function aadV3Enabled(): boolean {
  return process.env.ENABLE_AAD_V3 === 'true';
}

const ENCRYPTED_V3_PREFIX = 'enc:v3:';

function maybeReencryptString(value: string, force: boolean, aad?: string, bindUnbound = false): string {
  // A v3 value is already bound, and v3 cannot be opened without its AAD, so
  // it is opened and re-sealed with the column binding whatever the flag says.
  // `bindUnbound` decides whether an UNBOUND value is upgraded to bound.
  const bound = value.startsWith(ENCRYPTED_V3_PREFIX);
  const withAad = aad && (bound || bindUnbound) ? aad : undefined;
  const opts = withAad ? { aad: withAad } : undefined;
  if (isEncryptedSecret(value)) {
    return shouldReencryptSecret(value, { targetWithAad: Boolean(withAad) })
      ? reencryptSecret(value, opts) ?? value
      : value;
  }
  if (!force) {
    return value;
  }
  // Plaintext reaching a registered column is a first encryption, not a
  // rotation, so it goes through `encryptSecret`. `reencryptSecret` requires an
  // active key id and throws without one, which would fail the whole write on a
  // deployment that has not set APP_ENCRYPTION_KEY_ID — the shipped default.
  // `encryptSecret` seals to v1 under the global key in that configuration,
  // matching how every other write path degrades.
  return encryptSecret(value, opts) ?? value;
}

interface JsonSecretWalk {
  secretPaths: readonly (readonly string[])[];
  isSecretLeaf?: (path: readonly string[]) => boolean;
  aad?: string;
  bindUnbound: boolean;
}

function transformJsonSecrets(value: unknown, path: readonly string[], walk: JsonSecretWalk): unknown {
  if (typeof value === 'string') {
    const secret = isSecretJsonPath(path, walk.secretPaths) || walk.isSecretLeaf?.(path) === true;
    if (isEncryptedSecret(value) || (secret && value.length > 0)) {
      return maybeReencryptString(value, secret, walk.aad, walk.bindUnbound);
    }
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((entry) => transformJsonSecrets(entry, path, walk));
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([entryKey, entryValue]) => [
        entryKey,
        transformJsonSecrets(entryValue, [...path, entryKey], walk),
      ])
    );
  }

  return value;
}

export function transformEncryptedColumnValue(
  spec: EncryptedColumnSpec,
  value: unknown,
  rowId?: string,
): unknown {
  // AAD binds the ciphertext to its schema location so a blob from one column
  // cannot be silently swapped into another. Only written for new v3 rows
  // (gated by ENABLE_AAD_V3); existing v2 rows continue to decrypt unchanged.
  //
  // Row-bound columns are exempt from that gate: they are new, so they have no
  // v2 rows to migrate and no flag day to coordinate. Their binding is applied
  // from the first write, which is also what makes it safe for the write path
  // and this walker to agree without consulting an env var.
  const aad = columnAad(spec, rowId);
  const bindUnbound = shouldBindUnboundValues(spec);

  if (spec.ownKey === 'mfa') {
    return typeof value === 'string' ? rewrapToMfaKey(value, aad) : value;
  }

  if (spec.kind === 'text') {
    return typeof value === 'string' ? maybeReencryptString(value, true, aad, bindUnbound) : value;
  }

  if (spec.kind === 'text-array') {
    return Array.isArray(value)
      ? value.map((entry) => typeof entry === 'string' ? maybeReencryptString(entry, true, aad, bindUnbound) : entry)
      : value;
  }

  return transformJsonSecrets(value, [], {
    secretPaths: spec.secretJsonPaths ?? [],
    isSecretLeaf: spec.isSecretLeaf,
    aad,
    bindUnbound,
  });
}

/**
 * Whether an unbound value in this column is sealed (or re-sealed) bound.
 * Row-bound and always-bound columns: always. Other columns: only with
 * ENABLE_AAD_V3=true AND when every reader passes the binding, since a bound
 * value is unreadable to a reader that does not.
 */
export function shouldBindUnboundValues(spec: EncryptedColumnSpec): boolean {
  if (spec.aadBinding === 'row' || spec.alwaysAad === true) return true;
  return aadV3Enabled() && spec.readersPassBinding === true;
}

/** Whether ENABLE_AAD_V3 is set for this process. */
export function isAadV3FlagOn(): boolean {
  return aadV3Enabled();
}

/**
 * `users.mfa_secret`: a value sealed with the general key (a row that predates
 * the MFA key) is opened with the column AAD, exactly as the login path's
 * migration read does, and rewrapped under the MFA key. Login already does this
 * one user at a time; doing it here removes the last general-key rows so the
 * general key can be retired without locking anyone out of TOTP.
 */
function rewrapToMfaKey(value: string, aad: string): string {
  if (isMfaEncryptedSecret(value) || !isEncryptedSecret(value)) return value;
  const plaintext = decryptSecret(value, { aad });
  if (!plaintext) return value;
  const rewrapped = encryptMfaTotpSecret(plaintext);
  if (!rewrapped) throw new Error('MFA secret rewrap produced no value');
  // Read back with the same key before the caller writes it: a value that does
  // not open must never replace the only copy of the user's second factor.
  let readBack: string | null = null;
  try {
    readBack = decryptMfaTotpSecret(rewrapped);
  } catch {
    readBack = null;
  }
  if (readBack !== plaintext) throw new Error('MFA secret rewrap did not read back; row left unchanged');
  return rewrapped;
}

/** One sealed value found inside a stored column value: its key label and whether it opened. */
export interface SealedLeafOpenResult {
  /** Key id, or the v1 / own-MFA-key label (secretRotationKeyIds.ts). */
  keyLabel: string;
  opened: boolean;
}

/**
 * Opens every sealed value inside a stored column value exactly as the
 * rotation walker does (the same `columnAad`, so a row-bound column needs its
 * row id), and an own-key column's own-key values with that key. Returns, per
 * sealed value, its key label and whether it opened. Never returns, logs or
 * keeps any value or error text: the rotation tool reports counts only.
 */
export function openSealedLeaves(spec: EncryptedColumnSpec, value: unknown, rowId?: string): SealedLeafOpenResult[] {
  const aad = columnAad(spec, rowId);
  const results: SealedLeafOpenResult[] = [];
  const open = (leaf: string) => {
    if (!isMfaEncryptedSecret(leaf) && !isEncryptedSecret(leaf)) return;
    let opened: string | null = null;
    try {
      if (isMfaEncryptedSecret(leaf)) {
        // Only an own-key column's reader opens these.
        opened = spec.ownKey === 'mfa' ? decryptMfaTotpSecret(leaf) : null;
      } else if (leaf.startsWith(ENCRYPTED_V3_PREFIX) && spec.aadBinding !== 'row' && spec.readersPassBinding === false) {
        // Opens with the binding, but a reader of this column passes none.
        opened = null;
      } else {
        opened = decryptSecret(leaf, { aad });
      }
    } catch {
      opened = null;
    }
    results.push({ keyLabel: sealedKeyIds(leaf)[0] ?? V1_KEY_LABEL, opened: Boolean(opened) });
  };
  const visit = (node: unknown) => {
    if (typeof node === 'string') open(node);
    else if (Array.isArray(node)) node.forEach(visit);
    else if (node && typeof node === 'object') Object.values(node as Record<string, unknown>).forEach(visit);
  };
  visit(value);
  return results;
}

/**
 * How many values inside a stored column value are secrets held in plain
 * text: the values `transformEncryptedColumnValue` would seal as a first
 * encryption (a non-empty string in a text column, a text-array entry, or a
 * JSON leaf at a secret path). An own-key column's plain values are not
 * sealed by the walker and are not counted. Count only.
 */
export function countPlaintextSecretValues(spec: EncryptedColumnSpec, value: unknown): number {
  if (spec.ownKey === 'mfa') return 0;
  const plain = (leaf: unknown): boolean =>
    typeof leaf === 'string' && leaf.length > 0 && !isEncryptedSecret(leaf) && !isMfaEncryptedSecret(leaf);
  if (spec.kind === 'text') return plain(value) ? 1 : 0;
  if (spec.kind === 'text-array') return Array.isArray(value) ? value.filter(plain).length : 0;
  const secretPaths = spec.secretJsonPaths ?? [];
  const visit = (node: unknown, path: readonly string[]): number => {
    if (typeof node === 'string') {
      const secret = isSecretJsonPath(path, secretPaths) || spec.isSecretLeaf?.(path) === true;
      return secret && plain(node) ? 1 : 0;
    }
    if (Array.isArray(node)) return node.reduce((n: number, entry) => n + visit(entry, path), 0);
    if (node && typeof node === 'object') {
      return Object.entries(node as Record<string, unknown>)
        .reduce((n, [key, entry]) => n + visit(entry, [...path, key]), 0);
    }
    return 0;
  };
  return visit(value, []);
}

/** How many sealed values inside a stored column value do not open (see `openSealedLeaves`). Count only. */
export function countUnopenableSealedValues(spec: EncryptedColumnSpec, value: unknown, rowId?: string): number {
  return openSealedLeaves(spec, value, rowId).filter((leaf) => !leaf.opened).length;
}
