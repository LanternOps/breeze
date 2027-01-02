/**
 * The `recover` job's `applying` leg on real Postgres (#14021). The unit tests
 * mock the DB, so only a real driver shows whether the staleness cutoff is
 * encoded. Runs as breeze_app in a system context, as the worker does. The
 * apply-run enqueue is stubbed (no Redis queue) and records what the query
 * returned; fixtures are seeded over the superuser connection.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../services/portalDirectory/queue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/portalDirectory/queue')>()),
  enqueueApplyRun: vi.fn(async () => true),
}));

import { getTestDb } from './setup';
import { createOrganization, createPartner } from './db-utils';
import { portalDirectoryRuns } from '../../db/schema';
import { enqueueApplyRun } from '../../services/portalDirectory/queue';
import { APPLYING_STALE_AFTER_MS, runDirectoryRecovery } from '../../services/portalDirectory/worker';

const ENFORCE = 'PORTAL_DIRECTORY_DEPROVISION_ENFORCE';
let savedEnforce: string | undefined;

beforeEach(() => {
  savedEnforce = process.env[ENFORCE];
  process.env[ENFORCE] = 'true';
  vi.mocked(enqueueApplyRun).mockClear();
});

afterEach(() => {
  if (savedEnforce === undefined) delete process.env[ENFORCE];
  else process.env[ENFORCE] = savedEnforce;
});

describe('runDirectoryRecovery — stale applying runs', () => {
  it('returns applying runs older than the threshold and not fresh ones', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const now = new Date();
    const old = new Date(now.getTime() - APPLYING_STALE_AFTER_MS - 60_000);
    const fresh = new Date(now.getTime() - APPLYING_STALE_AFTER_MS + 60_000);

    const seed = async (
      createdAt: Date,
      decidedAt: Date | null,
      disposition: 'applying' | 'applied' = 'applying',
    ): Promise<string> => {
      const [run] = await getTestDb().insert(portalDirectoryRuns).values({
        orgId: org.id,
        source: 'entra',
        snapshotKey: randomUUID(),
        snapshotAt: createdAt,
        outcome: 'evaluated',
        mode: 'enforce',
        disposition,
        createdAt,
        decidedAt,
      }).returning({ id: portalDirectoryRuns.id });
      return run!.id;
    };

    const staleUndecided = await seed(old, null);
    const staleDecided = await seed(old, old);
    await seed(fresh, null);
    // decided_at wins over created_at: an old run decided just now is fresh.
    await seed(old, fresh);
    await seed(old, null, 'applied');

    const out = await runDirectoryRecovery(now);

    expect(out).toMatchObject({ status: 'ok', staleApplying: 2, requeued: 2 });
    expect(vi.mocked(enqueueApplyRun).mock.calls.map(([runId]) => runId).sort())
      .toEqual([staleUndecided, staleDecided].sort());
  });
});
