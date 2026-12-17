import { eq, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../db';
import { withBootAdvisoryLock, type BootLockResult } from '../db/bootAdvisoryLock';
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

export async function backfillC2cConnectionSecrets(batchSize = 500): Promise<{ scanned: number; updated: number }> {
  let scanned = 0;
  let updated = 0;

  while (true) {
    const rows = await db
      .select({
        id: c2cConnections.id,
        clientSecret: c2cConnections.clientSecret,
        refreshToken: c2cConnections.refreshToken,
        accessToken: c2cConnections.accessToken,
      })
      .from(c2cConnections)
      .where(sql`
        (
          ${c2cConnections.clientSecret} IS NOT NULL
          AND ${c2cConnections.clientSecret} NOT LIKE 'enc:v1:%'
          AND ${c2cConnections.clientSecret} NOT LIKE 'enc:v2:%'
        )
        OR (
          ${c2cConnections.refreshToken} IS NOT NULL
          AND ${c2cConnections.refreshToken} NOT LIKE 'enc:v1:%'
          AND ${c2cConnections.refreshToken} NOT LIKE 'enc:v2:%'
        )
        OR (
          ${c2cConnections.accessToken} IS NOT NULL
          AND ${c2cConnections.accessToken} NOT LIKE 'enc:v1:%'
          AND ${c2cConnections.accessToken} NOT LIKE 'enc:v2:%'
        )
      `)
      .limit(batchSize);

    if (rows.length === 0) {
      break;
    }

    scanned += rows.length;

    for (const row of rows) {
      if (!hasPlaintextC2cConnectionSecrets(row)) {
        continue;
      }

      // Deliberately no savepoint (#11225): the batch re-selects any row still in
      // plaintext, so surviving a failed write here would loop forever. A failure
      // rolls the backfill back and the next boot retries it.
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

/**
 * The boot entry point (#13656 W4f). The backfill reads a batch of plaintext
 * rows and then updates each one, so two processes running it together would
 * each encrypt (and count) every row; it runs on one process at a time instead.
 */
export function backfillC2cConnectionSecretsAtBoot(): Promise<BootLockResult<{ scanned: number; updated: number }>> {
  return withBootAdvisoryLock('c2c-secrets-backfill', () => withSystemDbAccessContext(() => backfillC2cConnectionSecrets()));
}
