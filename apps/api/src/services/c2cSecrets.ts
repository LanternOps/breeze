import { and, eq, gt, sql } from 'drizzle-orm';
import { db } from '../db';
import { c2cConnections } from '../db/schema';
import { decryptForColumn, encryptSecret, isEncryptedSecret } from './secretCrypto';

type SecretValue = string | null | undefined;

type C2cSecretFields = {
  clientSecret?: SecretValue;
  refreshToken?: SecretValue;
  accessToken?: SecretValue;
};

type C2cPersistedSecretFields = {
  clientSecret: string | null;
  refreshToken: string | null;
  accessToken: string | null;
};

function encryptOptionalSecret(value: SecretValue): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  return encryptSecret(value);
}

function decryptOptionalSecretFor(column: 'client_secret' | 'refresh_token' | 'access_token', value: SecretValue): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  return decryptForColumn('c2c_connections', column, value);
}

export function encryptC2cConnectionSecrets<T extends C2cSecretFields>(input: T): T {
  return {
    ...input,
    clientSecret: encryptOptionalSecret(input.clientSecret),
    refreshToken: encryptOptionalSecret(input.refreshToken),
    accessToken: encryptOptionalSecret(input.accessToken),
  };
}

export function decryptC2cConnectionSecrets<T extends C2cPersistedSecretFields>(input: T): T {
  return {
    ...input,
    clientSecret: decryptOptionalSecretFor('client_secret', input.clientSecret) ?? null,
    refreshToken: decryptOptionalSecretFor('refresh_token', input.refreshToken) ?? null,
    accessToken: decryptOptionalSecretFor('access_token', input.accessToken) ?? null,
  };
}

export function hasPlaintextC2cConnectionSecrets(input: C2cPersistedSecretFields): boolean {
  return [input.clientSecret, input.refreshToken, input.accessToken].some(
    (value) => typeof value === 'string' && value.length > 0 && !isEncryptedSecret(value)
  );
}

/** A stored value {@link hasPlaintextC2cConnectionSecrets} counts as plaintext, in SQL. */
const isPlaintext = (column: typeof c2cConnections.clientSecret | typeof c2cConnections.refreshToken | typeof c2cConnections.accessToken) => sql`
  (${column} <> '' AND ${column} NOT LIKE 'enc:v1:%' AND ${column} NOT LIKE 'enc:v2:%' AND ${column} NOT LIKE 'enc:v3:%')`;

/**
 * Encrypt every connection that still stores a plaintext secret. Runs in the
 * caller's transaction.
 *
 * Each batch is read with the row lock its update needs. A token refresh that
 * commits first is what the read returns, and a later one waits for this
 * transaction, so the update never writes back a value it did not just read
 * (#13656 W4f). The id cursor visits each row once, so a row this leaves as it
 * is (a value it cannot encrypt) is not selected again.
 */
export async function backfillC2cConnectionSecrets(batchSize = 500): Promise<{ scanned: number; updated: number }> {
  let scanned = 0;
  let updated = 0;
  let lastId: string | undefined;

  while (true) {
    const rows = await db
      .select({
        id: c2cConnections.id,
        clientSecret: c2cConnections.clientSecret,
        refreshToken: c2cConnections.refreshToken,
        accessToken: c2cConnections.accessToken,
      })
      .from(c2cConnections)
      .where(and(
        lastId === undefined ? undefined : gt(c2cConnections.id, lastId),
        sql`(${isPlaintext(c2cConnections.clientSecret)}
          OR ${isPlaintext(c2cConnections.refreshToken)}
          OR ${isPlaintext(c2cConnections.accessToken)})`,
      ))
      .orderBy(c2cConnections.id)
      .limit(batchSize)
      .for('no key update');

    if (rows.length === 0) {
      break;
    }

    scanned += rows.length;
    lastId = rows[rows.length - 1]!.id;

    for (const row of rows) {
      if (!hasPlaintextC2cConnectionSecrets(row)) {
        continue;
      }

      // Deliberately no savepoint (#11225): a failed write fails the next batch
      // read too, which rolls the backfill back, and the next boot retries it.
      try {
        const encrypted = encryptC2cConnectionSecrets(row);
        await db
          .update(c2cConnections)
          .set({
            clientSecret: encrypted.clientSecret ?? null,
            refreshToken: encrypted.refreshToken ?? null,
            accessToken: encrypted.accessToken ?? null,
          })
          .where(eq(c2cConnections.id, row.id));

        updated++;
      } catch (err) {
        console.error(`[C2CSecrets] Failed to encrypt secrets for connection ${row.id}:`, err);
      }
    }
  }

  return { scanned, updated };
}
