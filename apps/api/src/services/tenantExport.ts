/**
 * Tenant Export Service (Task 30 — GDPR Right-of-Access export)
 *
 * Streams a single ZIP containing one JSON file per `getOrgCascadeDeleteOrder()`
 * table for the requested org, plus a `manifest.json` with sha256 checksums.
 *
 * Reuses the cascade list as the source of truth — every table that holds
 * org-scoped rows in the cascade is exported, so erasure ⇔ export are
 * symmetric. Adding a new org-scoped table to the cascade list also adds
 * it to the export.
 *
 * Memory note: only the row locations of a large table grow with it, by about
 * 15 bytes per row. Its rows are read in batches, each batch is hashed and
 * compressed as it arrives, and the route spools the ZIP to a private file
 * before it answers.
 *
 * Consistency: each table is one snapshot. Different tables are read in
 * different transactions, so the export as a whole is not.
 *
 * Auth: gated at the route layer (platformAdmin). No tenant-scope checks
 * are performed here.
 */

import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { open, unlink, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { addAbortSignal, PassThrough, Writable, type Readable } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { ZipArchive } from 'archiver';
import { sql } from 'drizzle-orm';
import * as dbModule from '../db';
import { withoutAutoPrepareCounting } from '../db/autoPrepare';
import { getOrgCascadeDeleteOrder } from './tenantCascade';
import { createAuditLog } from './auditService';
import { resolveManifestSpoolBase } from './backupManifestSpool';
import {
  buildTenantExportPlan,
  type ExportTablePlan,
  type TenantExportPolicyRegistry,
} from './tenantExportPolicy';
import { getTenantExportPolicyRegistry } from './tenantExportPolicyRegistry';

export interface ExportManifestEntry {
  name: string;
  sha256: string;
  rowCount: number;
}

export interface ExportManifest {
  exportedAt: string;
  orgId: string;
  actor: string;
  actorEmail?: string;
  breezeApiVersion?: string;
  files: ExportManifestEntry[];
}

export interface TenantExportResult {
  manifest: ExportManifest;
  zipBuffer: Buffer;
}

export interface SpooledTenantExport {
  manifest: ExportManifest;
  size: number;
  /** The complete ZIP. Reading it to the end or destroying it frees the disk space. */
  stream: Readable;
}

/** Fetching rows by location costs more than a plain read, so it starts above this. */
const SINGLE_READ_MAX_ROWS = 20_000;
const BATCH_ROWS = 5_000;
/** Rows turned into text at a time, between two turns of the event loop. */
const SLICE_ROWS = 100;

/**
 * Builds the export in a private file and returns it ready to send. The caller
 * gets either a complete ZIP or an error, and no database connection is held
 * while a slow client downloads. The file is unlinked as soon as it is open, so
 * a crash cannot leave tenant data behind.
 */
export async function spoolOrgExportZip(
  orgId: string,
  performedBy: string,
  performedByEmail?: string,
  signal?: AbortSignal,
): Promise<SpooledTenantExport> {
  // The data volume: the shipped compose files mount /tmp as a 64 MB tmpfs.
  const path = join(await resolveManifestSpoolBase(), `breeze-tenant-export-${randomUUID()}`);
  const output = await open(path, 'wx', 0o600);
  let input: FileHandle | undefined;
  try {
    input = await open(path, 'r');
    await unlink(path);
    const manifest = await writeOrgExportZip(
      output.createWriteStream(), orgId, performedBy, performedByEmail, undefined, signal,
    );
    const { size } = await input.stat();
    // A client that left by now never reads the stream, so nothing would close it.
    signal?.throwIfAborted();
    const stream = input.createReadStream();
    return { manifest, size, stream: signal ? addAbortSignal(signal, stream) : stream };
  } catch (err) {
    await Promise.allSettled([output.close(), input?.close(), unlink(path)]);
    throw err;
  }
}

/** The export as one Buffer. Used by tests; the route streams from a file. */
export async function buildOrgExportZip(
  orgId: string,
  performedBy: string,
  performedByEmail?: string,
  policyRegistry?: TenantExportPolicyRegistry,
): Promise<TenantExportResult> {
  const chunks: Buffer[] = [];
  const manifest = await writeOrgExportZip(new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk);
      callback();
    },
  }), orgId, performedBy, performedByEmail, policyRegistry);
  return { manifest, zipBuffer: Buffer.concat(chunks) };
}

/**
 * Write a ZIP containing the org's data export to `output`.
 *
 * Reads every table in `getOrgCascadeDeleteOrder()` (skipping tables that
 * don't exist in this deployment) and emits each as `<table>.json`.
 * Adds a `manifest.json` with sha256 per file at the end.
 */
async function writeOrgExportZip(
  output: Writable,
  orgId: string,
  performedBy: string,
  performedByEmail?: string,
  policyRegistry: TenantExportPolicyRegistry = getTenantExportPolicyRegistry(),
  signal?: AbortSignal,
): Promise<ExportManifest> {
  if (!policyRegistry) {
    throw new Error('[tenantExport] export policy registry is required');
  }

  const tables = getOrgCascadeDeleteOrder();
  const exportPlan = await withFreshSystemDbAccessContext(
    () => buildTenantExportPlan(tables, policyRegistry),
  );

  // Policy and information-schema classification must finish before archive
  // creation. A failure therefore cannot return or append a partial ZIP.
  const exportedAt = new Date().toISOString();
  const archive = new ZipArchive({ zlib: { level: 6 } });
  const files: ExportManifestEntry[] = [];

  // Stops the reads when the client leaves or the output fails (disk full).
  // Without it a write would wait for a drain that never comes, inside an open
  // transaction.
  const failed = new AbortController();
  const stop = signal ? AbortSignal.any([signal, failed.signal]) : failed.signal;
  const written = pipeline(archive, output, { signal });
  written.catch((err) => failed.abort(err));

  try {
    // Sequential: one table in memory at a time, and a deterministic file
    // ordering inside the ZIP.
    for (const tablePlan of exportPlan) {
      stop.throwIfAborted();
      const name = `${tablePlan.table}.json`;
      const rows = await withFreshSystemDbAccessContext(() => readOrgRows(tablePlan, orgId));
      stop.throwIfAborted();
      if (rows.length <= SLICE_ROWS) {
        // Most tables, for most orgs. A stream for each is what makes a small export slow.
        const text = Buffer.from(JSON.stringify(rows, null, 2));
        archive.append(text, { name });
        files.push({ name, sha256: createHash('sha256').update(text).digest('hex'), rowCount: rows.length });
        continue;
      }
      const entry = new JsonArrayEntry(stop);
      archive.append(entry.stream, { name });
      if (rows.length <= SINGLE_READ_MAX_ROWS) {
        await entry.write(rows);
      } else {
        // Too many for memory: start over, all of it from one new snapshot.
        rows.length = 0;
        await withTableSnapshot(() => readOrgRowsInBatches(tablePlan, orgId, stop, (batch) => entry.write(batch)));
      }
      files.push({ name, ...(await entry.end()) });
    }

    const manifest: ExportManifest = {
      exportedAt,
      orgId,
      actor: performedBy,
      actorEmail: performedByEmail,
      breezeApiVersion: process.env.BREEZE_VERSION,
      files,
    };
    stop.throwIfAborted();
    archive.append(JSON.stringify(manifest, null, 2), { name: 'manifest.json' });
    // Together: finalize() never settles once the output has failed.
    await Promise.all([archive.finalize(), written]);
    await auditExport(manifest);
    return manifest;
  } catch (err) {
    // The reason the reads stopped, not the AbortError of the interrupted wait.
    // Taken first: the cleanup below makes `written` reject as well.
    const cause: unknown = stop.aborted ? stop.reason : err;
    archive.destroy();
    output.destroy();
    await written.catch(() => undefined);
    throw cause;
  }
}

/** Streams rows as the exact text of `JSON.stringify(rows, null, 2)`, hashing it on the way. */
class JsonArrayEntry {
  /** The buffer lets the next rows be read while these are compressed. */
  readonly stream = new PassThrough({ highWaterMark: 4 * 1024 * 1024 });
  private readonly hash = createHash('sha256');
  private rowCount = 0;

  constructor(private readonly stop: AbortSignal) {}

  async write(rows: readonly unknown[]): Promise<void> {
    for (let i = 0; i < rows.length; i += SLICE_ROWS) {
      const slice = rows.slice(i, i + SLICE_ROWS);
      // The slice's own text without its opening "[" and closing "\n]".
      await this.send((this.rowCount === 0 ? '[' : ',') + JSON.stringify(slice, null, 2).slice(1, -2));
      this.rowCount += slice.length;
    }
  }

  async end(): Promise<{ sha256: string; rowCount: number }> {
    await this.send(this.rowCount === 0 ? '[]' : '\n]');
    this.stream.end();
    // The ZIP takes one entry at a time. A later table must not wait for this
    // one with its transaction open.
    await finished(this.stream, { signal: this.stop });
    return { sha256: this.hash.digest('hex'), rowCount: this.rowCount };
  }

  private async send(text: string): Promise<void> {
    this.stop.throwIfAborted();
    const chunk = Buffer.from(text);
    this.hash.update(chunk);
    if (!this.stream.write(chunk)) await once(this.stream, 'drain', { signal: this.stop });
    await yieldToEventLoop();
  }
}

async function auditExport(manifest: ExportManifest): Promise<void> {
  // Best-effort audit (DON'T fail the export if audit write fails — the
  // platform-admin middleware already audited the request, this is an
  // additional structured row capturing the row counts).
  try {
    await createAuditLog({
      orgId: null,
      actorType: 'user',
      actorId: manifest.actor,
      actorEmail: manifest.actorEmail,
      action: 'tenant.export',
      resourceType: 'organization',
      resourceId: manifest.orgId,
      details: {
        exportedAt: manifest.exportedAt,
        fileCount: manifest.files.length,
        totalRows: manifest.files.reduce((sum, f) => sum + f.rowCount, 0),
      },
      result: 'success',
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[tenantExport] audit write failed', err);
  }
}

function withFreshSystemDbAccessContext<T>(fn: () => Promise<T>): Promise<T> {
  return dbModule.runOutsideDbContext(
    () => dbModule.withSystemDbAccessContext(fn),
  );
}

/** One snapshot for all statements of a table that takes more than one. */
function withTableSnapshot<T>(fn: () => Promise<T>): Promise<T> {
  // A rare job with a statement per partition: not worth the shared prepared-statement slots.
  return withoutAutoPrepareCounting(() => dbModule.runOutsideDbContext(() => dbModule.withDbAccessContext(
    dbModule.systemDbAccessContext('admin.tenantExport.tableSnapshot'), fn, { isolationLevel: 'repeatable read' },
  )));
}

/**
 * Columns that may reference a row of ANOTHER org (same partner) and are
 * nulled in an org's export when they do: an org's export must not carry the
 * id of a device it does not own. `devices.possible_replacement_of_device_id`
 * (#8318 §7.3) can name a device in another org of the partner, because
 * hardware evidence is searched partner-wide; the reason and detection time
 * go with it (the pair is NULL exactly when the link is).
 */
export const CROSS_ORG_REFERENCE_REDACTIONS: Readonly<Record<string, {
  referenceColumn: string;
  referencedTable: string;
  nullColumns: readonly string[];
}>> = {
  devices: {
    referenceColumn: 'possible_replacement_of_device_id',
    referencedTable: 'devices',
    nullColumns: ['possible_replacement_of_device_id', 'possible_replacement_reason', 'possible_replacement_detected_at'],
  },
};

function projectColumn(table: string, column: string): string {
  const redaction = CROSS_ORG_REFERENCE_REDACTIONS[table];
  if (!redaction || !redaction.nullColumns.includes(column)) return quoteIdent(column);
  const outer = (name: string) => `${quoteIdent(table)}.${quoteIdent(name)}`;
  const ref = outer(redaction.referenceColumn);
  return `CASE WHEN ${ref} IS NULL OR EXISTS (`
    + `SELECT 1 FROM ${quoteIdent(redaction.referencedTable)} referenced `
    + `WHERE referenced.id = ${ref} AND referenced.org_id = ${outer('org_id')}`
    + `) THEN ${outer(column)} ELSE NULL END AS ${quoteIdent(column)}`;
}

function projectColumns(plan: ExportTablePlan): string {
  return plan.includedColumns.map((column) => projectColumn(plan.table, column)).join(', ');
}

/** At most one row more than `SINGLE_READ_MAX_ROWS`, which tells the caller to read in batches. */
async function readOrgRows(
  plan: ExportTablePlan,
  orgId: string,
): Promise<unknown[]> {
  const rows = (await dbModule.db.execute(
    sql`
      SELECT ${sql.raw(projectColumns(plan))}
      FROM ${sql.raw(quoteIdent(plan.table))}
      WHERE ${sql.raw(quoteIdent(plan.organizationKey))} = ${orgId}
      LIMIT ${sql.raw(String(SINGLE_READ_MAX_ROWS + 1))}
    `,
  )) as unknown as unknown[];
  return Array.isArray(rows) ? rows : [];
}

/**
 * Same rows in the same scan order as `readOrgRows`, a batch at a time. The
 * first statement notes where each row is stored; the next ones fetch the rows
 * from there. Row locations hold for the whole snapshot, so this needs no sort
 * key and must run inside `withTableSnapshot`. Each batch reads one partition by
 * its own name: through the parent, Postgres would look in every partition.
 */
async function readOrgRowsInBatches(
  plan: ExportTablePlan,
  orgId: string,
  stop: AbortSignal,
  onRows: (rows: readonly unknown[]) => Promise<void>,
): Promise<void> {
  const table = sql.raw(quoteIdent(plan.table));
  const ownRow = sql`${table}.${sql.raw(quoteIdent(plan.organizationKey))} = ${orgId}`;
  // `part` is a regclass as text, which Postgres has already quoted.
  const batches = (await dbModule.db.execute(sql`
    SELECT part::regclass::text AS part, array_agg(tid ORDER BY n)::text AS tids, count(*)::int AS located
    FROM (
      SELECT tableoid AS part, ctid AS tid, row_number() OVER () - 1 AS n
      FROM ${table}
      WHERE ${ownRow}
    ) located
    GROUP BY n / ${sql.raw(String(BATCH_ROWS))}, part
    ORDER BY min(n)
  `)) as unknown as Array<{ part: string; tids: string; located: number }>;
  for (const { part, tids, located } of batches) {
    stop.throwIfAborted();
    const rows = (await dbModule.db.execute(sql`
      SELECT ${sql.raw(projectColumns(plan))}
      FROM unnest(${tids}::tid[]) WITH ORDINALITY AS export_batch(export_tid, export_n)
      JOIN ${sql.raw(part)} AS ${table} ON ${table}.ctid = export_batch.export_tid
      WHERE ${ownRow}
      ORDER BY export_batch.export_n
    `)) as unknown as unknown[];
    // A partition has its own policies: without them it would return nothing, not fail.
    if (rows.length !== located) throw new Error(`[tenantExport] ${part}: ${rows.length} of ${located} rows returned`);
    await onRows(rows);
  }
}

function quoteIdent(identifier: string): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(identifier)) {
    throw new Error(`[tenantExport] refusing to quote unsafe identifier: ${identifier}`);
  }
  return `"${identifier}"`;
}
