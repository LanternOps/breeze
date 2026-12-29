import { sql } from 'drizzle-orm';
import { withSystemDbAccessContextIsolated } from '../db';
import { rowsFromResult, tableExists, type SecretReencryptionExecutor } from './encryptedColumnRegistry';
import { sealedKeyIds, isOutstandingKeyId } from './secretRotationKeyIds';

/**
 * Places that hold values sealed with the general application key for a
 * short, bounded time. They are not in the encrypted-column registry: the
 * rotation walker does not re-seal them, because each one is consumed or
 * expires on its own. Instead the rotation tool reports, per holder, how many
 * live items still carry an old key id, so the operator keeps the old key
 * configured until none remain.
 *
 * Listed by name in the encrypted-column coverage contract
 * (encryptedColumnCoverage.test.ts): a seal call site that writes into one of
 * these maps to `transient:<name>`.
 */

export interface TransientHolderReport {
  name: string;
  lifetime: string;
  /**
   * counted: items were read. not_counted: this holder can be counted but this
   * run could not (the result is incomplete). fixed_wait: never counted; it is
   * cleared by waiting its lifetime after the active key changes.
   */
  status: 'counted' | 'not_counted' | 'fixed_wait';
  /** Live items that hold at least one sealed value. */
  liveItems?: number;
  /** Live items that hold at least one value under a key id other than the active one. */
  oldKeyItems?: number;
  /** Why this holder was not counted. */
  reason?: string;
}

/** The subset of a Redis client the report needs. */
export interface TransientRedisReader {
  scan(cursor: string, match: 'MATCH', pattern: string, count: 'COUNT', n: number): Promise<[string, string[]]>;
  mget(...keys: string[]): Promise<Array<string | null>>;
}

interface ReportContext {
  executor: SecretReencryptionExecutor;
  redis: TransientRedisReader | null;
  activeKeyId: string;
}

interface TransientSecretHolder {
  name: string;
  lifetime: string;
  count(ctx: ReportContext): Promise<Omit<TransientHolderReport, 'name' | 'lifetime'>>;
}

/**
 * Counts rows of `table` (filtered by `where`) whose `column` holds a sealed
 * value, and how many of those name a key id other than the active one (or
 * are v1, which names none). Done in SQL so large queues are not streamed.
 *
 * Each count runs in its own system context (its own transaction when the
 * caller holds none), so a failed count is caught by the report without
 * aborting the next one, and the Redis scans that follow hold no connection.
 */
function countSealedRows(table: string, column: string, where: ReturnType<typeof sql> | null) {
  return ({ executor, activeKeyId }: ReportContext) => withSystemDbAccessContextIsolated(async () => {
    if (!(await tableExists(executor, table))) {
      return { status: 'counted' as const, liveItems: 0, oldKeyItems: 0 };
    }
    const value = sql`${sql.identifier(column)}::text`;
    const rows = rowsFromResult(await executor.execute(sql`
      SELECT
        count(*)::int AS live,
        count(*) FILTER (
          WHERE ${value} LIKE '%enc:v1:%'
             OR EXISTS (
               SELECT 1 FROM regexp_matches(${value}, 'enc:v[23]:([A-Za-z0-9._-]+):', 'g') AS m(k)
               WHERE m.k[1] <> ${activeKeyId}
             )
        )::int AS old
      FROM ${sql.identifier(table)}
      WHERE ${sql.identifier(column)} IS NOT NULL
        AND ${value} LIKE '%enc:v%'
        ${where ? sql`AND ${where}` : sql``}
    `));
    return {
      status: 'counted' as const,
      liveItems: Number(rows[0]?.live ?? 0),
      oldKeyItems: Number(rows[0]?.old ?? 0),
    };
  });
}

/**
 * Visits every live value stored under `prefix`, with a cursor SCAN in batches
 * of 500 (never a blocking KEYS). A key that expires between SCAN and MGET is
 * skipped.
 */
async function forEachRedisValue(
  redis: TransientRedisReader,
  prefix: string,
  visit: (value: string) => void,
): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 500);
    cursor = next;
    if (keys.length > 0) {
      for (const value of await redis.mget(...keys)) {
        if (value) visit(value);
      }
    }
  } while (cursor !== '0');
}

/** Scans Redis keys under `prefix` and counts values carrying an old key id. */
function countRedisPrefix(prefix: string) {
  return async ({ redis, activeKeyId }: ReportContext) => {
    if (!redis) {
      return {
        status: 'not_counted' as const,
        reason: 'Redis is not reachable from this run, so its items were not read',
      };
    }
    let liveItems = 0;
    let oldKeyItems = 0;
    await forEachRedisValue(redis, prefix, (value) => {
      const keyIds = sealedKeyIds(value);
      if (keyIds.length === 0) return;
      liveItems++;
      if (keyIds.some((keyId) => isOutstandingKeyId(keyId, activeKeyId))) oldKeyItems++;
    });
    return { status: 'counted' as const, liveItems, oldKeyItems };
  };
}

/**
 * Pending sign-up records (pendingRegistration.ts): each stored value is a
 * server-sealed grant, `sg1.<base64url JSON>.<MAC>`, whose claims hold the
 * record encrypted with the general key (`c.body`). The middle part is plain
 * base64url JSON, so the key id of the record inside is read without any key.
 * The grant's MAC key is derived from the key that was active when the record
 * was written, the same one that encrypted the body.
 *
 * Returns the body's key labels, or null for a value that does not read as
 * such a record. Such a value cannot be judged, so the holder is then reported
 * as not counted and the run never claims to be complete.
 */
function pendingRegistrationKeyIds(value: string): string[] | null {
  const parts = value.split('.');
  if (parts.length !== 3 || parts[0] !== 'sg1' || !parts[1]) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const claims = decoded && typeof decoded === 'object' ? (decoded as { c?: unknown }).c : undefined;
  const body = claims && typeof claims === 'object' ? (claims as { body?: unknown }).body : undefined;
  if (typeof body !== 'string') return null;
  const keyIds = sealedKeyIds(body);
  return keyIds.length > 0 ? keyIds : null;
}

/** Scans pending sign-up records under `prefix` and counts those under an old key id. */
function countPendingRegistrations(prefix: string) {
  return async ({ redis, activeKeyId }: ReportContext) => {
    if (!redis) {
      return {
        status: 'not_counted' as const,
        reason: 'Redis is not reachable from this run, so its items were not read',
      };
    }
    let liveItems = 0;
    let oldKeyItems = 0;
    let unreadable = 0;
    await forEachRedisValue(redis, prefix, (value) => {
      const keyIds = pendingRegistrationKeyIds(value);
      if (!keyIds) {
        unreadable++;
        return;
      }
      liveItems++;
      if (keyIds.some((keyId) => isOutstandingKeyId(keyId, activeKeyId))) oldKeyItems++;
    });
    if (unreadable > 0) {
      return {
        status: 'not_counted' as const,
        liveItems,
        oldKeyItems,
        reason: `${unreadable} stored value(s) could not be read as a sealed sign-up record, so their key id is unknown `
          + `(${liveItems} read, ${oldKeyItems} of them under an old key id)`,
      };
    }
    return { status: 'counted' as const, liveItems, oldKeyItems };
  };
}

export const TRANSIENT_SECRET_HOLDERS: readonly TransientSecretHolder[] = [
  {
    // sensitiveCommandPayload.ts / scriptSecretEnvelope.ts seal credential
    // fields into queued commands; they are opened when the command is sent.
    name: 'device_commands.payload',
    lifetime: 'until the command reaches a terminal state (counted: status pending or sent)',
    count: countSealedRows('device_commands', 'payload', sql`status IN ('pending', 'sent')`),
  },
  {
    // actionIntents/resultSecrets.ts seals a one-time temporary password into
    // the intent result; it is removed when revealed or expired.
    name: 'action_intents.result',
    lifetime: 'until the sealed temporary password is revealed once or expires',
    count: countSealedRows('action_intents', 'result', null),
  },
  {
    // routes/sso.ts seals IdP tokens into the pending account-link record.
    name: 'redis:sso:pendinglink',
    lifetime: '5 minutes (SSO_PENDING_LINK_TTL_SECONDS)',
    count: countRedisPrefix('sso:pendinglink:'),
  },
  {
    // agentCommandRelay.ts seals each relayed command into a BullMQ job.
    name: 'redis:agent-command-relay',
    lifetime: 'seconds: a relayed command is opened only before its delivery deadline (RELAY_DELIVERY_DEADLINE_MS)',
    count: async () => ({
      status: 'fixed_wait' as const,
      reason: 'BullMQ job payloads are not read by this tool; a relayed command is never opened after its delivery deadline, '
        + 'so waiting one minute after the active key changes is enough',
    }),
  },
  {
    // pendingRegistration.ts seals each pending sign-up record (encrypted with
    // the general key, inside a server-sealed grant) until the address is
    // verified or the record expires.
    name: 'redis:pending-reg',
    lifetime: '1 hour (PENDING_REG_TTL_SECONDS)',
    count: countPendingRegistrations('pending-reg:'),
  },
];

/**
 * Reports every holder. Call it outside any database context: each database
 * count opens its own, and a count that fails is reported as not counted.
 */
export async function reportTransientSecretHolders(ctx: ReportContext): Promise<TransientHolderReport[]> {
  const reports: TransientHolderReport[] = [];
  for (const holder of TRANSIENT_SECRET_HOLDERS) {
    try {
      reports.push({ name: holder.name, lifetime: holder.lifetime, ...(await holder.count(ctx)) });
    } catch (err) {
      reports.push({
        name: holder.name,
        lifetime: holder.lifetime,
        status: 'not_counted',
        reason: `count failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
  return reports;
}

/** Where the Redis holders were read from: the client's connection options. */
export interface TransientRedisTarget {
  host?: string;
  port?: number;
  path?: string;
  db?: number;
}

/**
 * Names the Redis server and database the Redis holders were counted on, so
 * the operator can check it is the deployment's own. Host, port (or socket
 * path) and database number only; never credentials.
 */
export function transientRedisTargetLine(target: TransientRedisTarget | null): string {
  if (!target) return '[secret-rotation] Transient Redis records were not read: no Redis is reachable from this run.';
  const where = target.path ? target.path : `${target.host ?? 'localhost'}:${target.port ?? 6379}`;
  return `[secret-rotation] Transient Redis records were read from ${where}, database ${target.db ?? 0}.`;
}

/** Live transient items still under an old key id (uncounted holders excluded). */
export function transientOldKeyItems(reports: readonly TransientHolderReport[]): number {
  return reports.reduce((sum, r) => sum + (r.status === 'counted' ? r.oldKeyItems ?? 0 : 0), 0);
}

/** Countable holders this run could not count: while any remain, the result is incomplete. */
export function transientHoldersIncomplete(reports: readonly TransientHolderReport[]): string[] {
  return reports.filter((r) => r.status === 'not_counted').map((r) => r.name);
}

/** The tool's closing sentence about transient holders. */
export function transientCompletionLine(reports: readonly TransientHolderReport[]): string {
  const old = transientOldKeyItems(reports);
  const uncounted = transientHoldersIncomplete(reports);
  const waits = reports.filter((r) => r.status === 'fixed_wait');
  const parts: string[] = [];
  if (old > 0) {
    parts.push(`The old key must stay configured: ${old} transient item(s) still carry an old key id.`);
  }
  if (uncounted.length > 0) {
    parts.push(
      `${uncounted.length} transient holder(s) could not be counted (${uncounted.join(', ')}); `
      + 'the old key must stay configured until they can be counted, or until each one\'s lifetime has passed since the active key changed.',
    );
  }
  if (waits.length > 0) {
    parts.push(
      `Wait at least one minute after the active key changed before removing the old key (${waits.map((r) => r.name).join(', ')}: `
      + 'not counted, cleared by its lifetime).',
    );
  }
  if (old === 0 && uncounted.length === 0) parts.unshift('No counted transient holder carries an old key id.');
  return parts.join(' ');
}
