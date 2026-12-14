#!/usr/bin/env tsx
// Saved filter conversion report (#13184 W2a). Runs the conversion job once in
// `report` mode, whatever SAVED_FILTER_CONVERSION_MODE is set to: it classifies
// every unconverted saved filter and writes nothing.
//
//   pnpm --filter @breeze/api saved-filter-conversion:report [orgId ...]
//
// With organization UUIDs as arguments, only those organizations are counted.
// The report JSON is the only thing written to stdout; logs go to stderr.
// Exit code 0 on success, 1 on error.

import { closeDb } from '../src/db';
import { runSavedFilterConversion, type SavedFilterConversionReport } from '../src/jobs/savedFilterConversion';
import { closeRedis } from '../src/services/redis';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function main(): Promise<void> {
  const orgIds = [...new Set(process.argv.slice(2).filter(Boolean))];
  const invalid = orgIds.filter((id) => !UUID.test(id));
  if (invalid.length > 0) throw new Error(`Invalid organization UUID(s): ${invalid.join(', ')}`);

  // Keep stdout to the report alone: the job's own log line, and any other
  // module's console.log, go to stderr.
  const log = console.log;
  console.log = (...args: unknown[]) => console.error(...args);
  let report: SavedFilterConversionReport;
  try {
    // A report reads no retry state, so it needs no Redis store.
    report = await runSavedFilterConversion('report', {
      store: null,
      ...(orgIds.length > 0 ? { orgIds } : {}),
    });
  } finally {
    console.log = log;
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

main()
  .catch((error) => {
    console.error('[saved-filter-conversion-report] Failed:', error instanceof Error && error.message ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb();
    await closeRedis();
    // The job's module graph (queues, event bus) can keep handles open; this is
    // a one-shot CLI, so exit once the pool is closed.
    process.exit();
  });
