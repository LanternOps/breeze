/**
 * #14783: a request that did not save its database changes leaves its audit
 * entry AND a second entry that says so. On real Postgres, because everything
 * turns on when the driver reports the end of the transaction: a deferred
 * trigger that refuses the COMMIT, a caught failed statement that makes
 * postgres.js roll back after the handler returned, a savepoint, a backend that
 * goes away during COMMIT, and a pool with no free connection.
 *
 * A small router behind the real `authMiddleware` and the real fallback
 * middleware of index.ts (loaded like auditFallbackOrg.integration.test.ts does).
 *
 * Run: pnpm test-stack up; cd apps/api && npx vitest run --config
 * vitest.integration.config.ts src/__tests__/integration/routeAuditCorrection.integration.test.ts
 */
import './setup';
import { randomInt, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { transpile } from 'typescript';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/** Ids handed to the store by the correction task: proof of a correction, or of none, without waiting. */
const { started } = vi.hoisted(() => ({ started: [] as string[] }));
vi.mock('../../services/auditCorrections', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/auditCorrections')>();
  return {
    ...actual,
    rememberForCorrection: ((entry, first, store, recordedAt) => actual.rememberForCorrection(entry, first, (correction, share) => {
      started.push(correction.id);
      return store(correction, share);
    }, recordedAt)) as typeof actual.rememberForCorrection,
  };
});

import { db, runOutsideDbContext, withDbAccessContext, withDbTransaction, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { auditLogs, deviceCommands, devices, organizations, partnerUsers, scriptExecutions, scripts, sites, userRiskScores } from '../../db/schema';
import { authMiddleware } from '../../middleware/auth';
import { auditLogRoutes } from '../../routes/auditLogs';
import { correctionIdFor, correctionIdSql, waitForRunningCorrections } from '../../services/auditCorrections';
import { writeAuditEvent, writeRouteAudit, type RouteAuditInput } from '../../services/auditEvents';
import { resolveFallbackOrgId } from '../../services/auditFallbackOrg';
import { READ_ONLY_POST_PATHS } from '../../services/auditFallbackReadPosts';
import { _resetRetryQueueForTest, getAuditRetryQueueDepth, runWithAuditRequestTracking } from '../../services/auditService';
import { isRecoverablePostgresConnectionTeardown } from '../../services/rejectionSuppressions';
import { cancelScriptExecution } from '../../services/scriptCancellation';
import { computeAndPersistOrgUserRisk } from '../../services/userRiskScoring';
import { awaitAuditRows } from './auditWait';
import { createOrganization, createPartner, createSite, setupTestEnvironment } from './db-utils';
import { failItemAtCommit } from './helpers/bulkAuditTiming';
import { getTestDb } from './setup';

const indexSource = readFileSync(new URL('../../index.ts', import.meta.url), 'utf8');
const helpersStart = indexSource.indexOf('const FALLBACK_AUDIT_EXCLUDE_PREFIXES');
const helpersEnd = indexSource.indexOf('// Generic partner status guard');
const methodAt = indexSource.indexOf('  const method = c.req.method.toUpperCase();', helpersEnd);
const mwStart = indexSource.lastIndexOf("api.use('*', ", methodAt) + "api.use('*', ".length;
const mwEnd = indexSource.indexOf('\n});', methodAt) + 2;
if (helpersStart < 0 || helpersEnd < helpersStart || methodAt < 0) {
  throw new Error('index.ts layout changed: cannot locate the fallback audit middleware');
}
const fallbackAudit = new Function('writeAuditEvent', 'runWithAuditRequestTracking', 'resolveFallbackOrgId', 'READ_ONLY_POST_PATHS',
  transpile(`${indexSource.slice(helpersStart, helpersEnd)}\nreturn ${indexSource.slice(mwStart, mwEnd)};`),
)(writeAuditEvent, runWithAuditRequestTracking, resolveFallbackOrgId, READ_ONLY_POST_PATHS) as MiddlewareHandler;

type Handler = (c: Context) => Promise<Response>;

async function send(token: string, handler: Handler): Promise<Response> {
  const api = new Hono();
  api.onError((_err, c) => c.json({ error: 'internal' }, 500));
  api.use('*', fallbackAudit);
  api.post('/correction-probe', authMiddleware, handler);
  return new Hono().route('/api/v1', api).request('/api/v1/correction-probe', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
}

const audit = (c: Context, event: Partial<RouteAuditInput> & { orgId: string | null }): void =>
  writeRouteAudit(c as never, { action: 'site.update', resourceType: 'site', ...event });
const rename = (siteId: string, name = 'renamed') => db.update(sites).set({ name }).where(eq(sites.id, siteId));
const siteName = async (siteId: string) =>
  (await getTestDb().select({ name: sites.name }).from(sites).where(eq(sites.id, siteId)))[0]!.name;

type AuditRow = typeof auditLogs.$inferSelect & { details: Record<string, any> };
/** Every entry of the caller, in the order of its organization's chain. */
async function entriesOf(actorId: string): Promise<AuditRow[]> {
  return await getTestDb().select().from(auditLogs).where(eq(auditLogs.actorId, actorId)).orderBy(auditLogs.timestamp) as AuditRow[];
}
async function awaitEntries(actorId: string, count: number): Promise<AuditRow[]> {
  await waitForRunningCorrections(10_000);
  return awaitAuditRows(() => entriesOf(actorId), count);
}
const isCorrection = (row: { action: string }) => row.action === 'audit.entry.corrected';
/** Splits into first entries and corrections, and checks that each correction has the id of 4.1. */
function pairs(rows: AuditRow[]) {
  const first = rows.filter((row) => !isCorrection(row));
  const corrections = rows.filter(isCorrection);
  for (const row of corrections) expect(row.id).toBe(correctionIdFor(row.details.correctsEntryId));
  return { first, corrections, of: (action: string) => corrections.find((row) => row.details.correctsAction === action) };
}
const text = (row: AuditRow, what: string) => `Corrects ${row.action} (${row.id}): ${what}`;
const NOT_SAVED = 'the request that recorded this did not save its database changes.';

async function chainSeqs(ids: string[]): Promise<Map<string, number>> {
  const rows = await getTestDb().execute(sql`
    SELECT audit_id, chain_seq FROM audit_log_chain WHERE audit_id IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})
  `) as unknown as Array<{ audit_id: string; chain_seq: string }>;
  return new Map(rows.map((row) => [row.audit_id, Number(row.chain_seq)]));
}
async function expectCleanChain(orgId: string): Promise<void> {
  const broken = await withSystemDbAccessContext(() =>
    db.execute(sql`SELECT broken_id, expected, actual FROM audit_log_verify_chain(${orgId}::uuid)`));
  expect([...broken]).toEqual([]);
}
/** What a caller with this database context can read of `ids`, under RLS alone. */
async function readable(context: DbAccessContext, ids: string[]): Promise<string[]> {
  const rows = await withDbAccessContext(context, () =>
    db.select({ id: auditLogs.id }).from(auditLogs).where(inArray(auditLogs.id, ids)));
  return rows.map((row) => row.id).sort();
}
const orgContext = (orgId: string): DbAccessContext => ({ scope: 'organization', orgId, accessibleOrgIds: [orgId] });
const partnerContext = (partnerId: string): DbAccessContext =>
  ({ scope: 'partner', orgId: null, accessibleOrgIds: [], accessiblePartnerIds: [partnerId], currentPartnerId: partnerId });

async function waitUntil(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * Holds the COMMIT of a transaction that updated `siteId` on an advisory lock
 * (a deferred trigger). `whileHeld` gets the waiting backend; the lock is
 * released after it, and the trigger then refuses the COMMIT if `refuse` is set.
 */
async function withHeldCommit<T>(
  siteId: string,
  refuse: boolean,
  request: () => Promise<T>,
  whileHeld: (backendPid: number) => Promise<void>,
): Promise<T> {
  const name = `correction_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const lockKey = randomInt(1, 2 ** 31 - 1);
  await getTestDb().execute(sql.raw(`
    CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.id = '${siteId}'::uuid THEN
        PERFORM pg_advisory_xact_lock(${lockKey});
        ${refuse ? "RAISE EXCEPTION 'simulated failure at commit';" : ''}
      END IF;
      RETURN NEW;
    END $$;
    CREATE CONSTRAINT TRIGGER ${name} AFTER UPDATE ON sites
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${name}();
  `));
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let locked!: () => void;
  const lockTaken = new Promise<void>((resolve) => { locked = resolve; });
  const holder = getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${lockKey})`);
    locked();
    await released;
  });
  let pending: Promise<T> | undefined;
  try {
    await Promise.race([lockTaken, holder]);
    pending = request();
    pending.catch(() => undefined); // returned below; a failure before that is reported there
    let pid = 0;
    await waitUntil(async () => {
      const rows = await getTestDb().execute(sql`
        SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid = ${lockKey}::oid`) as unknown as Array<{ pid: number }>;
      pid = Number(rows[0]?.pid ?? 0);
      return pid !== 0;
    }, 'the COMMIT to wait on the lock');
    await whileHeld(pid);
    release();
    return await pending;
  } finally {
    release();
    await holder.catch(() => undefined);
    await pending?.catch(() => undefined);
    await getTestDb().execute(sql.raw(`DROP TRIGGER IF EXISTS ${name} ON sites; DROP FUNCTION IF EXISTS ${name}();`));
  }
}

// Terminating a backend during COMMIT can trip the driver's teardown write race
// (#1105), which index.ts suppresses with this same predicate.
let savedListeners: NodeJS.UncaughtExceptionListener[] = [];
beforeAll(() => {
  savedListeners = process.listeners('uncaughtException');
  process.removeAllListeners('uncaughtException');
  process.on('uncaughtException', (err, origin) => {
    if (isRecoverablePostgresConnectionTeardown(err)) return;
    for (const listener of savedListeners) listener(err, origin);
  });
});
afterAll(() => {
  process.removeAllListeners('uncaughtException');
  for (const listener of savedListeners) process.on('uncaughtException', listener);
});
beforeEach(() => {
  started.length = 0;
  _resetRetryQueueForTest();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('a request that does not save its changes (real Postgres)', () => {
  it('commit fails: 500, the row is unchanged, the first entry stands and a correction follows it', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const res = await failItemAtCommit({ table: 'sites', event: 'UPDATE', failingId: env.site.id }, () =>
      send(env.token, async (c) => {
        await rename(env.site.id);
        audit(c, { orgId: env.organization.id, resourceId: env.site.id, details: { deviceId: 'd-1', note: 'x' } });
        return c.json({ ok: true });
      }));
    expect(res.status).toBe(500);
    expect(await siteName(env.site.id)).not.toBe('renamed');

    const rows = await awaitEntries(env.user.id, 2);
    expect(rows).toHaveLength(2); // and so no fallback entry
    const { first: [first], corrections: [correction] } = pairs(rows);
    expect(first).toMatchObject({ action: 'site.update', result: 'success', errorMessage: null });
    expect(correction).toMatchObject({
      result: 'failure',
      orgId: env.organization.id,
      partnerId: null,
      actorId: env.user.id,
      actorEmail: env.user.email,
      resourceType: 'site',
      resourceId: env.site.id,
      errorMessage: text(first!, NOT_SAVED),
    });
    expect(correction!.details).toEqual({
      deviceId: 'd-1',
      correctsEntryId: first!.id,
      correctsAction: 'site.update',
      recordedAt: expect.any(String),
      outcome: 'not_saved',
      part: 'request',
      firstEntry: 'stored',
    });
    const seqs = await chainSeqs([first!.id, correction!.id]);
    expect(seqs.get(correction!.id)!).toBeGreaterThan(seqs.get(first!.id)!);
    await expectCleanChain(env.organization.id);

    // Both directions work by primary key, and SQL agrees with TypeScript.
    const [inSql] = await getTestDb().execute(sql`
      SELECT ${correctionIdSql(sql`${first!.id}::uuid`)} AS of_v4, ${correctionIdSql(sql`${correction!.id}::uuid`)} AS of_v8,
             ${correctionIdSql(sql`'00000000-0000-0000-0000-000000000000'::uuid`)} AS of_nil`) as unknown as Array<Record<string, unknown>>;
    expect(inSql).toEqual({ of_v4: correction!.id, of_v8: null, of_nil: null });
  });

  it('a statement failure the handler caught outside a savepoint gives the same result', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const res = await send(env.token, async (c) => {
      await rename(env.site.id);
      audit(c, { orgId: env.organization.id });
      await db.execute(sql`SELECT 1 / 0`).catch(() => undefined);
      return c.json({ ok: true });
    });
    expect(res.status).toBe(500);
    expect(await siteName(env.site.id)).not.toBe('renamed');
    const { first, corrections } = pairs(await awaitEntries(env.user.id, 2));
    expect(first).toHaveLength(1);
    expect(corrections).toHaveLength(1);
    expect(corrections[0]).toMatchObject({ errorMessage: text(first[0]!, NOT_SAVED), details: { outcome: 'not_saved', part: 'request' } });
  });

  it.each([
    ['the failure escapes withDbTransaction', false],
    ['the callback itself caught the failed statement', true],
  ])('a caught savepoint: only the entry inside it is corrected (%s)', async (_name, catchInside) => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const orgId = env.organization.id;
    const res = await send(env.token, async (c) => {
      audit(c, { orgId, action: 'probe.before' });
      await withDbTransaction(async () => {
        await rename(env.site.id, 'inside');
        audit(c, { orgId, action: 'probe.inside' });
        const failing = db.execute(sql`SELECT 1 / 0`);
        await (catchInside ? failing.catch(() => undefined) : failing);
      }).catch(() => undefined);
      await db.update(organizations).set({ name: 'saved' }).where(eq(organizations.id, orgId));
      audit(c, { orgId, action: 'probe.after' });
      return c.json({ ok: true });
    });
    expect(res.status).toBe(200);
    expect(await siteName(env.site.id)).not.toBe('inside');
    const [org] = await getTestDb().select({ name: organizations.name }).from(organizations).where(eq(organizations.id, orgId));
    expect(org!.name).toBe('saved');

    const { first, corrections } = pairs(await awaitEntries(env.user.id, 4));
    expect(first.map((row) => row.action).sort()).toEqual(['probe.after', 'probe.before', 'probe.inside']);
    expect(corrections).toHaveLength(1);
    const inside = first.find((row) => row.action === 'probe.inside')!;
    expect(corrections[0]).toMatchObject({
      errorMessage: text(inside, 'the part of the request that recorded this did not save its database changes.'),
      details: { correctsEntryId: inside.id, outcome: 'not_saved', part: 'savepoint' },
    });
  });

  it('an effect that stands on its own keeps its entry, and the correction speaks of the request only', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const orgId = env.organization.id;
    const suffix = randomUUID().slice(0, 8);
    const [device] = await getTestDb().insert(devices).values({
      orgId, siteId: env.site.id, agentId: `correction-${suffix}`, hostname: `correction-${suffix}`, osType: 'linux',
      osVersion: '22.04', architecture: 'x86_64', agentVersion: '0.0.0-test', status: 'online',
    }).returning();
    const [script] = await getTestDb().insert(scripts).values({
      orgId, name: `Long sleep ${suffix}`, language: 'bash', osTypes: ['linux'], content: 'sleep 120', createdBy: env.user.id,
    }).returning();
    const [execution] = await getTestDb().insert(scriptExecutions).values({
      scriptId: script!.id, deviceId: device!.id, orgId, triggeredBy: env.user.id, status: 'running',
    }).returning();
    await getTestDb().insert(deviceCommands).values({
      deviceId: device!.id, type: 'script', status: 'sent', payload: { executionId: execution!.id, scriptId: script!.id }, createdBy: env.user.id,
    });

    const res = await failItemAtCommit({ table: 'sites', event: 'UPDATE', failingId: env.site.id }, () =>
      send(env.token, async (c) => {
        const outcome = await cancelScriptExecution({ executionId: execution!.id, actorId: env.user.id, actorLabel: 'test' });
        expect(outcome.kind).toBe('cancelling');
        audit(c, { orgId, action: 'script.execution.cancel', resourceType: 'script_execution', resourceId: execution!.id });
        await rename(env.site.id);
        return c.json({ ok: true });
      }));
    expect(res.status).toBe(500);
    const [after] = await getTestDb().select({ status: scriptExecutions.status }).from(scriptExecutions).where(eq(scriptExecutions.id, execution!.id));
    expect(after!.status).toBe('cancelling');
    const { first, corrections } = pairs(await awaitEntries(env.user.id, 2));
    expect(first.map((row) => row.action)).toEqual(['script.execution.cancel']);
    expect(corrections.map((row) => row.errorMessage)).toEqual([text(first[0]!, NOT_SAVED)]);
  });

  it('a backend that goes away during COMMIT leaves the outcome unknown', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const res = await withHeldCommit(env.site.id, false, () => send(env.token, async (c) => {
      await rename(env.site.id);
      audit(c, { orgId: env.organization.id });
      return c.json({ ok: true });
    }), async (pid) => {
      await getTestDb().execute(sql`SELECT pg_terminate_backend(${pid})`);
    });
    expect(res.status).toBe(500);
    const { first, corrections } = pairs(await awaitEntries(env.user.id, 2));
    expect(corrections).toHaveLength(1);
    expect(corrections[0]).toMatchObject({
      errorMessage: text(first[0]!, 'it is not known whether the request that recorded this saved its database changes.'),
      details: { outcome: 'unknown', part: 'request' },
    });
  });

  it('two organizations in one failed request: one pair in each, valid chains, and each reader sees only its own', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    const orgA = env.organization.id;
    const orgB = (await createOrganization({ partnerId: env.partner.id })).id;
    await failItemAtCommit({ table: 'sites', event: 'UPDATE', failingId: env.site.id }, () =>
      send(env.token, async (c) => {
        await rename(env.site.id);
        for (const orgId of [orgA, orgB]) audit(c, { orgId });
        return c.json({ ok: true });
      }));
    const rows = await awaitEntries(env.user.id, 4);
    const { corrections } = pairs(rows);
    expect(corrections).toHaveLength(2);
    const ids = rows.map((row) => row.id);
    for (const orgId of [orgA, orgB]) {
      const own = rows.filter((row) => row.orgId === orgId);
      expect(own.map(isCorrection).sort()).toEqual([false, true]);
      await expectCleanChain(orgId);
      expect(await readable(orgContext(orgId), ids)).toEqual(own.map((row) => row.id).sort());
    }
  });

  it('a partner entry: the correction carries the partner, and only that partner can read it', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    const other = await createPartner();
    await failItemAtCommit({ table: 'sites', event: 'UPDATE', failingId: env.site.id }, () =>
      send(env.token, async (c) => {
        await rename(env.site.id);
        audit(c, { orgId: null, action: 'partner.settings.update', resourceType: 'partner' });
        return c.json({ ok: true });
      }));
    const rows = await awaitEntries(env.user.id, 2);
    const { corrections } = pairs(rows);
    expect(corrections).toHaveLength(1);
    expect(corrections[0]).toMatchObject({ orgId: null, partnerId: env.partner.id });
    const ids = rows.map((row) => row.id);
    expect(await readable(partnerContext(env.partner.id), ids)).toEqual([...ids].sort());
    expect(await readable(partnerContext(other.id), ids)).toEqual([]);
    expect(await readable(orgContext(env.organization.id), ids)).toEqual([]);
  });
});

describe('controls', () => {
  it.each([
    ['a success', 200, async (c: Context) => c.json({ ok: true })],
    ['a handler that returns 409', 409, async (c: Context) => c.json({ error: 'conflict' }, 409)],
    ['a handler that throws', 500, async (): Promise<Response> => { throw new Error('handler failed'); }],
  ])('%s commits: the first entry exists and no correction is started', async (_name, status, end) => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const res = await send(env.token, async (c) => {
      await rename(env.site.id);
      audit(c, { orgId: env.organization.id });
      return end(c);
    });
    expect(res.status).toBe(status);
    expect(await siteName(env.site.id)).toBe('renamed'); // it did commit
    const rows = await awaitEntries(env.user.id, 1);
    expect(rows.map((row) => row.action)).toEqual(['site.update']);
    expect(started).toEqual([]);
  });

  it('a failed commit without an entry of its own leaves one fallback entry with failure', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    await failItemAtCommit({ table: 'sites', event: 'UPDATE', failingId: env.site.id }, () =>
      send(env.token, async (c) => {
        await rename(env.site.id);
        return c.json({ ok: true });
      }));
    const rows = await awaitEntries(env.user.id, 1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ result: 'failure', details: { fallback: true } });
    expect(started).toEqual([]);
  });
});

describe('readers', () => {
  const read = (token: string, path: string) => new Hono().route('/audit-logs', auditLogRoutes)
    .request(`/audit-logs${path}`, { headers: { Authorization: `Bearer ${token}` } });
  type Entry = { id: string; action: string; correction: unknown; corrects: unknown; errorMessage?: string };
  /** One corrected and one saved entry, written by failed and successful requests. */
  async function seedPair(env: Awaited<ReturnType<typeof setupTestEnvironment>>, event: Partial<RouteAuditInput> & { orgId: string | null }) {
    await failItemAtCommit({ table: 'sites', event: 'UPDATE', failingId: env.site.id }, () => send(env.token, async (c) => {
      await rename(env.site.id);
      audit(c, event);
      return c.json({ ok: true });
    }));
    await send(env.token, async (c) => { audit(c, { orgId: event.orgId, action: 'probe.saved' }); return c.json({ ok: true }); });
    const rows = await awaitEntries(env.user.id, 3);
    const { first, corrections: [correction] } = pairs(rows);
    return { first: first.find((row) => row.action !== 'probe.saved')!, saved: first.find((row) => row.action === 'probe.saved')!, correction: correction! };
  }

  it('list, fast path, search, single entry, filters and export show the pair', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', sessionWithSecondFactor: true });
    const { first, saved, correction } = await seedPair(env, { orgId: env.organization.id });
    const mark = { id: correction.id, outcome: 'not_saved', part: 'request' };
    const link = { id: first.id, action: 'site.update', outcome: 'not_saved' };
    for (const [path, key] of [['', 'entries'], ['/logs', 'data'], ['/logs?limit=100&skipCount=true', 'data'], ['/search?q=e', 'data']] as const) {
      const res = await read(env.token, path);
      expect(res.status, path).toBe(200);
      const byId = new Map((await res.json() as Record<string, Entry[]>)[key]!.map((entry) => [entry.id, entry]));
      expect(byId.get(first.id), path).toMatchObject({ correction: mark, corrects: null });
      expect(byId.get(correction.id), path).toMatchObject({ correction: null, corrects: link, errorMessage: text(first, NOT_SAVED) });
      expect(byId.get(saved.id), path).toMatchObject({ correction: null, corrects: null });
    }
    expect(await (await read(env.token, `/logs/${first.id}`)).json()).toMatchObject({ correction: mark });
    expect(await (await read(env.token, `/logs/${correction.id}`)).json()).toMatchObject({ corrects: link });

    const actions = async (query: string, key: string) =>
      (await (await read(env.token, query)).json() as Record<string, Entry[]>)[key]!.map((entry) => entry.action).sort();
    // A filter by action leaves the correction out; the mark is on the entry (proved above).
    expect(await actions('?action=site', 'entries')).toEqual(['site.update']);
    expect(await actions('?action=audit.entry.corrected', 'entries')).toEqual(['audit.entry.corrected']);
    // Hiding an action hides its correction, and only its own, in both query paths.
    for (const [path, key] of [['?', 'entries'], ['/logs?limit=100&skipCount=true&', 'data']] as const) {
      expect(await actions(`${path}excludeActions=site.update`, key), path).toEqual(['probe.saved']);
      expect(await actions(`${path}excludeActions=probe.saved`, key), path).toEqual(['audit.entry.corrected', 'site.update']);
    }

    const csv = await (await read(env.token, '/export?columns=id,action')).text();
    const lines = csv.split('\n');
    expect(lines[0]).toBe('"id","action","correction"');
    expect(lines).toContain(`"${first.id}","site.update","not_saved"`);
    expect(lines).toContain(`"${correction.id}","audit.entry.corrected","corrects ${first.id}"`);
    expect(lines).toContain(`"${saved.id}","probe.saved",""`);
  });

  it('a partner user gets the correction of a partner entry exactly when they get the entry', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    const colleague = await setupTestEnvironment({ scope: 'partner' });
    // A second user of the same partner, whose access is limited to selected organizations.
    await getTestDb().update(partnerUsers).set({ partnerId: env.partner.id, orgAccess: 'selected', orgIds: [env.organization.id] })
      .where(eq(partnerUsers.userId, colleague.user.id));
    await getTestDb().execute(sql`UPDATE users SET partner_id = ${env.partner.id} WHERE id = ${colleague.user.id}`);
    await getTestDb().execute(sql`UPDATE roles SET partner_id = ${env.partner.id} WHERE id = ${colleague.role.id}`);
    const { createAccessToken } = await import('../../services/jwt');
    const limited = await createAccessToken({
      sub: colleague.user.id, email: colleague.user.email, roleId: colleague.role.id, orgId: null, partnerId: env.partner.id,
      scope: 'partner', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
    });
    const { first, saved, correction } = await seedPair(env, { orgId: null, action: 'ai.tool.probe', resourceType: 'ai' });
    for (const path of ['/logs', '/logs?limit=100&skipCount=true']) {
      const seen = async (token: string) => {
        const res = await read(token, path);
        expect(res.status, path).toBe(200);
        return (await res.json() as { data: Entry[] }).data.map((entry) => entry.id).filter((id) => [first.id, saved.id, correction.id].includes(id)).sort();
      };
      expect(await seen(env.token), path).toEqual([first.id, saved.id, correction.id].sort());
      expect(await seen(limited), path).toEqual([saved.id]);
    }
    expect((await read(limited, `/logs/${correction.id}`)).status).toBe(404);
    expect((await read(env.token, `/logs/${correction.id}`)).status).toBe(200);
  });

  it('a correction does not raise the risk score of the person', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const factors = async () => {
      await withSystemDbAccessContext(() => computeAndPersistOrgUserRisk(env.organization.id));
      const rows = await getTestDb().select({ factors: userRiskScores.factors }).from(userRiskScores)
        .where(eq(userRiskScores.userId, env.user.id)).orderBy(sql`${userRiskScores.calculatedAt} DESC`).limit(1);
      return (rows[0]!.factors as { authFailureRisk: number }).authFailureRisk;
    };
    await seedPair(env, { orgId: env.organization.id });
    expect(await factors()).toBe(0);
    await getTestDb().insert(auditLogs).values({
      orgId: env.organization.id, actorType: 'user', actorId: env.user.id, action: 'user.login.failed', resourceType: 'user', result: 'failure',
    });
    expect(await factors()).toBeGreaterThan(0); // a failure of their own still counts
  });
});

/** Own pool of two connections and a one-second acquire limit, as dbPoolRecovery.integration.test.ts loads it. */
describe('full pool', () => {
  const originalEnv = { ...process.env };
  let fresh: typeof import('../../db') | null = null;
  afterEach(async () => {
    if (fresh) await Promise.race([fresh.closeDb(), new Promise((resolve) => setTimeout(resolve, 3_000))]);
    fresh = null;
    process.env = { ...originalEnv };
    vi.resetModules();
  });

  /**
   * The request holds one connection and `release` the other, so the first entry
   * gets none. With `keepFull` a waiter takes the connection the request gives
   * back before the correction can ask for it.
   */
  async function failedCommitOnFullPool(keepFull: boolean) {
    const env = await setupTestEnvironment({ scope: 'organization' });
    // The spy's original is the module of the shared pool, which knows nothing of this one's transactions.
    vi.doUnmock('../../services/auditCorrections');
    vi.resetModules();
    Object.assign(process.env, { DB_POOL_MAX: '2', DB_POOL_ACQUIRE_TIMEOUT_MS: '1000' });
    const freshDb = await import('../../db');
    fresh = freshDb;
    const [{ authMiddleware: auth }, events, service, corrections] = await Promise.all([
      import('../../middleware/auth'), import('../../services/auditEvents'),
      import('../../services/auditService'), import('../../services/auditCorrections'),
    ]);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const holding: Array<Promise<void>> = [];
    const hold = (onHeld?: () => void) => {
      holding.push(freshDb.runOutsideDbContext(() => freshDb.withSystemDbAccessContext(async () => { onHeld?.(); await held; })));
    };

    const app = new Hono();
    app.onError((_err, c) => c.json({ error: 'internal' }, 500));
    app.post('/probe', auth, async (c) => {
      await new Promise<void>((resolve) => { hold(resolve); });
      await freshDb.db.update(sites).set({ name: 'renamed' }).where(eq(sites.id, env.site.id));
      events.writeRouteAudit(c as never, { orgId: env.organization.id, action: 'site.update', resourceType: 'site' });
      return c.json({ ok: true });
    });
    const res = await withHeldCommit(env.site.id, true, async () => app.request('/probe', {
      method: 'POST', headers: { Authorization: `Bearer ${env.token}` },
    }), async () => {
      // The first entry gives up waiting for a connection while the COMMIT is still held.
      await waitUntil(() => service.getAuditRetryQueueDepth() === 1, 'the first entry to be queued');
      if (keepFull) hold(); // first in the queue for the request's connection
    });
    expect(res.status).toBe(500);
    return { env, service, corrections, release: async () => { release(); await Promise.all(holding); } };
  }

  it('corrects an entry that is still in the retry queue, and says so', async () => {
    const { env, service, corrections, release } = await failedCommitOnFullPool(false);
    await corrections.waitForRunningCorrections(10_000);
    expect((await entriesOf(env.user.id)).map((row) => [row.action, row.details.firstEntry]))
      .toEqual([['audit.entry.corrected', 'queued']]);
    await release();
    expect(await service.drainAuditRetryQueue({ nowMs: Date.now() + 60_000 })).toMatchObject({ successful: 1, dropped: 0 });
    const { first, corrections: written } = pairs(await entriesOf(env.user.id));
    expect(first.map((row) => row.id)).toEqual([written[0]!.details.correctsEntryId]);
  }, 60_000);

  it('answers without waiting for a correction that gets no connection, queues it too, and the drain stores both', async () => {
    const { env, service, corrections, release } = await failedCommitOnFullPool(true);
    // The response is here, and the correction has neither landed nor given up.
    expect(await entriesOf(env.user.id)).toEqual([]);
    expect(service.getAuditRetryQueueDepth()).toBe(1);
    await corrections.waitForRunningCorrections(10_000);
    expect(service.getAuditRetryQueueDepth()).toBe(2);
    expect(await entriesOf(env.user.id)).toEqual([]);
    await release();
    expect(await service.drainAuditRetryQueue({ nowMs: Date.now() + 60_000 })).toMatchObject({ successful: 2, dropped: 0 });
    const { first, corrections: written } = pairs(await entriesOf(env.user.id));
    expect(first).toHaveLength(1);
    expect(written.map((row) => [row.details.correctsEntryId, row.details.firstEntry])).toEqual([[first[0]!.id, 'queued']]);
  }, 60_000);
});
