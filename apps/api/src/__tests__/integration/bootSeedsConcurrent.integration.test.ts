/**
 * #13656 W4f — N API containers booting together must leave the database as
 * one boot would, and no boot may fail because another process got there first.
 * Real Postgres. The seeds with no unique key take a transaction advisory lock
 * (`db/bootSeedLock.ts`); the concurrent cases below make both boots wait at
 * that lock before either may run, so the overlap is forced, not hoped for.
 */
import './setup';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';

/** Every statement the request pool sends while `on`, from the postgres.js debug hook. */
const recorder = vi.hoisted(() => ({ on: false, statements: [] as string[] }));
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (...args: unknown[]) => {
    const options = args[1] as { connection?: { application_name?: string } } | undefined;
    if (options?.connection?.application_name !== 'breeze-api') return original(...args);
    return original(args[0], {
      ...options,
      debug: (_connection: number, query: string) => { if (recorder.on) recorder.statements.push(query); },
    });
  };
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped };
});

import { db, withSystemDbAccessContext } from '../../db';
import { bootSeedLockKeyText, runBootSeed } from '../../db/bootSeedLock';
import { auditBaselines, auditLogs, c2cConnections, scripts, users } from '../../db/schema';
import { SYSTEM_LIBRARY_SCRIPTS, ensureSystemLibraryScripts } from '../../services/systemScriptLibrary';
import { seedDefaultAuditBaselines } from '../../services/auditBaselineService';
import { bootstrapPlatformAdmins } from '../../services/platformAdminBootstrap';
import { backfillC2cConnectionSecrets } from '../../services/c2cSecrets';
import { encryptSecret } from '../../services/secretCrypto';
import { seedBuiltInPlaybooks } from '../../services/builtInPlaybooks';
import { createOrganization, createPartner, createUser } from './db-utils';
import { admin, lockCount, otherProcess, otherProcessHolding, terminateHolders, until } from './bootSeedHarness';

const system = <T>(fn: () => Promise<T>) => withSystemDbAccessContext(fn);
afterAll(async () => { await admin.end({ timeout: 5 }); });

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

/** The statements the request pool sends while `run` runs. */
async function record(run: () => Promise<unknown>): Promise<string[]> {
  recorder.statements = [];
  recorder.on = true;
  try { await run(); } finally { recorder.on = false; }
  return recorder.statements;
}

/** Start two boots of one seed, hold both at its lock, then let them go. */
async function twoBootsAtTheLock<T>(name: string, seed: () => Promise<T>): Promise<T[]> {
  const results = await twoAtTheLock(name, () => runBootSeed(name, seed));
  return results.map((r) => {
    if (!r.ran) throw new Error('a boot skipped its seed');
    return r.value;
  });
}

/** {@link twoBootsAtTheLock} for a boot step that takes the seed's lock itself. */
async function twoAtTheLock<T>(name: string, step: () => Promise<T>): Promise<T[]> {
  const key = bootSeedLockKeyText(name);
  const gate = await otherProcessHolding(key);
  const boots = [step(), step()];
  const settled = Promise.allSettled(boots);
  try {
    await until('both boots to wait at the lock', async () => (await lockCount(key, false)) === 2, 5_000);
  } finally {
    await gate.commit();
    await settled;
  }
  return Promise.all(boots);
}

const deleteSystemScripts = () => system(() => db.delete(scripts).where(eq(scripts.isSystem, true)));
const systemScriptNames = async () => (await system(() =>
  db.select({ name: scripts.name }).from(scripts).where(eq(scripts.isSystem, true)).orderBy(scripts.name),
)).map((r) => r.name);
const shippedNames = SYSTEM_LIBRARY_SCRIPTS.map((s) => s.name).sort();

async function c2cRow(orgId: string, values: Record<string, unknown>): Promise<string> {
  const [row] = await system(() => db.insert(c2cConnections).values({
    orgId, provider: 'microsoft_365', displayName: 'c', ...values,
  } as never).returning({ id: c2cConnections.id }));
  return row!.id;
}
const readC2c = async (id: string) =>
  (await system(() => db.select().from(c2cConnections).where(eq(c2cConnections.id, id))))[0]!;

describe('two boots of a locked seed at the same moment', () => {
  it('system script library: each script is inserted once, the second boot finds nothing to do', async () => {
    await deleteSystemScripts();
    const results = await twoBootsAtTheLock('system-script-library', ensureSystemLibraryScripts);
    expect(results.map((r) => r.created).sort((a, b) => a - b)).toEqual([0, SYSTEM_LIBRARY_SCRIPTS.length]);
    expect((await systemScriptNames()).sort()).toEqual(shippedNames);
  }, 60_000);

  it('audit baselines: each org gets each template once', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const results = await twoBootsAtTheLock('audit-baseline-templates', seedDefaultAuditBaselines);
    expect(results.filter((r) => r.created > 0)).toHaveLength(1);
    const rows = await system(() =>
      db.select({ osType: auditBaselines.osType, profile: auditBaselines.profile })
        .from(auditBaselines).where(eq(auditBaselines.orgId, org.id)));
    const keys = rows.map((r) => `${r.osType}:${r.profile}`);
    expect(keys.length).toBeGreaterThan(0);
    expect(new Set(keys).size).toBe(keys.length);
  }, 60_000);

  it.each([500, 5])('C2C secrets: each connection is written once between them (batches of %i)', async (batchSize) => {
    const org = await createOrganization({ partnerId: (await createPartner()).id });
    const ids: string[] = [];
    for (let i = 0; i < 12; i += 1) ids.push(await c2cRow(org.id, { clientSecret: `plain-${i}` }));
    let results: Array<{ updated: number }> = [];
    const statements = await record(async () => {
      results = await twoAtTheLock('c2c-secrets-backfill', () => backfillC2cConnectionSecrets(batchSize));
    });
    expect(statements.filter((s) => /^update "c2c_connections"/i.test(s))).toHaveLength(ids.length);
    expect(results.reduce((n, r) => n + r.updated, 0)).toBe(ids.length);
    for (const id of ids) expect((await readC2c(id)).clientSecret).toMatch(/^enc:/);
  }, 60_000);

  it('a boot whose predecessor died mid-seed does the whole seed', async () => {
    await deleteSystemScripts();
    const dead = await otherProcessHolding(bootSeedLockKeyText('system-script-library'));
    const def = SYSTEM_LIBRARY_SCRIPTS[0]!;
    await dead.sql`
      INSERT INTO scripts (name, os_types, language, content, is_system)
      VALUES (${def.name}, ${def.osTypes as never}, ${def.language}, 'half done', true)`;
    await dead.die();
    const boot = await runBootSeed('system-script-library', ensureSystemLibraryScripts);
    expect(boot).toMatchObject({ ran: true, value: { created: SYSTEM_LIBRARY_SCRIPTS.length } });
    expect((await systemScriptNames()).sort()).toEqual(shippedNames);
  }, 60_000);
});

describe('two boots of a seed that needs no lock', () => {
  it('platform admins: the account is promoted once with one audit row', async () => {
    const partner = await createPartner();
    const user = await createUser({ partnerId: partner.id, orgId: undefined } as never);
    await system(() => db.update(users).set({ isPlatformAdmin: false, status: 'active', emailVerifiedAt: new Date() }).where(eq(users.id, user.id)));
    vi.stubEnv('BREEZE_PLATFORM_ADMINS', user.email);
    const results = await Promise.allSettled([bootstrapPlatformAdmins(), bootstrapPlatformAdmins()]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    const audit = await system(() =>
      db.select({ id: auditLogs.id }).from(auditLogs)
        .where(and(eq(auditLogs.action, 'platform_admin.bootstrap_promote'), eq(auditLogs.resourceId, user.id))));
    expect(audit).toHaveLength(1);
  }, 60_000);

  it('built-in playbooks: neither boot throws and no name is duplicated', async () => {
    const results = await Promise.allSettled([system(() => seedBuiltInPlaybooks()), system(() => seedBuiltInPlaybooks())]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    const dup = await system(() =>
      db.execute(sql`select lower(name) from playbook_definitions where org_id is null group by lower(name) having count(*) > 1`));
    expect(dup.length).toBe(0);
  }, 60_000);
});

describe('one process: the statements of a boot are main\'s plus the lock', () => {
  const seeds: Array<[string, () => Promise<unknown>, () => Promise<unknown>]> = [
    ['system-script-library', deleteSystemScripts, ensureSystemLibraryScripts],
    ['audit-baseline-templates', async () => {
      await createOrganization({ partnerId: (await createPartner()).id });
      await system(() => db.delete(auditBaselines));
    }, seedDefaultAuditBaselines],
  ];
  it.each(seeds)('%s', async (name, reset, seed) => {
    if (name === 'audit-baseline-templates') await createOrganization({ partnerId: (await createPartner()).id });
    await reset();
    const unlocked = await record(() => system(seed));
    if (name === 'audit-baseline-templates') await system(() => db.delete(auditBaselines)); else await reset();
    const boot = await record(() => runBootSeed(name, seed));

    const firstSeedStatement = boot.findIndex((s) => /pg_advisory_xact_lock/.test(s)) + 2;
    expect(firstSeedStatement).toBeGreaterThan(1);
    const lock = boot.slice(firstSeedStatement - 3, firstSeedStatement);
    expect(lock.map((s) => /lock_timeout/.test(s))).toEqual([true, false, true]);
    expect([...boot.slice(0, firstSeedStatement - 3), ...boot.slice(firstSeedStatement)]).toEqual(unlocked);
    expect(unlocked.length).toBeGreaterThan(3);
    // Nothing of the seed ran before the lock: what precedes it is the access context prologue.
    expect(boot.slice(0, firstSeedStatement - 3).some((s) => /scripts|audit_baselines/.test(s))).toBe(false);
  }, 60_000);

  it('c2c-secrets-backfill: nothing to do is one locked read; each batch of work is one locked transaction', async () => {
    await system(() => db.delete(c2cConnections));
    const kinds = async () => (await record(() => backfillC2cConnectionSecrets(2))).map((s) =>
      /pg_advisory_xact_lock/.test(s) ? 'lock' : /lock_timeout/.test(s) ? 'bound' : /^select set_config\('breeze\./.test(s) ? 'context'
        : /^select .* from "c2c_connections"/.test(s) ? 'read' : /^update "c2c_connections"/.test(s) ? 'write' : s.trim());
    const LOCKED_READ = ['begin', 'context', 'bound', 'lock', 'bound', 'read'];
    expect(await kinds()).toEqual([...LOCKED_READ, 'commit']);
    const orgId = (await createOrganization({ partnerId: (await createPartner()).id })).id;
    for (let i = 0; i < 3; i += 1) await c2cRow(orgId, { clientSecret: `plain-${i}` });
    expect(await kinds()).toEqual([
      ...LOCKED_READ, 'write', 'write', 'commit', ...LOCKED_READ, 'write', 'commit', ...LOCKED_READ, 'commit']);
  }, 60_000);
});

describe('C2C backfill beside live traffic', () => {
  const FIRST = '00000000-0000-4000-8000-000000000001';
  const SECOND = '00000000-0000-4000-8000-000000000002';

  /** Backends stopped at a row another transaction holds: here, the backfill's. */
  const waitingForARow = () => admin`SELECT pid FROM pg_locks WHERE NOT granted AND locktype = 'transactionid'`;

  /** A backfill in batches of one that has finished FIRST and is stopped at SECOND by a request. */
  async function backfillStoppedInItsSecondBatch() {
    const org = await createOrganization({ partnerId: (await createPartner()).id });
    await c2cRow(org.id, { id: FIRST, clientSecret: 'first-plain' });
    await c2cRow(org.id, { id: SECOND, clientSecret: 'second-plain' });
    const request = await otherProcess();
    await request.sql`UPDATE c2c_connections SET display_name = 'held' WHERE id = ${SECOND}`;
    const backfill = backfillC2cConnectionSecrets(1);
    backfill.catch(() => {}); // Each test awaits the outcome itself.
    await until('the backfill to wait for the second row', async () => (await waitingForARow()).length > 0)
      .catch(async (err) => { await request.rollback(); throw err; });
    return { request, backfill };
  }

  it('a refresh of a row in a finished batch does not wait for the batch in progress', async () => {
    const { request, backfill } = await backfillStoppedInItsSecondBatch();
    const refreshed = encryptSecret('fresh-token')!;
    try {
      await system(async () => {
        await db.execute(sql`SELECT set_config('lock_timeout', '2000ms', true)`);
        await db.update(c2cConnections).set({ accessToken: refreshed }).where(eq(c2cConnections.id, FIRST));
      });
      expect(await waitingForARow()).toHaveLength(1); // The second batch is still in progress.
    } finally { await request.commit(); }
    expect(await backfill).toEqual({ scanned: 2, updated: 2 });
    expect(await readC2c(FIRST)).toMatchObject({ accessToken: refreshed, clientSecret: expect.stringMatching(/^enc:/) });
    expect((await readC2c(SECOND)).clientSecret).toMatch(/^enc:/);
  }, 60_000);

  it('a process that dies between batches leaves the finished ones, and the next boot does the rest', async () => {
    const { request, backfill } = await backfillStoppedInItsSecondBatch();
    try {
      const [dying] = await waitingForARow();
      await admin`SELECT pg_terminate_backend(${dying!.pid})`;
      await expect(backfill).rejects.toThrow();
    } finally { await request.commit(); }
    expect((await readC2c(FIRST)).clientSecret).toMatch(/^enc:/);
    expect((await readC2c(SECOND)).clientSecret).toBe('second-plain');
    expect(await backfillC2cConnectionSecrets(1)).toEqual({ scanned: 1, updated: 1 });
    expect((await readC2c(SECOND)).clientSecret).toMatch(/^enc:/);
  }, 60_000);

  it('a token refresh that commits while the backfill is running is kept', async () => {
    const org = await createOrganization({ partnerId: (await createPartner()).id });
    await c2cRow(org.id, { id: FIRST, clientSecret: 'first-plain' });
    await c2cRow(org.id, { id: SECOND, clientSecret: 'second-plain', accessToken: 'stale-token' });
    // A request holding the first row stops the backfill there, before it reaches the second.
    const request = await otherProcess();
    await request.sql`UPDATE c2c_connections SET display_name = 'held' WHERE id = ${FIRST}`;
    const backfill = backfillC2cConnectionSecrets();
    await until('the backfill to wait for the first row', async () => (await waitingForARow()).length > 0);

    const refreshed = encryptSecret('fresh-token')!;
    const expires = new Date('2030-01-02T03:04:05.000Z');
    await system(() => db.update(c2cConnections)
      .set({ accessToken: refreshed, tokenExpiresAt: expires }).where(eq(c2cConnections.id, SECOND)));
    await request.commit();

    expect(await backfill).toEqual({ scanned: 2, updated: 2 });
    const second = await readC2c(SECOND);
    expect(second.accessToken).toBe(refreshed);
    expect(second.tokenExpiresAt?.toISOString()).toBe(expires.toISOString());
    expect(second.clientSecret).toMatch(/^enc:/);
    expect((await readC2c(FIRST)).displayName).toBe('held');
  }, 60_000);

  /** Run the backfill. One still selecting after `ms` never ends by itself: kill its batches until it rejects. */
  async function boundedBackfill(batchSize: number, ms = 5_000) {
    let settled = false;
    let killing: Promise<void> | undefined;
    const timer = setTimeout(() => {
      killing = until('the endless backfill to stop', async () => {
        if (!settled) await terminateHolders(bootSeedLockKeyText('c2c-secrets-backfill'));
        return settled;
      });
      killing.catch(() => {}); // Awaited below.
    }, ms);
    try { return await backfillC2cConnectionSecrets(batchSize); } finally {
      settled = true;
      clearTimeout(timer);
      await killing;
    }
  }

  it('values the backfill leaves alone do not keep it selecting forever', async () => {
    const org = await createOrganization({ partnerId: (await createPartner()).id });
    await c2cRow(org.id, { id: FIRST, clientSecret: 'enc:v3:k1:already-sealed', refreshToken: '' });
    await c2cRow(org.id, { id: SECOND, clientSecret: 'plain' });
    expect(await boundedBackfill(1)).toEqual({ scanned: 1, updated: 1 });
    expect((await readC2c(FIRST)).clientSecret).toBe('enc:v3:k1:already-sealed');
    expect((await readC2c(FIRST)).refreshToken).toBe('');
  }, 30_000);

  it('a row that cannot be encrypted is logged once and passed over', async () => {
    const org = await createOrganization({ partnerId: (await createPartner()).id });
    await c2cRow(org.id, { id: FIRST, clientSecret: 'plain-1' });
    await c2cRow(org.id, { id: SECOND, clientSecret: 'plain-2' });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('APP_ENCRYPTION_KEY_ID', 'not a valid id!');
    expect(await boundedBackfill(1)).toEqual({ scanned: 2, updated: 0 });
    expect(error.mock.calls.filter(([m]) => String(m).includes('Failed to encrypt secrets'))).toHaveLength(2);
    vi.unstubAllEnvs();
    expect((await readC2c(FIRST)).clientSecret).toBe('plain-1');
  }, 30_000);
});
