import './setup';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq, inArray, sql } from 'drizzle-orm';

const { deleteObjectKeysMock } = vi.hoisted(() => ({
  deleteObjectKeysMock: vi.fn(async (_keys: string[]) => undefined),
}));
// No object store in the test stack: record which customer objects the
// erasure deletes instead of calling one.
vi.mock('../../services/ticketAttachmentStorage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/ticketAttachmentStorage')>()),
  deleteObjectKeys: deleteObjectKeysMock,
}));

import { db, withSystemDbAccessContext } from '../../db';
import { aiAgentRuns, aiAgents } from '../../db/schema';
import { orgDocuments } from '../../db/schema/orgDocuments';
import { aiRunArtifacts, aiRunWorkspaces } from '../../db/schema/aiWorkspace';
import { setBlobStorageForTests, type BlobStorage } from '../../services/artifacts/blobStorage';
import { cascadeDeleteOrg, TenantCascadeRefusalError } from '../../services/tenantCascade';
import { getSandboxBackendByName } from '../../services/workspace/sandboxBackend';
import { createOrganization, createPartner, createUser } from './db-utils';
import { getTestDb } from './setup';

/**
 * Tenant erasure and the org's live AI sandboxes, on a real database.
 *
 * Erasure destroys an org's live sandboxes before it deletes their
 * `ai_run_workspaces` rows, which are the only handle anything has on them.
 * Pinned here: it destroys only the erased org's sandboxes; a destroy that
 * fails keeps the row (so the reaper and a later erasure can retry), reports a
 * partial erasure, and the next run finishes the job.
 */

const PERFORMED_BY = '00000000-0000-0000-0000-0000000000aa';

interface Seed {
  orgId: string;
  runId: string;
  workspaceId: string;
  providerRef: string;
}

async function seedOrgWithSandbox(opts: { deadlineMinutes?: number; status?: 'ready' | 'destroy_failed'; attempts?: number } = {}): Promise<Seed> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const user = await createUser({ partnerId: partner.id, orgId: org.id });
  const providerRef = `sbx-${randomUUID()}`;

  const { workspaceId, runId } = await withSystemDbAccessContext(async () => {
    const [agent] = await db
      .insert(aiAgents)
      .values({ orgId: org.id, partnerId: null, kind: 'triage', name: 'Erasure fixture', createdBy: user.id })
      .returning({ id: aiAgents.id });
    const [run] = await db
      .insert(aiAgentRuns)
      .values({
        agentId: agent!.id,
        orgId: org.id,
        triggerKind: 'manual',
        dedupeKey: `erasure-${randomUUID()}`,
        modeAtStart: 'shadow',
        policySnapshot: { schemaVersion: 1 } as never,
      })
      .returning({ id: aiAgentRuns.id });
    const [row] = await db
      .insert(aiRunWorkspaces)
      .values({
        orgId: org.id,
        runId: run!.id,
        backend: 'fake',
        providerRef,
        region: 'eu',
        status: opts.status ?? 'ready',
        destroyAttempts: opts.attempts ?? 0,
        deadlineAt: new Date(Date.now() + (opts.deadlineMinutes ?? 30) * 60_000),
      })
      .returning({ id: aiRunWorkspaces.id });
    return { workspaceId: row!.id as string, runId: run!.id as string };
  });

  return { orgId: org.id, runId, workspaceId, providerRef };
}

async function workspaceRow(id: string) {
  const [row] = await withSystemDbAccessContext(() =>
    db
      .select({
        status: aiRunWorkspaces.status,
        providerRef: aiRunWorkspaces.providerRef,
        attempts: aiRunWorkspaces.destroyAttempts,
        destroyingSince: aiRunWorkspaces.destroyingSince,
        lastError: aiRunWorkspaces.lastError,
      })
      .from(aiRunWorkspaces)
      .where(eq(aiRunWorkspaces.id, id)),
  );
  return row ?? null;
}

async function orgExists(orgId: string): Promise<boolean> {
  const rows = (await getTestDb().execute(sql`SELECT 1 FROM organizations WHERE id = ${orgId}::uuid`)) as unknown as unknown[];
  return rows.length > 0;
}

function destroyedRefs(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((call) => (call[0] as { providerRef: string }).providerRef);
}

/** A customer document and an AI artifact, each held in object storage under a key only its row knows. */
async function seedStoredObjects(seed: Seed): Promise<{ documentKey: string; artifactKey: string }> {
  const documentKey = `org-documents/${randomUUID()}`;
  const artifactKey = `eu/2026/12/${randomUUID()}`;
  await withSystemDbAccessContext(async () => {
    await db.insert(orgDocuments).values({
      orgId: seed.orgId,
      title: 'Erasure fixture document',
      storageBackend: 's3',
      storageKey: documentKey,
      contentType: 'application/pdf',
      byteSize: 10,
      sha256: 'b'.repeat(64),
      originalFilename: 'fixture.pdf',
    });
    await db.insert(aiRunArtifacts).values({
      orgId: seed.orgId,
      runId: seed.runId,
      kind: 'input_capture',
      name: 'fixture.json',
      contentType: 'application/json',
      bytes: 10,
      sha256: 'c'.repeat(64),
      blobKey: artifactKey,
      createdByTool: 'fixture',
    });
  });
  return { documentKey, artifactKey };
}

/** Row count of every table with an org_id column, for one organization. */
async function orgRowCounts(orgId: string): Promise<Record<string, number>> {
  const testDb = getTestDb();
  const tables = (await testDb.execute(sql`
    SELECT c.table_name AS name
    FROM information_schema.columns c
    JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
    WHERE c.table_schema = 'public' AND c.column_name = 'org_id' AND t.table_type = 'BASE TABLE'
    ORDER BY c.table_name
  `)) as unknown as Array<{ name: string }>;
  const counts: Record<string, number> = {};
  for (const { name } of tables) {
    const rows = (await testDb.execute(
      sql`SELECT count(*)::int AS n FROM ${sql.raw(`"${name}"`)} WHERE org_id = ${orgId}::uuid`,
    )) as unknown as Array<{ n: number }>;
    counts[name] = Number(rows[0]?.n ?? 0);
  }
  const org = (await testDb.execute(
    sql`SELECT count(*)::int AS n FROM organizations WHERE id = ${orgId}::uuid`,
  )) as unknown as Array<{ n: number }>;
  counts.organizations = Number(org[0]?.n ?? 0);
  return counts;
}

function decreased(before: Record<string, number>, after: Record<string, number>): string[] {
  return Object.keys(before).filter((t) => (after[t] ?? 0) < before[t]!);
}

async function sandboxRefusalAudit(orgId: string) {
  return (await getTestDb().execute(sql`
    SELECT details FROM audit_logs
    WHERE action = 'tenant.erasure.refused_sandbox_pending' AND resource_id = ${orgId}::uuid
    ORDER BY timestamp DESC
  `)) as unknown as Array<{ details: { tablesDeleted?: Record<string, number>; totalRowsDeleted?: number } }>;
}

const blobDelete = vi.fn(async (_key: string) => undefined);

afterEach(async () => {
  vi.restoreAllMocks();
  deleteObjectKeysMock.mockClear();
  blobDelete.mockClear();
  setBlobStorageForTests(null);
});

describe('tenant erasure and live AI sandboxes (real Postgres)', () => {
  it('destroys only the erased organization\'s sandboxes; another organization\'s row and sandbox are untouched', async () => {
    const erased = await seedOrgWithSandbox();
    const other = await seedOrgWithSandbox();
    const destroy = vi.spyOn(getSandboxBackendByName('fake'), 'destroy');

    await cascadeDeleteOrg(erased.orgId, PERFORMED_BY);

    expect(destroyedRefs(destroy)).toEqual([erased.providerRef]);
    expect(await orgExists(erased.orgId)).toBe(false);
    expect(await workspaceRow(erased.workspaceId)).toBeNull();
    const kept = await workspaceRow(other.workspaceId);
    expect(kept).toMatchObject({ status: 'ready', providerRef: other.providerRef, attempts: 0, destroyingSince: null });
    expect(await orgExists(other.orgId)).toBe(true);
  });

  it('a destroy that fails keeps a retryable handle and refuses the erasure; the next run destroys it and completes', async () => {
    const seed = await seedOrgWithSandbox();
    const destroy = vi.spyOn(getSandboxBackendByName('fake'), 'destroy')
      .mockRejectedValueOnce(new Error('sandbox vendor unavailable'));

    const first = await cascadeDeleteOrg(seed.orgId, PERFORMED_BY).then(
      () => null,
      (err: unknown) => err,
    );
    expect(first).toBeInstanceOf(TenantCascadeRefusalError);
    const refusal = first as TenantCascadeRefusalError;
    expect(refusal.code).toBe('sandbox_destroy_pending');
    expect(refusal.progress, 'refused before anything was deleted').toBeNull();

    // The handle survives for the reaper: marked failed, back-off clock started.
    const kept = await workspaceRow(seed.workspaceId);
    expect(kept).toMatchObject({ status: 'destroy_failed', providerRef: seed.providerRef });
    expect(kept!.destroyingSince).not.toBeNull();
    expect(kept!.lastError).toContain('sandbox vendor unavailable');
    expect(await orgExists(seed.orgId)).toBe(true);

    // Re-running the erasure is safe and finishes it.
    await cascadeDeleteOrg(seed.orgId, PERFORMED_BY);
    expect(destroyedRefs(destroy)).toEqual([seed.providerRef, seed.providerRef]);
    expect(await workspaceRow(seed.workspaceId)).toBeNull();
    expect(await orgExists(seed.orgId)).toBe(false);
  });

  it('a destroy that fails refuses the erasure before anything is deleted: objects, artifact blobs and every table stay; the next request completes', async () => {
    const seed = await seedOrgWithSandbox();
    const { documentKey, artifactKey } = await seedStoredObjects(seed);
    setBlobStorageForTests({ delete: blobDelete } as unknown as BlobStorage);
    vi.spyOn(getSandboxBackendByName('fake'), 'destroy')
      .mockRejectedValueOnce(new Error('sandbox vendor unavailable'));
    const before = await orgRowCounts(seed.orgId);

    const first = await cascadeDeleteOrg(seed.orgId, PERFORMED_BY).then(() => null, (err: unknown) => err);

    expect(first).toBeInstanceOf(TenantCascadeRefusalError);
    expect((first as TenantCascadeRefusalError).code).toBe('sandbox_destroy_pending');
    expect((first as TenantCascadeRefusalError).progress, 'nothing was deleted').toBeNull();
    expect(deleteObjectKeysMock, 'customer objects kept').not.toHaveBeenCalled();
    expect(blobDelete, 'artifact blobs kept').not.toHaveBeenCalled();
    const after = await orgRowCounts(seed.orgId);
    expect(decreased(before, after), 'no table lost a row').toEqual([]);
    expect(after.organizations).toBe(1);
    expect(after.ai_run_workspaces).toBe(1);
    const audits = await sandboxRefusalAudit(seed.orgId);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.details).toMatchObject({ tablesDeleted: {}, totalRowsDeleted: 0 });

    // A later request, once the sandbox can be destroyed, runs the whole erasure.
    await cascadeDeleteOrg(seed.orgId, PERFORMED_BY);
    expect(deleteObjectKeysMock).toHaveBeenCalledWith([documentKey]);
    expect(blobDelete).toHaveBeenCalledWith(artifactKey);
    expect(await workspaceRow(seed.workspaceId)).toBeNull();
    expect(await orgExists(seed.orgId)).toBe(false);
  });

  it('the reaper\'s back-off applies to a handle kept by a failed erasure, and its destroy lets the next erasure finish', async () => {
    // Past its deadline, so only the back-off decides whether the reaper takes it.
    const seed = await seedOrgWithSandbox({ deadlineMinutes: -30 });
    const destroy = vi.spyOn(getSandboxBackendByName('fake'), 'destroy')
      .mockRejectedValueOnce(new Error('sandbox vendor unavailable'));
    await expect(cascadeDeleteOrg(seed.orgId, PERFORMED_BY)).rejects.toBeInstanceOf(TenantCascadeRefusalError);

    const { reapExpiredWorkspaces } = await import('../../jobs/workspaceReaper');
    await reapExpiredWorkspaces();
    expect(await workspaceRow(seed.workspaceId), 'inside its back-off window').toMatchObject({ status: 'destroy_failed' });

    await withSystemDbAccessContext(() =>
      db.update(aiRunWorkspaces)
        .set({ destroyingSince: new Date(Date.now() - 10 * 60_000) })
        .where(eq(aiRunWorkspaces.id, seed.workspaceId)),
    );
    await reapExpiredWorkspaces();
    expect(await workspaceRow(seed.workspaceId)).toMatchObject({ status: 'destroyed' });

    await cascadeDeleteOrg(seed.orgId, PERFORMED_BY);
    expect(destroyedRefs(destroy)).toEqual([seed.providerRef, seed.providerRef]);
    expect(await workspaceRow(seed.workspaceId)).toBeNull();
    expect(await orgExists(seed.orgId)).toBe(false);
  });

  it('a handle past the destroy attempt ceiling does not hold the erasure back', async () => {
    const seed = await seedOrgWithSandbox({ status: 'destroy_failed', attempts: 20, deadlineMinutes: -600 });
    vi.spyOn(getSandboxBackendByName('fake'), 'destroy').mockRejectedValue(new Error('sandbox vendor unavailable'));

    await cascadeDeleteOrg(seed.orgId, PERFORMED_BY);

    expect(await workspaceRow(seed.workspaceId)).toBeNull();
    expect(await orgExists(seed.orgId)).toBe(false);
  });

  it('repeated erasure requests do not use up the cleanup\'s attempt ceiling: the sandbox\'s row keeps holding the erasure', async () => {
    const seed = await seedOrgWithSandbox();
    vi.spyOn(getSandboxBackendByName('fake'), 'destroy').mockRejectedValue(new Error('sandbox vendor unavailable'));

    for (let i = 0; i < 21; i += 1) {
      const err = await cascadeDeleteOrg(seed.orgId, PERFORMED_BY).then(() => null, (e: unknown) => e);
      expect(err, `request ${i + 1}`).toBeInstanceOf(TenantCascadeRefusalError);
    }

    expect(await workspaceRow(seed.workspaceId)).toMatchObject({ status: 'destroy_failed', attempts: 0 });
    expect(await orgExists(seed.orgId)).toBe(true);
  });

  it('an erasure attempt on a handle one short of the ceiling does not push it over', async () => {
    const seed = await seedOrgWithSandbox({ status: 'destroy_failed', attempts: 19, deadlineMinutes: -600 });
    vi.spyOn(getSandboxBackendByName('fake'), 'destroy').mockRejectedValue(new Error('sandbox vendor unavailable'));

    await expect(cascadeDeleteOrg(seed.orgId, PERFORMED_BY)).rejects.toBeInstanceOf(TenantCascadeRefusalError);

    expect(await workspaceRow(seed.workspaceId)).toMatchObject({ status: 'destroy_failed', attempts: 19 });
    expect(await orgExists(seed.orgId)).toBe(true);
  });

  it('leaves every row of the other organization in place when one erasure is partial', async () => {
    const erased = await seedOrgWithSandbox();
    const other = await seedOrgWithSandbox();
    vi.spyOn(getSandboxBackendByName('fake'), 'destroy').mockRejectedValueOnce(new Error('sandbox vendor unavailable'));

    await expect(cascadeDeleteOrg(erased.orgId, PERFORMED_BY)).rejects.toBeInstanceOf(TenantCascadeRefusalError);

    const rows = await withSystemDbAccessContext(() =>
      db.select({ id: aiRunWorkspaces.id, status: aiRunWorkspaces.status, attempts: aiRunWorkspaces.destroyAttempts })
        .from(aiRunWorkspaces)
        .where(inArray(aiRunWorkspaces.id, [erased.workspaceId, other.workspaceId])),
    );
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId[other.workspaceId]).toMatchObject({ status: 'ready', attempts: 0 });
    expect(byId[erased.workspaceId]).toMatchObject({ status: 'destroy_failed' });
  });
});
