/**
 * The token-limit field (`max_tokens` or `max_completion_tokens`) an
 * OpenAI-compatible endpoint needs for one model (#13800). It is stored on the
 * connection's offering row, so every API and worker process shares it and it
 * survives a restart; the gateway's in-process memo sits in front of it.
 *
 * Contract:
 *  - a value counts only under the connection config_version it was learned
 *    on: a URL, key or model change starts from nothing;
 *  - reads and writes run in the system context after `runOutsideDbContext`,
 *    never inside a request transaction;
 *  - best-effort: a failed or slow read answers null (the gateway then learns
 *    from the endpoint), a failed write is logged and reported, never
 *    rethrown, and the caller is told so it can write again later;
 *  - it never touches `updated_at`, the offering's write version.
 */
import { and, eq, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { partnerAiModels, type AiTokenLimitField } from '../../db/schema';
import { captureException } from '../sentry';
import { safeErrorMessage } from './safeDbError';

export interface TokenLimitFieldKey {
  connectionId: string;
  /** The connection config_version the grant was issued under. */
  configVersion: number;
  /** The wire model: the offering's model_id on that connection. */
  model: string;
}

/** The read sits in front of the upstream request, so it may not hold the turn longer than this. */
export const TOKEN_LIMIT_FIELD_READ_TIMEOUT_MS = 1_000;

const pending = new Set<Promise<void>>();

const underCurrentConfig = (configVersion: number) => sql`EXISTS (SELECT 1 FROM partner_ai_connections c
  WHERE c.id = ${partnerAiModels.connectionId} AND c.config_version = ${configVersion})`;

function report(operation: 'read' | 'write', key: TokenLimitFieldKey, error: unknown): void {
  console.warn(`[aiModels] could not ${operation} the token-limit field; the turn is unaffected`,
    { connectionId: key.connectionId, configVersion: key.configVersion, error: safeErrorMessage(error) });
  // The scrubbed message only (safeDbError contract), one Sentry group.
  captureException(
    new Error(`token limit field ${operation} failed: ${safeErrorMessage(error)}`),
    undefined,
    { service: 'tokenLimitFieldStore', operation },
    { fingerprint: ['aiModels', 'tokenLimitFieldStore'] },
  );
}

/** The stored field for this connection version and model, or null when none is stored or it cannot be read. */
export async function readTokenLimitField(key: TokenLimitFieldKey): Promise<AiTokenLimitField | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const read = runOutsideDbContext(() => withSystemDbAccessContext(
      () => db.select({ field: partnerAiModels.tokenLimitField })
        .from(partnerAiModels)
        .where(and(
          eq(partnerAiModels.connectionId, key.connectionId),
          eq(partnerAiModels.modelId, key.model),
          eq(partnerAiModels.tokenLimitFieldConfigVersion, key.configVersion),
          underCurrentConfig(key.configVersion),
        ))
        .limit(1),
      'aiModels.tokenLimitFieldStore',
    ));
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('timed out')), TOKEN_LIMIT_FIELD_READ_TIMEOUT_MS);
    });
    const rows = await Promise.race([read, timeout]);
    return rows[0]?.field ?? null;
  } catch (error) {
    report('read', key, error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The atomic compare-and-write. Resolves true when a row was updated. Exported for the integration test. */
export async function writeTokenLimitField(key: TokenLimitFieldKey, field: AiTokenLimitField): Promise<boolean> {
  const rows = await db.update(partnerAiModels)
    .set({ tokenLimitField: field, tokenLimitFieldConfigVersion: key.configVersion })
    .where(and(
      eq(partnerAiModels.connectionId, key.connectionId),
      eq(partnerAiModels.modelId, key.model),
      underCurrentConfig(key.configVersion),
    ))
    .returning({ id: partnerAiModels.id });
  return rows.length > 0;
}

/** Fire-and-forget: never throws, never delays the turn. `onFailure` runs when the write could not be made. */
export function recordTokenLimitField(key: TokenLimitFieldKey, field: AiTokenLimitField, onFailure: () => void): void {
  const task = (async () => {
    try {
      await runOutsideDbContext(() => withSystemDbAccessContext(
        () => writeTokenLimitField(key, field), 'aiModels.tokenLimitFieldStore'));
    } catch (error) {
      report('write', key, error);
      onFailure();
    }
  })();
  pending.add(task);
  void task.finally(() => pending.delete(task));
}

/** Test-only: wait for every in-flight write. */
export async function settledTokenLimitFieldWrites(): Promise<void> {
  await Promise.all([...pending]);
}
