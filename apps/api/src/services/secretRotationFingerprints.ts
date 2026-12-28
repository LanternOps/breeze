import { sql } from 'drizzle-orm';
import { rowsFromResult, tableExists, type SecretReencryptionExecutor } from './encryptedColumnRegistry';

/**
 * Keyed fingerprints (`hmacFingerprint`, `fp1:<key id>:<hex>`) are comparable
 * only within one key generation, so switching the active key id changes
 * them. Nothing becomes unreadable, but a service desk (PSA) connection whose
 * alert ticketing was confirmed under the previous key id reads as
 * unconfirmed and creates no new alert tickets until an administrator
 * confirms its company links again (psaAlertTicketing/config.ts). The
 * rotation tool prints how many connections that is. Count only.
 */
export async function countPsaConnectionsNeedingReconfirmation(
  executor: SecretReencryptionExecutor,
  activeKeyId: string,
): Promise<number> {
  if (!(await tableExists(executor, 'psa_connections'))) return 0;
  const rows = rowsFromResult(await executor.execute(sql`
    SELECT count(*)::int AS n
    FROM psa_connections
    WHERE alert_ticketing IS NOT NULL
      AND alert_ticketing->>'enabled' = 'true'
      AND alert_ticketing->>'companyLinksConfirmedFor' LIKE 'fp1:%'
      AND split_part(alert_ticketing->>'companyLinksConfirmedFor', ':', 2) <> ${activeKeyId}
  `));
  return Number(rows[0]?.n ?? 0);
}

export function psaReconfirmationLine(count: number): string {
  return `Service desk alert ticketing: ${count} service desk connection(s) were confirmed under another key id; `
    + 'each creates no new alert tickets until an administrator confirms its company links again.';
}
