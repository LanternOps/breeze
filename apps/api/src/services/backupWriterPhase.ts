import { sql, type SQL } from 'drizzle-orm';
import { backupJobs } from '../db/schema';

// Project just the activity. Older jobs have only the seed-specific phase.
export function reportedBackupPhase(result: SQL) {
  return sql<string | null>`COALESCE(${result}->>'jobPhase', CASE ${result}->>'seedPhase'
    WHEN 'seeding' THEN 'uploading' WHEN 'reconciling' THEN 'uploading'
    ELSE ${result}->>'seedPhase' END)`;
}

// Update the live row so a concurrent warning or seed counter survives.
// A seed's own phase is diagnostic. Only its writer wait is transient.
export function clearBackupWriterPhase() {
  const result = sql`(${backupJobs.seedResult} - 'writerWaitUntil' - 'jobPhase')`;
  return sql`CASE WHEN ${backupJobs.seedOrdinal} IS NULL
    OR ${backupJobs.seedResult}->>'seedPhase' = 'waiting_for_previous_writer'
    THEN NULLIF(${result} - 'seedPhase', '{}'::jsonb)
    ELSE NULLIF(${result}, '{}'::jsonb) END`;
}
