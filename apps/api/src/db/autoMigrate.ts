// Canonicalize NODE_ENV before anything reads it — this is a standalone CLI
// entrypoint (db:migrate) that, via seed, gates on NODE_ENV. See #917 (L-6).
import '../config/normalizeNodeEnv';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { ensureAppRole } from './ensureAppRole';
import { ensureClusterRoles } from './ensureClusterRoles';
import { ReadOnlyDatabaseError } from './readOnlyDatabase';
import {
  acquireMigrationAdvisoryLock,
  releaseMigrationAdvisoryLock,
  type MigrationLockWaitOptions,
} from './migrationAdvisoryLock';
import { seed } from './seed';

const MIGRATION_FILE_PATTERN = /^\d{4}-.*\.sql$/;
// IMPORTANT: MIGRATION_TABLE is a hardcoded constant — never accept user input.
// Exported so the extension migrator writes namespaced rows into the SAME
// ledger (`<extension>/<file>`) through the same table name, never a copy.
export const MIGRATION_TABLE = 'breeze_migrations';

export interface PlannedMigration {
  ledgerName: string;
  filePath: string;
}

/**
 * Core filenames (already discovered+sorted), resolved to absolute paths.
 *
 * Core migrations are the ONLY thing this planner knows about. Extension
 * migrations are applied by the extension migrator
 * (`extensions/migrator.ts`), which writes its own namespaced rows
 * (`<extension>/<file>`) into the SAME `breeze_migrations` ledger — this
 * planner never sees them and never applies them.
 */
export function planMigrations(coreFilenames: string[]): PlannedMigration[] {
  return coreFilenames.map((filename) => ({
    ledgerName: filename,
    filePath: path.join(resolveMigrationsDir(), filename),
  }));
}

/**
 * Split ledger rows into checksum-verifiable (core) vs skipped (namespaced
 * extension rows).
 *
 * A row is verifiable here only if it is a bare core filename. Namespaced
 * `<extension>/<file>` rows belong to the extension migrator, which owns their
 * checksums; the core boot loop has no file on disk to hash them against and
 * must not treat their absence from `planMigrations` as drift.
 *
 * Exported for `scripts/check-drift.ts`, which reports the skipped rows.
 */
export function partitionLedgerRows(
  ledgerFilenames: string[],
): { verify: string[]; skip: string[] } {
  const verify: string[] = [];
  const skip: string[] = [];

  for (const filename of ledgerFilenames) {
    if (filename.includes('/')) skip.push(filename);
    else verify.push(filename);
  }

  return { verify, skip };
}

// One `<extension>/<file>` segment: no separators, no `..`, ends in `.sql`.
const EXTENSION_LEDGER_ROW_PATTERN = /^([A-Za-z0-9][A-Za-z0-9_-]*)\/([^/\\]+\.sql)$/;

/**
 * Split namespaced extension ledger rows (the `skip` half of
 * {@link partitionLedgerRows}) into rows whose migration file is still on disk
 * and rows whose file is genuinely gone (#10357).
 *
 * `scripts/check-drift.ts` used to report every `<extension>/<file>` row as
 * "belongs to an extension not present on disk" and exit 1 under strict mode,
 * even when the extension's migrations directory was right there — so it
 * failed on every dev DB with the workspace extension. `extensionFileExists`
 * maps a row to its file the way the extension migrator does
 * (`ledgerName = \`${name}/${file.filename}\``). A row that does not parse as
 * exactly one `<extension>/<file>.sql` pair, or tries to escape its directory,
 * is never probed and counts as absent.
 */
export function classifyExtensionLedgerRows(
  extensionRows: string[],
  extensionFileExists: (extension: string, filename: string) => boolean,
): { present: string[]; absent: string[] } {
  const present: string[] = [];
  const absent: string[] = [];

  for (const row of extensionRows) {
    const match = EXTENSION_LEDGER_ROW_PATTERN.exec(row);
    const filename = match?.[2];
    if (!match || !filename || filename.startsWith('..')) {
      absent.push(row);
      continue;
    }
    if (extensionFileExists(match[1]!, filename)) present.push(row);
    else absent.push(row);
  }

  return { present, absent };
}

/**
 * Compute a SHA-256 hex hash of SQL content for checksum tracking.
 */
export function hashSql(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Known, verified-safe in-place edits to ALREADY-SHIPPED migrations.
 *
 * The checksum guard (step 6) normally refuses to boot if an applied
 * migration's file content changed — editing shipped migrations is forbidden.
 * The rare exception is a forward-fix that is provably equivalent/idempotent
 * for any DB that already applied the original. For those, we heal the recorded
 * checksum (from -> to) instead of crashing the upgrade.
 *
 * Each entry MUST be a deliberate, reviewed pair of exact checksums. A mismatch
 * that is NOT an exact from->to match still throws. Only DBs that recorded the
 * `from` checksum are touched — fresh installs / DBs that never applied the
 * original are unaffected (they apply the current file normally).
 *
 * #994 edited 2026-05-25-b/c (`::bytea` -> `convert_to(payload, 'UTF8')`) to fix
 * audit-chain hashing; the change is equivalent for already-chained rows. Only
 * v0.67.1 DBs recorded the originals, so without this they crash on the
 * v0.68.x upgrade with a checksum mismatch.
 */
export const CHECKSUM_RECONCILIATIONS: Record<
  string,
  { from: string; to: string; reason: string }
> = {
  '2027-01-22-233700-portal-domain-verification.sql': {
    from: '81aa600faa48aba3a0138d2dfed5116e877d8673de0fe98de73508067e686135',
    to: '5dfa9aab8f5d789213cda7c9133bcf93ea04eea848680a6301cb66a5b49ad98e',
    reason: 'CIPP integration: verified_method/evidence widen to include the cipp method (2027-03-03-140000 re-adds both constraints live)',
  },
  '2026-05-25-b-audit-log-checksum-chain.sql': {
    from: 'ccb3893ad6a659bcbebd759c9f3caef777f62ab0b9bc72b1d7a7bf7a6448fd7b',
    to: '813160a82318e5e8da0320749efc2e47ee3319d949b9fc68e2447398c5313fdc',
    reason: "#994: ::bytea -> convert_to(payload,'UTF8') for audit-chain hashing",
  },
  '2026-05-25-c-audit-log-checksum-canonical-fix.sql': {
    from: '71df754e3171079848092df7fda360a3619e8760e288d219bdb76071fa6b0cde',
    to: '214ebca196629d81d54610bad9ff79fef8b2b5bfb19c0b024a4cf2a6b230f693',
    reason: '#994: canonical audit-chain fix (companion to 2026-05-25-b)',
  },
  '2026-06-27-a-update-rings-partner-scope.sql': {
    from: '116206c6dca9085c7b539ce9a0adc00ca686a290ccf103c77476198d2d8ea73d',
    to: '343795b2cdc3ab7ac938d0b0ad71360b69f32e1a6219cd7e4c591842f14e9dd0',
    reason: '#1936: guard patch_policies org_id backfill for already partner-scoped reruns',
  },
  '2026-06-27-b-patch-approvals-partner-scope.sql': {
    from: 'e7047df7bf793525af48e8bd0f6ce9eadee38b8fdb10227bf7b387595fb44384',
    to: '83cf9d01bf2030bb1cf063c4624c3847d9eac71ce90ae4d511228a98d14eaca6',
    reason: '#1936: guard patch_approvals org_id backfill for already partner-scoped reruns; note why step-3 dedup needs no org_id guard',
  },
  '2026-07-16-td-synnex-sftp-price-file.sql': {
    from: '8e08c23f4e1dfc6ceeb8c4624d9536c037f4062d287598b2ae106c3529d5dc08',
    to: 'dc7be5f3209a46f4120f653eb4575ec5b64a6a23126e937a412afad7f26efc6a',
    reason: '0.95.1: GRANT/REVOKE CREATE ON SCHEMA public around ALTER FUNCTION ... OWNER TO breeze_search so a NOSUPERUSER migrator (DO managed doadmin) can complete the owner change. v0.95.0 succeeded only on superuser DBs; heal those (already applied) instead of crashing their upgrade.',
  },
  // #2622 (v0.97.1) rewrote 8 shipped v0.97.0 migrations to move custom-GUC
  // elevation (`SET "breeze.scope" = 'system'`) out of SECURITY DEFINER function
  // ATTRIBUTES and into in-body `set_config()` save/restore, because a NOSUPERUSER
  // migrator (DO managed doadmin) cannot set a dotted GUC via a function attribute
  // (42501). #2622 edited them in place on the premise that they were unrecorded on
  // every prod DB — true only for the hosted droplets, where v0.97.0 crash-looped
  // before recording them. A SELF-HOSTER on a SUPERUSER Postgres (stock compose
  // `postgres` role) applied all 8 successfully under v0.97.0 and recorded the
  // ORIGINAL checksums, so their v0.97.1 upgrade crashes on the first mismatch
  // (2026-07-27-a). The heal only updates the recorded checksum — it never re-runs
  // the file — and the functions already installed from the original v0.97.0 files
  // are correct on a superuser DB (the attribute form works there); the rewrite only
  // matters for NOSUPERUSER fresh installs. So healing from->to is safe for any DB
  // that recorded the original. Same class as #994 (2026-05-25-b/c). See v0.97.2.
  '2026-07-27-a-feature-policy-reference-ownership.sql': {
    from: '9952e3f19bef5dd3b7c220da12b78eeb2913b8ff104ccff36d2b296e30ded5d1',
    to: '457a7b60e3ed3cfd07129555884586571b48dabc8b0faed8d8d00c7a9aadbe4d',
    reason: '#2622 (v0.97.1): move breeze.scope elevation from function attribute to in-body set_config wrapper/_impl split; superuser DBs applied the original v0.97.0 file, heal their recorded checksum instead of crashing the upgrade.',
  },
  '2026-07-27-c-backup-feature-settings-parity.sql': {
    from: '580c79814c1b052b1e0c754734f5443d8301754d4166f711a8e90a4537d18d1f',
    to: 'ac2bfad2139259d07413a06d868404c9fbf4a48c95fc6d7293fe924422fc9f9a',
    reason: '#2622 (v0.97.1): move breeze.scope elevation from function attribute to in-body set_config; superuser DBs applied the original v0.97.0 file, heal their recorded checksum instead of crashing the upgrade.',
  },
  '2026-07-29-serialize-config-policy-assignment-integrity.sql': {
    from: '1f86a8d5cfb959b8a05d5cb024a8ea9469ed4f1415c9fd1cc8ab4531b4da9dad',
    to: '764823aaad4d70f79aba2a825ad03312e5f67298fa3b8b90c254c60f39231dbc',
    reason: '#2622 (v0.97.1): move breeze.scope elevation from function attribute to in-body set_config; superuser DBs applied the original v0.97.0 file, heal their recorded checksum instead of crashing the upgrade.',
  },
  '2026-07-30-serialize-bulk-config-assignment-target-moves.sql': {
    from: 'b2cdbe2abbcae223383d8b08441827d577f029324a49c71b8772b60dbb4aecce',
    to: 'f29f46d509fc61fe189e705b71cbe1990f4782268c59213c0fbe0e531edda52b',
    reason: '#2622 (v0.97.1): move breeze.scope elevation from function attribute to in-body set_config; superuser DBs applied the original v0.97.0 file, heal their recorded checksum instead of crashing the upgrade.',
  },
  '2026-08-01-a-serialize-feature-policy-references.sql': {
    from: '59155c400eb121d928410921c2ba9398292c6ef5d9281d448583181b94604517',
    to: '33ce95085962995061b610a2b136922f00cba952520c8f2c8c2c6a0e88459da0',
    reason: '#2622 (v0.97.1): move breeze.scope elevation from function attribute to in-body set_config; superuser DBs applied the original v0.97.0 file, heal their recorded checksum instead of crashing the upgrade.',
  },
  '2026-08-01-b-serialize-backup-policy-references.sql': {
    from: '1521cebd097f33636076c681f8f2ffaca717eac67f3ed109e8156038de5846fc',
    to: '38db1a87a05ff1b48e66cc1e5882e12abdcbd5312aaf7abfc4a6a484c410f77f',
    reason: '#2622 (v0.97.1): move breeze.scope elevation from function attribute to in-body set_config; superuser DBs applied the original v0.97.0 file, heal their recorded checksum instead of crashing the upgrade.',
  },
  '2026-08-01-c-serialize-onedrive-policy-references.sql': {
    from: '39f7be62ec5711780aea7fcd9d55b5b5078fd2b1c34e0f60258b559fadb50405',
    to: '7b719a186561f6fb2ece633fd974547dcc5bde995d4867e0ce905e964aae7658',
    reason: '#2622 (v0.97.1): move breeze.scope elevation from function attribute to in-body set_config; superuser DBs applied the original v0.97.0 file, heal their recorded checksum instead of crashing the upgrade.',
  },
  '2026-08-01-d-harden-feature-reference-serialization.sql': {
    from: '9183e3acd9c145b76f1bcdcb25f7982826aafe5465fb5ee126fe35df03dfd0e8',
    to: '6be4c7fa5b808e4ca51f63824f6d5b286f0b8dfc081ed8a43cc33f731fdb6148',
    reason: '#2622 (v0.97.1): advisory-lock gate function had breeze.scope attributes dropped outright; superuser DBs applied the original v0.97.0 file, heal their recorded checksum instead of crashing the upgrade.',
  },
  '2026-08-19-contacts.sql': {
    from: '4b6559271dbc35c85e342756a3892909a7f2cee58e4b5bdc8e04207ffe842a64',
    to: 'e586cb0f8474e3a84d06638def12268896bba260d3c4568679e90935cc6e1a52',
    reason:
      "#3316: bound the two backfill projections with left(...) at the destination column widths. The original raises 22001 on a sites.contact / organizations.billing_contact value longer than varchar(255)/(320)/(64), which aborts the whole migration run. Equivalent for any DB that already applied the original: applying it successfully proves no value exceeded a limit, so left(...) would have returned those same strings unchanged — heal the recorded checksum rather than crashing the upgrade.",
  },
  '2026-12-12-120100-security-quarantine-execution-authority.sql': {
    from: '1a2b018b817bf5e8a10b2b9efc02e68fec7d4f729a6fb1f6b0b2518a388386cc',
    to: '70abfb92fbf75b96d5ed7788fdac76218403a71032ced4a4da853e7749641500',
    reason:
      'v0.122.1: SET CONSTRAINTS ALL IMMEDIATE after the grandfathering UPDATE. The UPDATE queues events on the deferred backup-settings parity trigger, so the ALTER TABLEs after it fail with "pending trigger events" on any DB with security feature links (v0.122.0 crash-looped there). The original only completed on DBs where the UPDATE matched no row, where firing zero pending events changes nothing; the hosted EU DB had the fixed file applied by hand under the original checksum. Heal the recorded checksum rather than crashing the upgrade.',
  },
  '2027-03-03-120000-cipp-native.sql': {
    from: 'c45e232ef0975a60cd51cd7400a0e1688bba18ccfb1bc0a23ac0a9b1964f4907',
    to: 'b1dd4e98ef8ccdccea4b51765ed0d40c164880643bf795656f1aafbf3ed46722',
    reason:
      'cipp-hudu: guard the legacy cipp_connections -> cipp_integrations promotion on to_regclass so a fresh install survives it. A fresh DB never ran the ee/cipp extension, so cipp_connections is absent and the unguarded SELECT failed with 42P01 before the first cipp migration could finish; the DO block skips the promotion when the table is missing and runs it unchanged when present. DBs that already applied the set_config version never re-run the promotion (it is idempotent and already ran), so the guard changes nothing for them; heal the recorded checksum rather than crashing the upgrade.',
  },
};

/**
 * True if a migration file opts out of the default transactional apply.
 *
 * Detection: the directive `-- @no-transaction` must appear at the start
 * of a line (leading whitespace permitted) anywhere in the file. The
 * marker is a plain SQL comment so the file remains executable through
 * stock psql tooling. Statements like `CREATE INDEX CONCURRENTLY`,
 * `REINDEX CONCURRENTLY`, and `VACUUM` are forbidden inside a tx by
 * Postgres and require this opt-out.
 *
 * Exported for unit testing.
 */
export function hasNoTransactionDirective(content: string): boolean {
  return /^\s*--\s*@no-transaction\b/m.test(content);
}

/**
 * Every SQL function/procedure name a migration file (re)defines via
 * `CREATE FUNCTION` / `CREATE OR REPLACE FUNCTION` / `CREATE PROCEDURE` /
 * `CREATE OR REPLACE PROCEDURE`.
 *
 * Names are matched case-insensitively and returned lowercase, schema-
 * qualified exactly as written (e.g. `public.breeze_device_child_orgid_tables`).
 * Line comments (`-- ...`) are stripped first so a comment that merely
 * *mentions* a `CREATE ... FUNCTION` statement (documentation, changelog
 * prose) is never mistaken for a real definition.
 *
 * This is a name-detector, not a SQL parser: it does not understand dollar-
 * quoted bodies, so a `--` sequence inside a string literal or a PL/pgSQL
 * comment would also be stripped. That's fine for this purpose — the only
 * thing scanned for is the `CREATE ... FUNCTION <name>` header itself, which
 * migrations in this repo never construct from a string literal.
 *
 * Used by `__tests__/integration/replayMigration.ts` to find every LATER
 * migration that must be re-applied after a suite replays an EARLIER one by
 * path, so the database ends up in the same state a fresh `autoMigrate` run
 * produces instead of reverting a function to an older body for the rest of
 * that vitest process (#3205 W07 / PR #4838).
 *
 * Exported for unit testing.
 */
export function extractDefinedFunctionNames(content: string): string[] {
  const withoutLineComments = content.replace(/--[^\n]*/g, '');
  const pattern = /\bcreate\s+(?:or\s+replace\s+)?(?:function|procedure)\s+("?[\w.]+"?)/gi;
  const names = new Set<string>();
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(withoutLineComments)) !== null) {
    names.add(match[1]!.replace(/"/g, '').toLowerCase());
  }
  return [...names].sort();
}

/**
 * Every constraint name a migration file (re)writes via
 * `ADD CONSTRAINT` / `DROP CONSTRAINT [IF EXISTS]` / `ALTER CONSTRAINT` /
 * `VALIDATE CONSTRAINT` / `RENAME CONSTRAINT a TO b` (both names).
 *
 * The constraint-side twin of `extractDefinedFunctionNames` (#6700 / #6701):
 * replaying a file that drops and re-adds a CHECK re-narrows it to that file's
 * list, and replaying one that runs `ALTER CONSTRAINT x NOT DEFERRABLE` undoes
 * a later deferrable conversion — so `replayMigration` must also re-apply every
 * later file that rewrites the same constraint name.
 *
 * Returned lowercase with double quotes stripped. Line comments are stripped
 * first, same as the function detector. Deliberately NOT matched:
 * - `SET CONSTRAINTS ...` (transaction-local, rewrites nothing).
 * - an inline `CONSTRAINT x` clause in `CREATE TABLE` — a replayed
 *   `CREATE TABLE IF NOT EXISTS` never rewrites the existing table.
 * - names built at runtime (`format('... ALTER CONSTRAINT %I ...', r.conname)`),
 *   e.g. the loop in `2026-09-12-100001-org-lifecycle-foundations.sql`. Those
 *   are invisible to a text scan; a suite whose replay collides with one must
 *   restore that state explicitly after `replayMigration` returns.
 *
 * Names are not table-qualified (Postgres scopes them per table), so an
 * unrelated same-named constraint on another table over-selects — harmless,
 * because shipped migrations are idempotent and re-applying one just re-runs it.
 *
 * Exported for unit testing.
 */
export function extractTouchedConstraintNames(content: string): string[] {
  const withoutLineComments = content.replace(/--[^\n]*/g, '');
  const names = new Set<string>();
  const normalize = (raw: string) => raw.replace(/"/g, '').toLowerCase();
  const touch = /\b(?:add|drop|alter|validate)\s+constraint\s+(?:if\s+exists\s+)?("[^"]+"|\w+)/gi;
  let match: RegExpExecArray | null;
  while ((match = touch.exec(withoutLineComments)) !== null) {
    names.add(normalize(match[1]!));
  }
  const rename = /\brename\s+constraint\s+("[^"]+"|\w+)\s+to\s+("[^"]+"|\w+)/gi;
  while ((match = rename.exec(withoutLineComments)) !== null) {
    names.add(normalize(match[1]!));
    names.add(normalize(match[2]!));
  }
  return [...names].sort();
}

/**
 * Which of `laterFiles` (every shipped migration AFTER the replayed base, in
 * filename order) must be re-applied after replaying `baseContent` so the
 * database ends in the state a fresh `autoMigrate` leaves it in.
 *
 * A later file is selected when it (re)defines a function name, or rewrites a
 * constraint name, already in the tracked set. The set starts as the base
 * file's names and grows with every selected file's names — a transitive
 * closure (#5788): a re-applied file can roll back a function/constraint the
 * base never mentioned, and every later writer of THAT name is still ahead in
 * this single forward scan. Function and constraint names are tracked
 * separately so a function and a constraint that happen to share a name never
 * cross-select.
 *
 * Pure (no I/O) and exported for unit testing; `replayMigration` in
 * `__tests__/integration/replayMigration.ts` executes the result.
 */
export function selectReplayFollowers(
  baseContent: string,
  laterFiles: ReadonlyArray<{ name: string; content: string }>,
): string[] {
  const functions = new Set(extractDefinedFunctionNames(baseContent));
  const constraints = new Set(extractTouchedConstraintNames(baseContent));
  const selected: string[] = [];
  if (functions.size === 0 && constraints.size === 0) return selected;
  for (const { name, content } of laterFiles) {
    const laterFunctions = extractDefinedFunctionNames(content);
    const laterConstraints = extractTouchedConstraintNames(content);
    const hit = laterFunctions.some((n) => functions.has(n)) || laterConstraints.some((n) => constraints.has(n));
    if (!hit) continue;
    selected.push(name);
    for (const n of laterFunctions) functions.add(n);
    for (const n of laterConstraints) constraints.add(n);
  }
  return selected;
}

/**
 * Split a SQL file into individual statements for no-transaction execution.
 *
 * Postgres's simple-query protocol wraps multi-statement single queries
 * in an implicit transaction — fatal for `CREATE INDEX CONCURRENTLY`,
 * which Postgres refuses to run inside any transaction (CI proved this
 * the first time we tried). The fix is to send each statement as its
 * own command on the wire.
 *
 * This is a small targeted splitter, not a full SQL lexer. It handles
 * the shapes used by no-transaction migrations in this repo:
 *   - Line comments (`-- ...`) — stripped before splitting.
 *   - Single- and double-quoted literals — `;` inside is preserved.
 *   - Dollar-quoted blocks (`$$ ... $$`, `$tag$ ... $tag$`) — `;` inside is preserved.
 *
 * Returns the statements in original order with surrounding whitespace
 * stripped and empty fragments removed.
 *
 * Exported for unit testing.
 */
export function splitSqlStatements(content: string): string[] {
  // 1. Strip line comments — they can carry stray semicolons.
  const stripped = content.replace(/--[^\n]*$/gm, '');

  const out: string[] = [];
  let buf = '';
  let i = 0;
  while (i < stripped.length) {
    const ch = stripped[i]!;

    // Single-quoted string literal: 'foo''bar'
    if (ch === "'") {
      buf += ch;
      i++;
      while (i < stripped.length) {
        const c = stripped[i]!;
        buf += c;
        i++;
        if (c === "'") {
          if (stripped[i] === "'") {
            buf += stripped[i]!;
            i++;
          } else {
            break;
          }
        }
      }
      continue;
    }

    // Double-quoted identifier: "foo""bar"
    if (ch === '"') {
      buf += ch;
      i++;
      while (i < stripped.length) {
        const c = stripped[i]!;
        buf += c;
        i++;
        if (c === '"') {
          if (stripped[i] === '"') {
            buf += stripped[i]!;
            i++;
          } else {
            break;
          }
        }
      }
      continue;
    }

    // Dollar-quoted: $$...$$ or $tag$...$tag$
    if (ch === '$') {
      const tagMatch = stripped.slice(i).match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (tagMatch) {
        const close = tagMatch[0];
        buf += close;
        i += close.length;
        const end = stripped.indexOf(close, i);
        if (end === -1) {
          buf += stripped.slice(i);
          i = stripped.length;
        } else {
          buf += stripped.slice(i, end + close.length);
          i = end + close.length;
        }
        continue;
      }
    }

    if (ch === ';') {
      const trimmed = buf.trim();
      if (trimmed.length > 0) out.push(trimmed);
      buf = '';
      i++;
      continue;
    }

    buf += ch;
    i++;
  }

  const tail = buf.trim();
  if (tail.length > 0) out.push(tail);
  return out;
}

/**
 * Determine the database state based on whether key tables exist.
 *
 * - `fresh`  — no `users` table → run every migration from scratch
 * - `legacy` — `users` exists but `breeze_migrations` is empty → mark 0001-0065 as applied
 * - `normal` — `breeze_migrations` has rows → run only pending migrations
 */
export function detectState(
  usersExist: boolean,
  breezeMigrationsExist: boolean,
): 'fresh' | 'legacy' | 'normal' {
  if (!usersExist) return 'fresh';
  if (!breezeMigrationsExist) return 'legacy';
  return 'normal';
}

/**
 * Decide whether autoMigrate should abort because the unprivileged
 * `breeze_app` role is not going to exist when the migration loop runs.
 *
 * `ensureAppRole()` returning `false` means it was skipped (neither
 * BREEZE_APP_DB_PASSWORD nor POSTGRES_PASSWORD reached this process — most
 * commonly because turbo stripped the var; see #4048). That's only a
 * problem if `breeze_app` doesn't already exist some other way (e.g. a
 * docker-compose dev DB that pre-creates it) — in that case, proceeding
 * anyway lets the migration loop run ~135 files deep before dying on the
 * opaque Postgres 42704 `role "breeze_app" does not exist`. Pulled out as a
 * pure function so the decision is unit-testable without a live database.
 */
export function assertAppRoleBootstrapped(
  roleEnsured: boolean,
  breezeAppRoleExists: boolean,
): void {
  if (roleEnsured || breezeAppRoleExists) return;
  throw new Error(
    '[auto-migrate] Refusing to proceed: the `breeze_app` role does not exist and ' +
      "ensureAppRole() could not create it because neither BREEZE_APP_DB_PASSWORD nor " +
      "POSTGRES_PASSWORD is set in this process's environment. Set one of those two " +
      'variables. If you invoked this via `pnpm db:migrate` (which runs through turbo), ' +
      "confirm the variable is listed in turbo.json's `globalPassThroughEnv` — turbo " +
      'silently strips any env var not declared there or in a task-level `env`/' +
      '`passThroughEnv`, and a plain DATABASE_URL connection will otherwise proceed as ' +
      'the admin/superuser and fail confusingly, many migration files later, with ' +
      'Postgres error 42704.',
  );
}

/** Resolve the directory containing numbered .sql migration files. */
function resolveMigrationsDir(): string {
  try {
    // ESM (dev): autoMigrate.ts lives at src/db/ → resolve ../../migrations
    const thisFile = fileURLToPath(import.meta.url);
    return path.resolve(path.dirname(thisFile), '..', '..', 'migrations');
  } catch {
    // CJS bundle (Docker): import.meta.url is unavailable
    return path.join(process.cwd(), 'migrations');
  }
}

/**
 * Discover the core migration filenames present in this checkout, in apply
 * order. Exported for the integration-test ledger-drift guard
 * (`__tests__/integration/globalSetup.ts`), which compares the connected
 * database's `breeze_migrations` ledger against exactly this set to detect a
 * shared test DB polluted by another worktree's branch (#3066/#3064).
 */
export async function discoverCoreMigrationFilenames(): Promise<string[]> {
  return (await readdir(resolveMigrationsDir()))
    .filter((name) => MIGRATION_FILE_PATTERN.test(name))
    .sort((a, b) => a.localeCompare(b));
}

async function tableExists(client: postgres.Sql, tableName: string): Promise<boolean> {
  const result = await client`
    SELECT EXISTS (
      SELECT FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = ${tableName}
    )
  `;
  return result[0]?.exists === true;
}

async function trackingTableHasRows(client: postgres.Sql): Promise<boolean> {
  const result = await client.unsafe(
    `SELECT EXISTS (SELECT 1 FROM ${MIGRATION_TABLE} LIMIT 1)`,
  );
  return result[0]?.exists === true;
}

async function ensureTrackingTable(client: postgres.Sql): Promise<void> {
  await client.unsafe(`
    CREATE TABLE IF NOT EXISTS ${MIGRATION_TABLE} (
      filename TEXT PRIMARY KEY,
      checksum TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

/**
 * Whether this session can write. `transaction_read_only` reflects both a
 * database/role default of `default_transaction_read_only = on` (how a managed
 * provider fences a full disk) and a hot standby. #11731.
 */
async function sessionIsReadOnly(client: postgres.Sql): Promise<boolean> {
  const rows = await client`SELECT current_setting('transaction_read_only') AS ro`;
  return rows[0]?.ro === 'on';
}

/**
 * Startup needs a write the database will not take. Called only on the
 * read-only path, so a writable boot never reaches it.
 */
export function readOnlyStartupError(needs: string): ReadOnlyDatabaseError {
  return new ReadOnlyDatabaseError(
    `[auto-migrate] Refusing to start: the database is read-only ` +
      `(transaction_read_only = on, SQLSTATE 25006) and startup needs to ${needs}. ` +
      'Nothing was changed. Common causes: the database provider switched it to read-only ' +
      '(often because its storage is full: `default_transaction_read_only = on`), or ' +
      'DATABASE_URL points at a read replica / hot standby. Make the database writable ' +
      '(free or add storage, or point DATABASE_URL at the primary) and restart the API. ' +
      'If this image is newer than the schema, starting the previous image (which needs no ' +
      'new migrations) also works while the database stays read-only.',
  );
}

/** Load already-applied migration checksums from the tracking table. */
async function loadApplied(client: postgres.Sql): Promise<Map<string, string>> {
  const rows = await client.unsafe<{ filename: string; checksum: string }[]>(
    `SELECT filename, checksum FROM ${MIGRATION_TABLE}`,
  );
  return new Map(rows.map((row) => [row.filename, row.checksum]));
}

/**
 * Record a migration as applied. Exported so the extension migrator inserts its
 * namespaced ledger row (`<extension>/<file>`) through the exact same statement
 * and table as the core boot loop — no duplicated INSERT logic.
 */
export async function recordMigration(
  sql: postgres.Sql | postgres.TransactionSql,
  filename: string,
  checksum: string,
): Promise<void> {
  await sql.unsafe(
    `INSERT INTO ${MIGRATION_TABLE} (filename, checksum) VALUES ($1, $2) ON CONFLICT (filename) DO NOTHING`,
    [filename, checksum],
  );
}

/** The highest legacy migration number that should be marked as applied for legacy DBs. */
export const LEGACY_CUTOFF = 65;

/**
 * Settings every core migration runs under, so that the migration set applies
 * the same way for the least-privileged owner role a fresh install can use
 * (LOGIN, CREATEDB, CREATEROLE, owner of the database, no SUPERUSER, no
 * BYPASSRLS) as it does for a superuser (#8991):
 *
 * - `breeze.scope = 'system'`. Most tables are FORCE ROW LEVEL SECURITY, which
 *   binds the owner role too. 122 shipped migrations write rows without electing
 *   system scope themselves (the frozen baseline in `migrationRlsScope.test.ts`,
 *   #4518). On a role that does not bypass RLS, an unscoped INSERT aborts with
 *   42501 and an unscoped UPDATE/DELETE silently matches zero rows. Those files
 *   are content-hash immutable and have already run on every existing install,
 *   so a fix-forward migration cannot reach a fresh install. The runner has to
 *   supply the scope. A superuser/BYPASSRLS run is unaffected by RLS either way.
 *   Every file that sorts after that guard's `BASELINE_CUTOFF` is required to
 *   elect system scope itself before its first write.
 * - `createrole_self_grant = 'set, inherit'` (PG16+). PG16 gives a CREATEROLE
 *   creator ADMIN on a role it creates but no membership, so a later
 *   `ALTER ... OWNER TO <that role>` fails with "must be able to SET ROLE"
 *   (`2026-07-16-td-synnex-sftp-price-file.sql`, `breeze_search`). With this
 *   setting, roles created inside a migration are granted back to the migrating
 *   role (SET + INHERIT membership), which matches how DigitalOcean's `doadmin`
 *   behaves. A superuser ignores the setting. The GUC does not exist before
 *   PG16, hence the version guard.
 *
 * `'transaction'` scopes both settings to the per-file transaction, which is
 * re-established on every file and so survives a postgres.js reconnect.
 * `'session'` is for `-- @no-transaction` files, where each statement commits
 * on its own. It relies on the migration connection staying the same for the
 * whole file, which is why `autoMigrate` disables postgres.js's connection
 * recycling (`max_lifetime: 0`). `MIGRATION_SESSION_RESET_SQL` undoes it after
 * the file.
 */
export function migrationSessionSql(lifetime: 'transaction' | 'session'): string {
  const isLocal = lifetime === 'transaction' ? 'true' : 'false';
  return `SELECT set_config('breeze.scope', 'system', ${isLocal});
DO $$ BEGIN
  IF current_setting('server_version_num')::int >= 160000 THEN
    PERFORM set_config('createrole_self_grant', 'set, inherit', ${isLocal});
  END IF;
END $$;`;
}

/**
 * Restores what `migrationSessionSql('session')` changed, back to the
 * role/database defaults. Without it, the settings would carry over to the
 * `afterMigration` hook and the ledger work that follow. It runs only when the
 * file succeeds. A failing statement aborts the whole run, and `autoMigrate`
 * then closes the connection along with the settings.
 */
export const MIGRATION_SESSION_RESET_SQL = `RESET "breeze.scope";
DO $$ BEGIN
  IF current_setting('server_version_num')::int >= 160000 THEN
    EXECUTE 'RESET createrole_self_grant';
  END IF;
END $$;`;

/**
 * Apply one transactional migration file and record its ledger row atomically,
 * under `migrationSessionSql('transaction')`. Used for the fresh-database
 * baseline and for every pending file.
 */
export async function applyMigrationInTransaction(
  client: postgres.Sql,
  filename: string,
  content: string,
  checksum: string,
): Promise<void> {
  await client.begin(async (tx) => {
    await tx.unsafe(migrationSessionSql('transaction'));
    await tx.unsafe(content);
    await tx.unsafe(
      `INSERT INTO ${MIGRATION_TABLE} (filename, checksum) VALUES ($1, $2)`,
      [filename, checksum],
    );
  });
}

/**
 * The session advisory-lock key for the CORE migration run. Exported for
 * tests. Mirrors `extensions/migrator.ts`'s per-extension lock
 * (`extensionLockKey` / `hashtextextended(key, 0)`) — same primitive, one
 * lock for the whole core run instead of one per extension.
 */
export const CORE_MIGRATION_LOCK_KEY = 'breeze-core-migrations';

/**
 * Acquire/release the core-migration session advisory lock. Defense-in-depth
 * against two processes racing `autoMigrate()` against the same database
 * (e.g. a rolling deploy briefly running two api-role replicas that both
 * auto-migrate on boot) — normally harmless since every migration is
 * idempotent and the ledger INSERT is `ON CONFLICT DO NOTHING`, but a lock
 * removes the window entirely rather than relying on that.
 *
 * The wait is bounded (#4144): a holder that never lets go fails this boot
 * with a `MigrationLockTimeoutError` naming its pid after
 * `MIGRATION_LOCK_TIMEOUT_MS`, instead of stalling it forever. See
 * `migrationAdvisoryLock.ts`.
 *
 * `client` here is the SAME `postgres(connectionString, { max: 1 })` pool
 * used for the rest of the run: with a pool ceiling of 1 there is only ever
 * one physical connection to hand out, so every query for the life of this
 * function — transactional or not — runs on that one backend session, and a
 * session-scoped advisory lock taken on it before any other query stays
 * held for the whole run. A separately `.reserve()`d connection (the
 * extension migrator's approach, needed there because it shares a
 * general-purpose pool) would be redundant here.
 */
async function acquireCoreMigrationLock(
  client: postgres.Sql,
  wait: MigrationLockWaitOptions = {},
): Promise<void> {
  await acquireMigrationAdvisoryLock(client, CORE_MIGRATION_LOCK_KEY, { ...wait, label: '[auto-migrate]' });
}

async function releaseCoreMigrationLock(client: postgres.Sql): Promise<void> {
  await releaseMigrationAdvisoryLock(client, CORE_MIGRATION_LOCK_KEY);
}

/**
 * Single-track migration runner for Breeze.
 *
 * Replaces both Drizzle's built-in migrator and the manual SQL runner with one
 * unified system.  All migrations live in `apps/api/migrations/` as numbered
 * SQL files (0001-baseline.sql through 0065-xxx.sql and beyond).
 */
/**
 * Test-harness hooks. Production callers pass nothing; the only consumer is
 * CI's `check:migrations` replay (#5361), which seeds multi-tenant fixture
 * rows between migrations so set-based DML in a LATER migration runs against
 * rows spread over several partners — the state that broke v0.111.0 on US
 * and that an empty CI database never exercises.
 */
export interface AutoMigrateOptions {
  /**
   * Runs after each pending migration commits (its ledger row included), on
   * the same pinned migration connection, outside any transaction. A throw
   * aborts the run like a failing migration would.
   */
  afterMigration?: (client: postgres.Sql, filename: string) => Promise<void>;
  /**
   * Overrides for the bounded core-lock wait (#4144). Production leaves this
   * unset, so the wait comes from `MIGRATION_LOCK_TIMEOUT_MS`. The integration
   * suite passes a short deadline here instead of changing the environment.
   */
  lockWait?: MigrationLockWaitOptions;
}

export async function autoMigrate(options: AutoMigrateOptions = {}): Promise<void> {
  const connectionString =
    process.env.DATABASE_URL || 'postgresql://breeze:breeze@localhost:5432/breeze';

  // `max_lifetime: 0` turns off postgres.js's connection recycling, which by
  // default ends a connection after 30-60 minutes and silently opens a new one
  // for the next query. A long run (an index build on a large install) would
  // then lose the session advisory lock and, mid `-- @no-transaction` file, the
  // session-level migration settings (#8991). The connection is meant to be
  // pinned for the whole run, and this keeps it pinned.
  const client = postgres(connectionString, { max: 1, max_lifetime: 0 });

  try {
    await acquireCoreMigrationLock(client, options.lockWait);
    try {
      await runCoreMigrations(client, options);
    } finally {
      await releaseCoreMigrationLock(client);
    }
  } finally {
    await client.end();
  }
}

async function runCoreMigrations(
  client: postgres.Sql,
  options: AutoMigrateOptions,
): Promise<void> {
  const migrationsDir = resolveMigrationsDir();
  console.log(`[auto-migrate] Migrations directory: ${migrationsDir}`);

  // ── 0. Read-only database? (#11731) ─────────────────────────────────
  //    A read-only database rejects every write and every DDL statement,
  //    idempotent ones included (`CREATE TABLE IF NOT EXISTS` fails with
  //    25006 even when the table exists). When it is read-only, this run only
  //    reads: it proceeds if the schema is already current, and otherwise
  //    stops with a ReadOnlyDatabaseError that names the condition. The
  //    writable path below is unchanged.
  const readOnly = await sessionIsReadOnly(client);
  if (readOnly) {
    console.warn(
      '[auto-migrate] Database is read-only (transaction_read_only = on). ' +
        'Checking the ledger without writing; startup continues only if no migration is pending.',
    );
  }

  // ── 1. Ensure the tracking table exists ──────────────────────────────
  if (!readOnly) {
    await ensureTrackingTable(client);
  } else if (!(await tableExists(client, MIGRATION_TABLE))) {
    throw readOnlyStartupError(`create the \`${MIGRATION_TABLE}\` ledger (this looks like a fresh database)`);
  }

  // ── 2. Detect database state ─────────────────────────────────────────
  const usersExist = await tableExists(client, 'users');
  const hasRows = await trackingTableHasRows(client);
  const state = detectState(usersExist, hasRows);
  console.log(`[auto-migrate] Database state: ${state}`);

  // ── 3. Read migration files ──────────────────────────────────────────
  let allFiles: string[];
  try {
    allFiles = await discoverCoreMigrationFilenames();
  } catch (error) {
    // Only a genuinely absent migrations directory is a benign "nothing to
    // do". EACCES/ENOTDIR/etc. must fail loudly — swallowing them here used
    // to let the process continue against an unmigrated database and fail
    // later with confusing missing-table errors.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    console.log('[auto-migrate] No migration files found, skipping');
    return;
  }

  if (allFiles.length === 0) {
    console.log('[auto-migrate] No migration files found, skipping');
    return;
  }

  const migrationPlan = planMigrations(allFiles);

  // ── 4. Load already-applied checksums ────────────────────────────────
  const applied = await loadApplied(client);

  // ── 5. Handle fresh/legacy: baseline pre-consolidation migrations ───
  if (readOnly && state !== 'normal') {
    throw readOnlyStartupError(
      state === 'fresh' ? 'apply the baseline schema to a fresh database' : 'baseline a legacy database ledger',
    );
  }
  if (state === 'fresh') {
    // Fresh DB: run the baseline (0001) then mark 0002-0065 as applied
    // since they're already reflected in the baseline.
    const baseline = allFiles.find((f) => f.startsWith('0001-'));
    if (baseline) {
      const sqlPath = path.join(migrationsDir, baseline);
      const content = await readFile(sqlPath, 'utf8');
      const checksum = hashSql(content);
      console.log(`[auto-migrate] Applying baseline: ${baseline}`);
      await applyMigrationInTransaction(client, baseline, content, checksum);
      applied.set(baseline, checksum);
    }
    // Mark 0002-0065 as applied (already in baseline)
    for (const filename of allFiles) {
      const num = parseInt(filename.slice(0, 4), 10);
      if (num <= 1 || num > LEGACY_CUTOFF) continue;
      if (applied.has(filename)) continue;

      const sqlPath = path.join(migrationsDir, filename);
      const content = await readFile(sqlPath, 'utf8');
      const checksum = hashSql(content);

      await recordMigration(client, filename, checksum);
      applied.set(filename, checksum);
    }
    console.log('[auto-migrate] Fresh database: baseline applied, legacy migrations marked');
  } else if (state === 'legacy') {
    // Legacy DB: schema already exists, mark 0001-0065 as applied
    console.log(
      '[auto-migrate] Legacy database detected, marking existing migrations as applied...',
    );
    for (const filename of allFiles) {
      const num = parseInt(filename.slice(0, 4), 10);
      if (num > LEGACY_CUTOFF) break;
      if (applied.has(filename)) continue;

      const sqlPath = path.join(migrationsDir, filename);
      const content = await readFile(sqlPath, 'utf8');
      const checksum = hashSql(content);

      await recordMigration(client, filename, checksum);
      applied.set(filename, checksum);
      console.log(`[auto-migrate] Baselined: ${filename}`);
    }
  }

  // ── 6. Validate checksums for already-applied migrations ─────────────
  const { verify: ledgerRowsToVerify, skip: ledgerRowsToSkip } = partitionLedgerRows([
    ...applied.keys(),
  ]);
  for (const filename of ledgerRowsToSkip) {
    console.warn(
      `[auto-migrate] skipping checksum for ${filename} — extension-owned ledger row`,
    );
  }
  const verifiableLedgerRows = new Set(ledgerRowsToVerify);
  for (const migration of migrationPlan) {
    const filename = migration.ledgerName;
    if (!verifiableLedgerRows.has(filename)) continue;
    const priorChecksum = applied.get(filename);
    if (!priorChecksum) continue;

    const content = await readFile(migration.filePath, 'utf8');
    const currentChecksum = hashSql(content);

    if (priorChecksum !== currentChecksum) {
      const reconciliation = CHECKSUM_RECONCILIATIONS[filename];
      if (
        reconciliation &&
        reconciliation.from === priorChecksum &&
        reconciliation.to === currentChecksum
      ) {
        if (readOnly) {
          throw readOnlyStartupError(`reconcile the recorded checksum of ${filename}`);
        }
        // Known, verified-safe forward-fix to a shipped migration: heal the
        // recorded checksum instead of crashing the upgrade. Exact from->to
        // match only; any other change still throws below.
        await client.unsafe(
          `UPDATE ${MIGRATION_TABLE} SET checksum = $1 WHERE filename = $2`,
          [currentChecksum, filename],
        );
        applied.set(filename, currentChecksum);
        console.log(
          `[auto-migrate] Reconciled checksum for ${filename} (known forward-fix: ${reconciliation.reason})`,
        );
        continue;
      }
      throw new Error(
        `Migration checksum mismatch for ${filename}. ` +
          'The file changed after being applied. Add a new migration instead.',
      );
    }
  }

  // ── 6a. Read-only: stop here if anything is pending; otherwise skip every
  //        write below. ensureAppRole is skipped too: ALTER ROLE / GRANT /
  //        REVOKE are all rejected on a read-only database. The role, its
  //        password and its grants stay as the last writable boot left them,
  //        so a BREEZE_APP_DB_PASSWORD rotated since then is NOT applied (the
  //        request pool then fails to authenticate, and the warning below is
  //        the explanation). The request-role check in databaseStartup still
  //        runs and still refuses an unsafe role.
  if (readOnly) {
    const pending = migrationPlan.filter((m) => !applied.has(m.ledgerName)).map((m) => m.ledgerName);
    if (pending.length > 0) {
      const shown = pending.slice(0, 5).join(', ');
      const more = pending.length > 5 ? ` and ${pending.length - 5} more` : '';
      throw readOnlyStartupError(
        `apply ${pending.length} pending migration(s) (${shown}${more})`,
      );
    }
    console.warn(
      '[auto-migrate] All migrations already applied; database is read-only, so the ' +
        'breeze_app role refresh (password from BREEZE_APP_DB_PASSWORD/POSTGRES_PASSWORD, grants) ' +
        'is skipped this boot. A password rotated since the last writable boot is not applied ' +
        'until the database is writable again.',
    );
    await assertSeededReadOnly(client);
    return;
  }

  // ── 6b. Ensure the unprivileged `breeze_app` role exists BEFORE applying
  //        post-baseline migrations. Several migrations declare RLS
  //        policies with `FOR ALL TO breeze_app`; on a truly fresh DB those
  //        statements fail with `role "breeze_app" does not exist` if the
  //        role isn't created first. Idempotent — safe on every run. We
  //        still call ensureAppRole again at step 7b so any tables created
  //        in this loop receive the privilege grants.
  //
  //        If ensureAppRole was skipped (no password env var reached this
  //        process — e.g. turbo stripped it) AND breeze_app doesn't already
  //        exist (e.g. a fresh/scratch DB that compose didn't pre-provision),
  //        fail fast here with a pointed error instead of letting the
  //        migration loop run ~135 files deep and die on the opaque
  //        Postgres 42704 `role "breeze_app" does not exist` (#4048).
  const roleEnsured = await ensureAppRole();
  if (!roleEnsured) {
    const roleRow = await client`
      SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'breeze_app') AS exists
    `;
    assertAppRoleBootstrapped(roleEnsured, Boolean(roleRow[0]?.exists));
  }

  // ── 6c. Roles only migrations create (breeze_audit_admin, breeze_search)
  //        and breeze_app's membership. A database-only restore into a new
  //        cluster loses them while the ledger still says the migrations ran
  //        (#11929). Before the loop, so a pending migration that GRANTs to
  //        them can apply. Never fatal; see ensureClusterRoles.ts.
  await ensureClusterRoles(client, { phase: 'pre-migration' });

  // ── 7. Apply pending migrations ──────────────────────────────────────
  let appliedCount = 0;
  for (const migration of migrationPlan) {
    const filename = migration.ledgerName;
    if (applied.has(filename)) continue;

    const content = await readFile(migration.filePath, 'utf8');
    const checksum = hashSql(content);

    // Migrations marked with `-- @no-transaction` at the top run OUTSIDE
    // a transaction. Required for statements Postgres forbids inside a
    // tx — most notably `CREATE INDEX CONCURRENTLY`, which is the
    // non-blocking variant we need on hot multi-million-row tables
    // (devices, audit_logs, agent_logs) where a normal CREATE INDEX
    // takes a SHARE lock and stalls every agent heartbeat / log ship /
    // audit write for the duration of the build (#753 P0).
    //
    // Idempotency contract: a no-transaction migration MUST be safe to
    // re-apply on partial failure — every statement should use
    // `IF NOT EXISTS` / `IF EXISTS` / `CREATE OR REPLACE`. If the SQL
    // succeeds but the breeze_migrations INSERT fails, the next run
    // will re-apply the file; that's why `CREATE INDEX CONCURRENTLY IF
    // NOT EXISTS` is the canonical pattern here. Recovery from a
    // failed CONCURRENTLY (which leaves an invalid index) requires an
    // operator to `DROP INDEX <name>` before the next deploy.
    const isNoTransaction = hasNoTransactionDirective(content);
    console.log(
      `[auto-migrate] Applying: ${filename}${isNoTransaction ? ' (no-transaction)' : ''}`,
    );
    if (isNoTransaction) {
      // Send statements one at a time so each command leaves the
      // driver as its own simple-query exchange. Sending the whole
      // file via `client.unsafe(content)` would group the statements
      // and Postgres treats a multi-statement simple query as an
      // implicit transaction — which `CREATE INDEX CONCURRENTLY`
      // refuses to run inside.
      const statements = splitSqlStatements(content);
      await client.unsafe(migrationSessionSql('session'));
      for (const stmt of statements) {
        await client.unsafe(stmt);
      }
      await client.unsafe(MIGRATION_SESSION_RESET_SQL);
      await client.unsafe(
        `INSERT INTO ${MIGRATION_TABLE} (filename, checksum) VALUES ($1, $2)`,
        [filename, checksum],
      );
    } else {
      await applyMigrationInTransaction(client, filename, content, checksum);
    }
    appliedCount++;
    await options.afterMigration?.(client, filename);
  }

  if (appliedCount > 0) {
    console.log(`[auto-migrate] Applied ${appliedCount} migration(s)`);
  } else {
    console.log('[auto-migrate] All migrations already applied');
  }

  // ── 7b. Re-run ensureAppRole so any tables created in step 7 receive
  //        the standard privilege grants. Idempotent.
  await ensureAppRole();
  // Then the object privileges a role-less restore drops for the
  // migration-created roles (#11929).
  await ensureClusterRoles(client, { phase: 'post-migration' });

  // ── 8. Auto-seed if no users exist ───────────────────────────────────
  if (!(await hasAnyUser(client))) {
    console.log('[auto-migrate] No users found, running initial seed...');
    await seed();
    console.log('[auto-migrate] Initial seed complete');
  } else {
    console.log('[auto-migrate] Database already seeded');
  }
}

/**
 * Whether any user exists. `users` is FORCE ROW LEVEL SECURITY. For a migrating
 * role that does not bypass RLS, an unscoped read sees zero rows and would
 * re-seed on every boot (#8991), so read under system scope like the
 * migrations. A read only: `set_config` is allowed on a read-only database.
 */
async function hasAnyUser(client: postgres.Sql): Promise<boolean> {
  const userCheck = await client.begin(async (tx) => {
    await tx.unsafe(`SELECT set_config('breeze.scope', 'system', true)`);
    return tx`SELECT id FROM users LIMIT 1`;
  });
  return userCheck.length > 0;
}

/** Read-only counterpart of step 8: an unseeded database cannot be seeded now. */
async function assertSeededReadOnly(client: postgres.Sql): Promise<void> {
  if (!(await hasAnyUser(client))) {
    throw readOnlyStartupError('run the initial seed (no users exist yet)');
  }
  console.log('[auto-migrate] Database already seeded');
}
