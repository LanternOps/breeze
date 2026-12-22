/**
 * Runs `body` against a database that has the legacy column
 * `unifi_integrations.api_key_encrypted` (#11808). #12279 stopped using it
 * and then dropped it, so it is added back here.
 *
 * Everything runs inside ONE transaction that is always rolled back, so the
 * live test schema stays exactly as a fresh migrate leaves it. A migration file
 * is executed as autoMigrate runs it: whole, in one transaction. Partners come
 * from `createPartner` as usual (committed on another connection); rows that
 * use the legacy column must be written through the `tx` given here.
 */
import { readFile } from 'node:fs/promises';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { eq, sql } from 'drizzle-orm';
import postgres from 'postgres';
import { unifiIntegrationKeys } from '../../../db/schema';

export type LegacyTx = Pick<PostgresJsDatabase, 'execute' | 'select' | 'insert' | 'update' | 'delete'>;

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://breeze_test:breeze_test@localhost:5433/breeze_test';

class Rollback extends Error {
  constructor() { super('intentional rollback'); }
}

export async function withLegacyUnifiKeyColumn(body: (tx: LegacyTx, notices: string[]) => Promise<void>): Promise<void> {
  const notices: string[] = [];
  const client = postgres(DATABASE_URL, { max: 1, onnotice: (n) => { notices.push(n.message ?? ''); } });
  try {
    await drizzle(client).transaction(async (tx) => {
      await tx.execute(sql`ALTER TABLE unifi_integrations ADD COLUMN IF NOT EXISTS api_key_encrypted text`);
      await body(tx, notices);
      throw new Rollback();
    });
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  } finally {
    await client.end({ timeout: 1 });
  }
}

export async function runMigrationFile(tx: LegacyTx, fileName: string): Promise<void> {
  const content = await readFile(new URL(`../../../../migrations/${fileName}`, import.meta.url), 'utf8');
  await tx.execute(sql.raw(content));
}

export async function legacyColumnExists(tx: LegacyTx): Promise<boolean> {
  const rows = await tx.execute(sql`
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'unifi_integrations' AND column_name = 'api_key_encrypted'`);
  return rows.length > 0;
}

export async function legacyKeyOf(tx: LegacyTx, integrationId: string): Promise<string | null> {
  const rows = await tx.execute<{ v: string | null }>(sql`SELECT api_key_encrypted AS v FROM unifi_integrations WHERE id = ${integrationId}::uuid`);
  return rows[0]!.v;
}

export async function seedLegacyIntegration(tx: LegacyTx, input: {
  partnerId: string;
  connectionType?: 'cloud' | 'self_hosted';
  /** Ciphertext as stored in the legacy column. */
  legacyKey: string | null;
  accountLabel?: string | null;
  status?: string;
  lastSyncError?: string | null;
}): Promise<string> {
  const rows = await tx.execute<{ id: string }>(sql`
    INSERT INTO unifi_integrations (partner_id, connection_type, api_key_encrypted, account_label, status, last_sync_error)
    VALUES (${input.partnerId}::uuid, ${input.connectionType ?? 'cloud'}, ${input.legacyKey}, ${input.accountLabel ?? null},
            ${input.status ?? 'connected'}, ${input.lastSyncError ?? null})
    RETURNING id`);
  return rows[0]!.id;
}

export function keyRowsOf(tx: LegacyTx, integrationId: string) {
  return tx.select().from(unifiIntegrationKeys).where(eq(unifiIntegrationKeys.integrationId, integrationId));
}
