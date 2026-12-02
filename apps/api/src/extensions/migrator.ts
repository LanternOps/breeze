import { lt, valid } from 'semver';
import type postgres from 'postgres';
import {
  MIGRATION_TABLE,
  hashSql,
  hasNoTransactionDirective,
  recordMigration,
  splitSqlStatements,
} from '../db/autoMigrate';
import {
  acquireMigrationAdvisoryLock,
  releaseMigrationAdvisoryLock,
  type MigrationLockWaitOptions,
} from '../db/migrationAdvisoryLock';
import type { ExtensionStateStore } from './stateStore';

/**
 * Transactional migrator for a single runtime extension.
 *
 * An extension's SQL migrations are applied into the SAME `breeze_migrations`
 * ledger as core migrations, under namespaced filenames (`<extension>/<file>`),
 * reusing the core boot loop's `hashSql` / `recordMigration` / `MIGRATION_TABLE`
 * so there is exactly one migration-tracking implementation.
 *
 * Concurrency contract (the load-bearing part):
 *   - The whole locked section runs on ONE dedicated connection obtained via
 *     `sql.reserve()`. A SESSION-level advisory lock is taken on that
 *     reserved connection, every per-file BEGIN/COMMIT transaction (issued via
 *     `reserved.unsafe`) runs on it, and the matching `pg_advisory_unlock` runs on it too. Because a
 *     session advisory lock is per-connection, pinning all three to the reserved
 *     connection is what makes the lock actually protect the migration set that
 *     spans multiple sequential transactions. (A transaction-scoped
 *     `pg_advisory_xact_lock` would release after the first file — wrong here.)
 *   - The lock is taken with a BOUNDED wait (#4144): `pg_try_advisory_lock`
 *     polled up to `MIGRATION_LOCK_TIMEOUT_MS`, logging the holder's pid while
 *     it waits. A holder that never lets go fails the boot with a
 *     `MigrationLockTimeoutError` instead of stalling it forever — see
 *     `db/migrationAdvisoryLock.ts`.
 *   - The applied-set is loaded AFTER the lock is held, so a second caller that
 *     waited on the lock sees the first caller's committed rows and skips
 *     them. Two concurrent callers for the same extension therefore apply the
 *     set exactly once.
 *
 * Each pending file executes wholesale inside one explicit BEGIN/COMMIT on the reserved connection, and its
 * namespaced ledger row is inserted in that SAME transaction — so a file that
 * fails rolls back with no ledger row (nothing half-applied, nothing recorded).
 */

/** One migration file to apply: the in-bundle filename and its raw SQL text. */
export interface ExtensionMigrationFile {
  filename: string;
  sql: string;
}

/**
 * The migrator's input. Decoupled from how the extension was delivered on
 * purpose: the SQL bytes are read up front by the loading path
 * (builtinExtensions.ts reads them off disk), so this core is unit-testable
 * with inline SQL.
 */
export interface MigratableExtension {
  /** Extension name — namespaces ledger rows, keys the advisory lock + store. */
  name: string;
  /** The incoming manifest version. */
  version: string;
  /** The manifest's declared schema-compatibility floor. */
  schemaCompatibilityFloor: string;
  /** Ordered candidate migration files (already sorted). */
  migrations: readonly ExtensionMigrationFile[];
}

/** The session advisory-lock key string for an extension. Exported for tests. */
export function extensionLockKey(name: string): string {
  return `breeze-extension:${name}`;
}

const TX_CONTROL_RE =
  /^(?:BEGIN|START\s+TRANSACTION|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE(?:\s+SAVEPOINT)?)\b/i;

const BANNED_STATEMENT_RES: ReadonlyArray<{ re: RegExp; label: string }> = [
  { re: /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\b/i, label: 'CREATE INDEX CONCURRENTLY' },
  { re: /\bREINDEX\b[\s\S]*\bCONCURRENTLY\b/i, label: 'REINDEX CONCURRENTLY' },
  { re: /\bVACUUM\b/i, label: 'VACUUM' },
];

/**
 * Reject a migration file that can't be applied atomically inside a
 * transaction: the `-- @no-transaction` opt-out, `CREATE INDEX CONCURRENTLY`,
 * `REINDEX ... CONCURRENTLY`, `VACUUM`, and explicit transaction-control
 * statements. Extension migrations MUST be transactional so a failure rolls
 * back cleanly with no ledger row. Uses the core splitter (comment/string aware)
 * so a banned keyword inside a string literal or comment is not a false hit.
 */
function assertExtensionMigrationSafe(file: ExtensionMigrationFile): void {
  if (hasNoTransactionDirective(file.sql)) {
    throw new Error(
      `extension migration "${file.filename}" is not permitted: -- @no-transaction migrations run outside a transaction and cannot be applied atomically`,
    );
  }
  for (const stmt of splitSqlStatements(file.sql)) {
    if (TX_CONTROL_RE.test(stmt.trimStart())) {
      throw new Error(
        `extension migration "${file.filename}" must not contain transaction-control statements (BEGIN/COMMIT/ROLLBACK/SAVEPOINT)`,
      );
    }
    for (const { re, label } of BANNED_STATEMENT_RES) {
      if (re.test(stmt)) {
        throw new Error(`extension migration "${file.filename}" must not contain ${label}`);
      }
    }
  }
}

type ReservedSql = postgres.ReservedSql & postgres.Sql;

async function acquireExtensionLock(
  conn: ReservedSql,
  name: string,
  wait: MigrationLockWaitOptions,
): Promise<void> {
  await acquireMigrationAdvisoryLock(conn, extensionLockKey(name), { ...wait, label: '[extensions]' });
}

async function releaseExtensionLock(conn: ReservedSql, name: string): Promise<void> {
  await releaseMigrationAdvisoryLock(conn, extensionLockKey(name));
}

/** Namespaced ledger rows already applied for this extension. */
async function loadAppliedExtensionMigrations(
  conn: ReservedSql,
  name: string,
): Promise<Set<string>> {
  // MIGRATION_TABLE is a hardcoded constant (never user input); the LIKE
  // pattern is parameterized.
  const rows = await conn.unsafe<{ filename: string }[]>(
    `SELECT filename FROM ${MIGRATION_TABLE} WHERE filename LIKE $1`,
    [`${name}/%`],
  );
  return new Set(rows.map((r) => r.filename));
}

/** Read-only view of an extension's ledger parity: which of its on-disk
 *  migration files are missing from `breeze_migrations`, and which are
 *  present with a checksum that no longer matches the on-disk file. */
export interface ExtensionMigrationParity {
  missing: string[];
  mismatched: string[];
}

/**
 * Checks (never applies) whether an extension's on-disk migrations are fully
 * reflected in the ledger — the `mode: 'worker'` counterpart to
 * {@link reconcileExtensionMigrations} (wave 3.5d-b, #4086). A worker-role
 * process never runs extension migrations; it only verifies that some
 * api/all-role process already has, exactly like `db/migrationParity.ts`
 * does for core migrations.
 *
 * Takes a plain `postgres.Sql` (pool or single connection) — this is a
 * one-shot read with no lock and no transaction, unlike
 * `reconcileExtensionMigrations`'s reserved-connection + advisory-lock
 * section.
 */
export async function checkExtensionMigrationParity(
  extension: Pick<MigratableExtension, 'name' | 'migrations'>,
  sql: postgres.Sql,
): Promise<ExtensionMigrationParity> {
  const { name, migrations } = extension;
  // Same namespaced LIKE query as loadAppliedExtensionMigrations, but reading
  // checksums too since parity is about content, not just presence.
  const rows = await sql.unsafe<{ filename: string; checksum: string }[]>(
    `SELECT filename, checksum FROM ${MIGRATION_TABLE} WHERE filename LIKE $1`,
    [`${name}/%`],
  );
  const ledger = new Map(rows.map((row) => [row.filename, row.checksum]));

  const missing: string[] = [];
  const mismatched: string[] = [];
  for (const file of migrations) {
    const ledgerName = `${name}/${file.filename}`;
    const ledgerChecksum = ledger.get(ledgerName);
    if (ledgerChecksum === undefined) {
      missing.push(ledgerName);
      continue;
    }
    if (hashSql(file.sql) !== ledgerChecksum) {
      mismatched.push(ledgerName);
    }
  }
  return { missing, mismatched };
}

/**
 * Rollback refusal: code older than the highest schema floor ever recorded for
 * the extension means the live schema already moved past what this code
 * supports. Reads only, so the read-only boot path (#11741) runs it too.
 */
export async function assertNotBelowSchemaFloor(
  name: string,
  version: string,
  stateStore: ExtensionStateStore,
): Promise<void> {
  const highestFloor = await stateStore.highestSchemaFloor(name);
  if (highestFloor && valid(version) && valid(highestFloor) && lt(version, highestFloor)) {
    throw new Error(
      `refusing to apply extension "${name}" ${version}: it is OLDER than the highest recorded schema floor ${highestFloor} — a code rollback below the live schema floor is not allowed`,
    );
  }
}

/**
 * Apply an extension's pending migrations transactionally, under a per-extension
 * advisory lock, enforcing the rollback and rolling-update gates first.
 *
 * @param extension  what to apply (name/version/floor/migration files)
 * @param sql        a postgres.js client (its pool is fine; a reserved
 *                   connection is checked out internally for the locked section)
 * @param stateStore persistence for schema floors + active version
 * @param rollout    'rolling' enforces the active-version floor gate; 'replace'
 *                   is the explicit escape hatch for a floor-raising upgrade
 * @param lockWait   overrides for the bounded advisory-lock wait; production
 *                   passes none, so the deadline comes from
 *                   `MIGRATION_LOCK_TIMEOUT_MS`
 */
export async function reconcileExtensionMigrations(
  extension: MigratableExtension,
  sql: postgres.Sql,
  stateStore: ExtensionStateStore,
  rollout: 'rolling' | 'replace',
  lockWait: MigrationLockWaitOptions = {},
): Promise<void> {
  const { name, version } = extension;
  const floor = extension.schemaCompatibilityFloor;

  // ── 1. Validate every candidate file BEFORE any DB work (fail fast). A file
  //       already in the ledger could only have passed this same check when it
  //       was first applied, so validating the whole set is equivalent to
  //       validating just the pending subset — and needs no DB round-trip.
  for (const file of extension.migrations) {
    assertExtensionMigrationSafe(file);
  }

  // ── 2. Rollback refusal: incoming code older than the highest schema floor
  //       ever recorded means the live schema already moved past what this code
  //       supports. Refuse.
  await assertNotBelowSchemaFloor(name, version, stateStore);

  // ── 3. Rolling-update gate: during a rolling deploy the previous version is
  //       still serving. If it is below the incoming schema floor, the new
  //       migrations would break it mid-rollout — require an explicit replace.
  if (rollout === 'rolling') {
    const row = await stateStore.get(name);
    const activeVersion = row?.activeVersion ?? null;
    if (activeVersion && valid(activeVersion) && valid(floor) && lt(activeVersion, floor)) {
      throw new Error(
        `refusing rolling update for extension "${name}": the active version ${activeVersion} is below the incoming schema compatibility floor ${floor} — deploy this as a non-rolling (replace) rollout instead`,
      );
    }
  }

  // ── 4. Apply pending files on ONE reserved connection, under the session
  //       advisory lock. Lock, per-file transactions, and unlock all pinned to
  //       `reserved` — see the concurrency contract at the top of this file.
  // postgres.js 4's ReservedSql is not a Sql, which Breeze's lock/ledger helpers take (drizzle-team/drizzle-orm#6686)
  const reserved = (await sql.reserve()) as ReservedSql;
  try {
    await acquireExtensionLock(reserved, name, lockWait);
    try {
      const applied = await loadAppliedExtensionMigrations(reserved, name);
      for (const file of extension.migrations) {
        const ledgerName = `${name}/${file.filename}`;
        if (applied.has(ledgerName)) continue;
        const checksum = hashSql(file.sql);
        // Explicit transaction on the RESERVED connection. postgres.js reserved
        // connections don't expose `.begin`, and we must not let the tx run on a
        // different pooled connection than the one holding the advisory lock —
        // so drive BEGIN/COMMIT/ROLLBACK by hand on `reserved`. The whole file
        // plus its ledger INSERT share this one transaction, so a failing file
        // rolls back with no ledger row.
        await reserved.unsafe('BEGIN');
        try {
          await reserved.unsafe(file.sql);
          await recordMigration(reserved, ledgerName, checksum);
          await reserved.unsafe('COMMIT');
        } catch (error) {
          await reserved.unsafe('ROLLBACK').catch(() => {});
          throw error;
        }
      }
    } finally {
      await releaseExtensionLock(reserved, name);
    }
  } finally {
    reserved.release();
  }

  // ── 5. Record the floor this version applied (idempotent upsert keyed by
  //       name+version). Only reached once every file committed.
  await stateStore.recordSchemaFloor(name, version, floor);
}
