import { sql } from 'drizzle-orm';
import { backupJobs } from '../db/schema';

// Update the live row so a concurrent warning or seed counter survives.
// A seed's own phase is diagnostic. Only its writer wait is transient.
export function clearBackupWriterPhase() {
  return sql`CASE WHEN ${backupJobs.seedOrdinal} IS NULL
    OR ${backupJobs.seedResult}->>'seedPhase' = 'waiting_for_previous_writer'
    THEN NULLIF(${backupJobs.seedResult} - 'seedPhase', '{}'::jsonb)
    ELSE ${backupJobs.seedResult} END`;
}
