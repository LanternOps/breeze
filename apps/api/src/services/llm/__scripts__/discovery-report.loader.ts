/**
 * Database loader for discovery-report.ts (#12421 W01). Kept apart so the CLI
 * module imports no database. A script holds no DB context, so the reads run
 * under `withSystemDbAccessContext` (no `runOutsideDbContext` needed). The
 * reads themselves are `readDiscoveryRows`, shared with the admin endpoint
 * (W04), which runs them under the request's own context instead.
 */
import { withSystemDbAccessContext } from '../../../db';
import { readDiscoveryRows } from '../../aiToolDiscoveryInputs';
import type { LoadedDiscoveryInput } from './discovery-report';

export async function loadDiscoveryInput(opts: { orgId?: string; since: Date; until: Date }): Promise<LoadedDiscoveryInput> {
  return withSystemDbAccessContext(
    () => readDiscoveryRows({
      sessions: opts.orgId ? { orgId: opts.orgId } : 'all',
      since: opts.since,
      until: opts.until,
    }),
    'discovery-report',
  );
}
