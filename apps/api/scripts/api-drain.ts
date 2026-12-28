#!/usr/bin/env tsx
/**
 * Operator drain of the API process in this container (#14262). Usage and exit
 * codes: scripts/api-drain.lib.ts. Run through `docker compose exec`:
 *
 *   docker compose exec -T api-2 node dist/scripts/api-drain.cjs drain --wait
 */
import { parseApiDrainArgs, runApiDrain } from './api-drain.lib';

let args;
try {
  args = parseApiDrainArgs(process.argv.slice(2));
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

runApiDrain(args, { env: process.env, fetch: (url, init) => fetch(url, init), log: (line) => console.log(line) })
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error('[api-drain] failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
