/**
 * #14253 (#13656 W4c): files any API process on a host may need live in a
 * shared directory, opt-in. Two module graphs stand in for two API processes:
 * each has its own PROCESS_INSTANCE_ID, in-process session locks and Redis and
 * DB clients, against the same real Redis, Postgres and filesystem. Object
 * storage is mocked; the mock records the bytes /complete would have sent.
 */
import './setup';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { uploaded } = vi.hoisted(() => ({ uploaded: [] as Array<{ checksum: string; bytes: Buffer }> }));
vi.mock('../../services/s3Storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/s3Storage')>()),
  isS3Configured: () => true,
  uploadBinary: vi.fn(async (file: string, _key: string, checksum: string) => {
    const { readFile: read } = await import('node:fs/promises');
    uploaded.push({ checksum, bytes: await read(file) });
  }),
  deleteBinary: vi.fn(async () => undefined),
}));
// Where a writer "stalls": a hook runs before the real call, in every module graph.
const fsHooks = vi.hoisted(() => ({
  mkdir: undefined as undefined | (() => Promise<void>),
  open: undefined as undefined | (() => Promise<void>),
  stat: undefined as undefined | (() => Promise<void>),
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    mkdir: async (...args: Parameters<typeof real.mkdir>) => { await fsHooks.mkdir?.(); return real.mkdir(...args); },
    open: async (...args: Parameters<typeof real.open>) => { await fsHooks.open?.(); return real.open(...args); },
    stat: async (...args: Parameters<typeof real.stat>) => { await fsHooks.stat?.(); return real.stat(...args); },
  };
});
vi.mock('../../services/auditEvents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/auditEvents')>()),
  writeRouteAudit: vi.fn(),
}));

import { getTestDb } from './setup';
import { createDevice, setupTestEnvironment } from './db-utils';
import { softwareCatalog, softwareUploadSessions, softwareVersions } from '../../db/schema';
import { uploadBinary } from '../../services/s3Storage';

const CHUNK = 256 * 1024;
const FILE = Buffer.alloc(CHUNK * 2 + 1000);
for (let i = 0; i < FILE.length; i += 1) FILE[i] = i % 251;
const SHA = createHash('sha256').update(FILE).digest('hex');

const ENV_KEYS = [
  'SOFTWARE_UPLOAD_DIR', 'SOFTWARE_UPLOAD_DIR_SHARED', 'SCREENSHOT_STORAGE_DIR', 'CLAUDE_CONFIG_DIR',
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

async function loadInstance() {
  vi.resetModules();
  // One import at a time (#11483).
  const redis = await import('../../services/redis');
  const database = await import('../../db');
  const uploads = await import('../../routes/softwareUploads');
  const software = await import('../../routes/software');
  const screenshots = await import('../../services/screenshotStorage');
  const cleanup = await import('../../jobs/softwareUploadSessionCleanup');
  const sweeper = await import('../../jobs/aiTranscriptSweeper');
  const lock = await import('../../services/uploadSessionLock');
  const app = new Hono();
  app.route('/api/v1/software', software.softwareRoutes);
  return { app, lock, redis, database, uploads, screenshots, cleanup, sweeper };
}
type Instance = Awaited<ReturnType<typeof loadInstance>>;

let root: string;
let A: Instance;
let B: Instance;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'breeze-shared-'));
  process.env.SCREENSHOT_STORAGE_DIR = path.join(root, 'screenshots');
  A = await loadInstance();
  B = await loadInstance();
});

afterAll(async () => {
  for (const instance of [A, B]) {
    await instance?.redis.closeRedis();
    await instance?.database.closeDb();
  }
  await rm(root, { recursive: true, force: true });
});

function configure(mode: 'default' | 'configured' | 'shared') {
  delete process.env.SOFTWARE_UPLOAD_DIR;
  delete process.env.SOFTWARE_UPLOAD_DIR_SHARED;
  if (mode !== 'default') process.env.SOFTWARE_UPLOAD_DIR = path.join(root, 'uploads');
  if (mode === 'shared') process.env.SOFTWARE_UPLOAD_DIR_SHARED = 'true';
}

beforeEach(() => { uploaded.length = 0; configure('shared'); });
afterEach(() => {
  fsHooks.mkdir = undefined;
  fsHooks.open = undefined;
  fsHooks.stat = undefined;
  // A failed assertion must not leave a request open across the next test's reset.
  for (const release of openGates.splice(0)) release();
  for (const key of ENV_KEYS) {
    if (key === 'SCREENSHOT_STORAGE_DIR') continue;
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});
afterAll(() => {
  if (savedEnv.SCREENSHOT_STORAGE_DIR === undefined) delete process.env.SCREENSHOT_STORAGE_DIR;
  else process.env.SCREENSHOT_STORAGE_DIR = savedEnv.SCREENSHOT_STORAGE_DIR;
});

const runDb = it.runIf(!!process.env.DATABASE_URL && !!process.env.DATABASE_URL_APP);

async function seed() {
  const env = await setupTestEnvironment({ scope: 'organization', sessionWithSecondFactor: true });
  const [catalog] = await getTestDb().insert(softwareCatalog).values({
    orgId: env.organization.id, name: 'Tool', vendor: 'Vendor', category: 'utility',
  }).returning();
  const base = `/api/v1/software/catalog/${catalog!.id}/versions/uploads`;
  const call = (on: Instance, suffix: string, init: RequestInit = {}) => on.app.request(`${base}${suffix}`, {
    ...init,
    headers: { Authorization: `Bearer ${env.token}`, ...(init.headers ?? {}) },
  });
  const create = async (on: Instance) => {
    const res = await call(on, '', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: 'tool.msi', fileSize: FILE.length, chunkSize: CHUNK, version: randomUUID() }),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    return ((await res.json()) as { data: { uploadId: string } }).data.uploadId;
  };
  const put = (on: Instance, id: string, offset: number, body?: BodyInit) => call(on, `/${id}/chunks?offset=${offset}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: body ?? FILE.subarray(offset, offset + CHUNK),
    duplex: 'half',
  } as RequestInit);
  const session = async (id: string) => (await getTestDb().select().from(softwareUploadSessions)
    .where(eq(softwareUploadSessions.id, id)))[0];
  return { env, call, create, put, session };
}

const openGates: Array<() => void> = [];

/** A chunk body that sends its first bytes, then waits for `release()`. */
function gatedChunk(offset: number, source: Buffer = FILE) {
  const chunk = source.subarray(offset, offset + CHUNK);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  openGates.push(release);
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      pulls += 1;
      if (pulls === 1) { controller.enqueue(new Uint8Array(chunk.subarray(0, 1000))); return; }
      await gate;
      controller.enqueue(new Uint8Array(chunk.subarray(1000)));
      controller.close();
    },
  }, { highWaterMark: 0 });
  return { body, release };
}

async function until(probe: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 5_000;
  while (!(await probe())) {
    if (Date.now() > deadline) throw new Error('condition not met in 5 s');
    await new Promise((r) => setTimeout(r, 20));
  }
}
/** Everything on disk that belongs to one upload session. */
const filesOf = async (id: string) => (await readdir(path.join(root, 'uploads'), { recursive: true }).catch(() => [] as string[]))
  .filter((name) => name.startsWith(`session-${id}`));
const storedSizes = async (id: string) => Promise.all((await filesOf(id))
  .map(async (name) => readFile(path.join(root, 'uploads', name)).then((b) => b.length, () => null)));
/** What the lock's TTL does to a holder that has stalled for too long. */
const expireLock = (id: string) => A.redis.getRedis()!.del(A.lock.uploadLockKey(id));
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function lockCommands(run: () => Promise<void>): Promise<string[]> {
  const probe = A.redis.getRedis()!.duplicate({ commandTimeout: 5000 });
  const monitor = await probe.monitor();
  const seen: string[] = [];
  monitor.on('monitor', (_time: string, args: string[]) => {
    if (args.some((a) => a.includes('upload-lock'))) seen.push(args[0]!.toLowerCase());
  });
  try {
    await run();
    await pause(100);
  } finally {
    monitor.disconnect();
    probe.disconnect();
  }
  return seen;
}

describe('chunked uploads across two API processes (#14253)', () => {
  runDb('with the upload directory configured, chunks accepted by two module graphs append to one file and /complete verifies', async () => {
    const { call, create, put } = await seed();
    const id = await create(A);
    for (const [on, offset] of [[A, 0], [B, CHUNK], [A, CHUNK * 2]] as const) {
      const res = await put(on, id, offset);
      expect(res.status, await res.clone().text()).toBe(200);
    }
    const done = await call(B, `/${id}/complete`, { method: 'POST' });
    expect(done.status, await done.clone().text()).toBe(201);
    expect(uploaded).toEqual([{ checksum: SHA, bytes: FILE }]);
  });

  runDb('the upload-instance check is skipped only when the directory is declared shared', async () => {
    const { create, put, call } = await seed();
    configure('configured');
    const id = await create(A);
    for (const res of [await put(B, id, 0), await call(B, `/${id}/complete`, { method: 'POST' })]) {
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toBe('upload_instance_mismatch');
    }
    // A session started in the other mode is refused, retryably (#14327 item 2).
    configure('shared');
    const crossMode = await put(B, id, 0);
    expect(crossMode.status).toBe(503);
    expect(((await crossMode.json()) as { error: string }).error).toBe('upload_mode_mismatch');
    const sharedId = await create(A);
    expect((await put(B, sharedId, 0)).status).toBe(200);
  });

  runDb('two processes appending the same chunk offset at once write it once and the file verifies', async () => {
    const { create, put, call, session } = await seed();
    const id = await create(A);
    const first = gatedChunk(0);
    const second = gatedChunk(0);
    const one = put(A, id, 0, first.body);
    await until(async () => (await storedSizes(id)).includes(1000));
    const two = put(B, id, 0, second.body);
    await pause(400);
    second.release();
    await pause(100);
    first.release();
    const results = await Promise.all([one, two]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect((await session(id))!.bytesReceived).toBe(CHUNK);
    expect((await storedSizes(id)).filter((size) => size !== null)).toEqual([CHUNK]);
    for (const offset of [CHUNK, CHUNK * 2]) expect((await put(B, id, offset)).status).toBe(200);
    expect((await call(A, `/${id}/complete`, { method: 'POST' })).status).toBe(201);
    expect(uploaded[0]!.checksum).toBe(SHA);
  });

  runDb('abort during an append on another process leaves no partial file', async () => {
    const { create, put, call, session } = await seed();
    const id = await create(A);
    const gated = gatedChunk(0);
    const append = put(A, id, 0, gated.body);
    await until(async () => (await storedSizes(id)).includes(1000));
    let aborted = false;
    const abort = Promise.resolve(call(B, `/${id}`, { method: 'DELETE' })).then((r) => { aborted = true; return r; });
    await pause(500);
    expect(aborted, 'abort must wait for the append that holds the session').toBe(false);
    gated.release();
    expect((await append).status).toBe(200);
    expect((await abort).status).toBe(200);
    expect(await filesOf(id)).toEqual([]);
    expect(await session(id)).toBeUndefined();
  });

  runDb('a lock-acquire Redis error with the directory shared fails retryably and writes nothing', async () => {
    const { create, put, session } = await seed();
    const id = await create(A);
    const redis = A.redis.getRedis()!;
    const [, previous] = (await redis.config('GET', 'maxmemory')) as [string, string];
    // Writes are refused (OOM) while reads, which authentication needs, work.
    expect(((await redis.config('GET', 'maxmemory-policy')) as string[])[1]).toBe('noeviction');
    await redis.config('SET', 'maxmemory', '1');
    let res: Response;
    try {
      res = await put(A, id, 0);
    } finally {
      await redis.config('SET', 'maxmemory', previous);
    }
    expect(res.status, await res.clone().text()).toBe(503);
    expect(res.headers.get('Retry-After')).toBeTruthy();
    expect(((await res.json()) as { error: string }).error).toBe('upload_lock_unavailable');
    expect(await filesOf(id)).toEqual([]);
    expect((await session(id))!.bytesReceived).toBe(0);
  });

  runDb('one process, default config: the paths are unchanged and no lock command is issued', async () => {
    const { create, put, call, session } = await seed();
    for (const mode of ['default', 'configured'] as const) {
      configure(mode);
      const commands = await lockCommands(async () => {
        const id = await create(A);
        expect((await session(id))!.tempPath).toBe(path.join(
          mode === 'default' ? path.join(tmpdir(), 'breeze-uploads') : path.join(root, 'uploads'),
          `session-${id}.part`,
        ));
        // The creating process's id, as on main (#14327 marks only shared sessions).
        expect((await session(id))!.ownerInstanceId).toBe(A.uploads.PROCESS_INSTANCE_ID);
        for (const offset of [0, CHUNK, CHUNK * 2]) expect((await put(A, id, offset)).status).toBe(200);
        expect((await call(A, `/${id}/complete`, { method: 'POST' })).status).toBe(201);
      });
      expect(commands).toEqual([]);
    }
  });

  runDb('a shared chunk takes and releases exactly one lock', async () => {
    const { create, put } = await seed();
    const id = await create(A);
    const commands = await lockCommands(async () => { expect((await put(A, id, 0)).status).toBe(200); });
    // SET NX, the release script, and the GET/DEL MONITOR reports from inside it.
    expect(commands).toEqual(['set', 'eval', 'get', 'del']);
  });
});

describe('the upload session lock (#14253)', () => {
  const quick = { ttlMs: 600, renewMs: 100, waitMs: 0, pollMs: 20 };
  const lockModule = () => import('../../services/uploadSessionLock');

  it('keeps the lock for a write longer than its TTL, and refuses a second holder meanwhile', async () => {
    const { withUploadSessionRedisLock } = await lockModule();
    const id = randomUUID();
    await withUploadSessionRedisLock(id, async (lost) => {
      await pause(1_500);
      expect(lost.aborted).toBe(false);
      await expect(B.lock.withUploadSessionRedisLock(id, async () => 'ran', quick))
        .rejects.toMatchObject({ reason: 'busy' });
    }, quick);
    await expect(B.lock.withUploadSessionRedisLock(id, async () => 'ran', quick)).resolves.toBe('ran');
  });

  it('releases only its own token', async () => {
    const { withUploadSessionRedisLock, uploadLockKey } = await lockModule();
    const id = randomUUID();
    const redis = A.redis.getRedis()!;
    await withUploadSessionRedisLock(id, async () => { await redis.set(uploadLockKey(id), 'the-next-holder'); }, quick);
    expect(await redis.get(uploadLockKey(id))).toBe('the-next-holder');
  });

  it('aborts the holder once another token owns the key', async () => {
    const { withUploadSessionRedisLock, uploadLockKey } = await lockModule();
    const id = randomUUID();
    await withUploadSessionRedisLock(id, async (lost) => {
      await A.redis.getRedis()!.set(uploadLockKey(id), 'someone-else');
      await until(() => lost.aborted);
    }, quick);
  });

  it('gives up with `busy` after its bounded wait', async () => {
    const { withUploadSessionRedisLock, uploadLockKey } = await lockModule();
    const id = randomUUID();
    await A.redis.getRedis()!.set(uploadLockKey(id), 'held', 'PX', 5_000);
    const started = Date.now();
    await expect(withUploadSessionRedisLock(id, async () => 'ran', { ...quick, waitMs: 200 }))
      .rejects.toMatchObject({ reason: 'busy' });
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe('a lock holder that stalls past its lease (#14253)', () => {
  const OTHER = Buffer.alloc(FILE.length, 0xee);
  const OFFSETS = [0, CHUNK, CHUNK * 2];
  type Seeded = Awaited<ReturnType<typeof seed>>;

  async function finishAndVerify({ put, call }: Seeded, id: string, offsets: number[]) {
    for (const offset of offsets) {
      const res = await put(B, id, offset);
      expect(res.status, await res.clone().text()).toBe(200);
    }
    const done = await call(B, `/${id}/complete`, { method: 'POST' });
    expect(done.status, await done.clone().text()).toBe(201);
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]!.checksum).toBe(SHA);
    expect(uploaded[0]!.bytes.equals(FILE)).toBe(true);
    expect(await filesOf(id)).toEqual([]);
  }

  runDb('a stalled holder whose counter update commits late does not lose its chunk to the successor', async () => {
    const seeded = await seed();
    const id = await seeded.create(A);
    const db = getTestDb();
    // Parks the transaction that advances the counter between its UPDATE and its COMMIT.
    await db.execute(sql`CREATE FUNCTION park_upload_advance() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN PERFORM pg_advisory_xact_lock_shared(14253); RETURN NULL; END $$`);
    await db.execute(sql`CREATE TRIGGER park_upload_advance AFTER UPDATE ON software_upload_sessions FOR EACH ROW
      WHEN (OLD.bytes_received IS DISTINCT FROM NEW.bytes_received) EXECUTE FUNCTION park_upload_advance()`);
    const parked = async () => Number((await db.execute(sql`SELECT count(*) AS n FROM pg_locks
      WHERE locktype = 'advisory' AND objid = 14253 AND NOT granted`) as unknown as Array<{ n: string }>)[0]!.n) > 0;
    try {
      let unpark!: () => void;
      const gate = new Promise<void>((resolve) => { unpark = resolve; });
      let holding!: () => void;
      const held = new Promise<void>((resolve) => { holding = resolve; });
      const parking = db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(14253)`);
        holding();
        await gate;
      });
      await held;
      const stalled = seeded.put(A, id, 0);
      try {
        await until(parked);
        await expireLock(id);
        const successor = seeded.put(B, id, 0);
        await pause(400);
        unpark();
        expect((await stalled).status).toBe(200);
        await successor;
      } finally {
        unpark();
        await parking;
      }
    } finally {
      await db.execute(sql`DROP TRIGGER park_upload_advance ON software_upload_sessions`);
      await db.execute(sql`DROP FUNCTION park_upload_advance()`);
    }
    expect((await seeded.session(id))!.bytesReceived).toBe(CHUNK);
    await finishAndVerify(seeded, id, OFFSETS.slice(1));
  });

  runDb('a stalled holder that resumes after the successor stored the chunk changes nothing', async () => {
    const seeded = await seed();
    const id = await seeded.create(A);
    const stale = gatedChunk(0, OTHER);
    const stalled = seeded.put(A, id, 0, stale.body);
    await until(async () => (await storedSizes(id)).includes(1000));
    await expireLock(id);
    expect((await seeded.put(B, id, 0)).status).toBe(200);
    stale.release();
    expect((await stalled).status).not.toBe(200);
    await finishAndVerify(seeded, id, OFFSETS.slice(1));
  });

  runDb('a stale payload finishing first is not stored while a successor is writing the same offset', async () => {
    const seeded = await seed();
    const id = await seeded.create(A);
    const stale = gatedChunk(0, OTHER);
    const stalled = seeded.put(A, id, 0, stale.body);
    await until(async () => (await storedSizes(id)).includes(1000));
    await expireLock(id);
    const current = gatedChunk(0);
    const successor = seeded.put(B, id, 0, current.body);
    await until(async () => await A.redis.getRedis()!.exists(A.lock.uploadLockKey(id)) === 1);
    await pause(200);
    stale.release();
    const late = await stalled;
    expect(late.status, 'the client must retry, not give up').toBe(503);
    expect(late.headers.get('Retry-After')).toBeTruthy();
    current.release();
    expect((await successor).status).toBe(200);
    await finishAndVerify(seeded, id, OFFSETS.slice(1));
  });

  runDb('a write arriving during /complete leaves the stored bytes equal to the recorded checksum', async () => {
    const seeded = await seed();
    const id = await seeded.create(A);
    const stale = gatedChunk(0, OTHER);
    const stalled = seeded.put(A, id, 0, stale.body);
    await until(async () => (await storedSizes(id)).includes(1000));
    await expireLock(id);
    // The object upload reads the file only after the late write has landed.
    vi.mocked(uploadBinary).mockImplementationOnce(async (file, _key, checksum) => {
      stale.release();
      await pause(400);
      uploaded.push({ checksum: checksum!, bytes: await readFile(file) });
    });
    await finishAndVerify(seeded, id, OFFSETS);
    expect((await stalled).status).not.toBe(200);
    expect((await getTestDb().select().from(softwareVersions)).map((v) => v.checksum)).toEqual([SHA]);
  });

  runDb.each(['abort', 'reaper'] as const)('%s, then a late write, leaves nothing on disk', async (how) => {
    const seeded = await seed();
    const id = await seeded.create(A);
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    let reached!: () => void;
    const stalledAt = new Promise<void>((resolve) => { reached = resolve; });
    fsHooks.mkdir = async () => { fsHooks.mkdir = undefined; reached(); await gate; };
    const stalled = seeded.put(A, id, 0);
    await stalledAt;
    await expireLock(id);
    if (how === 'abort') {
      expect((await seeded.call(B, `/${id}`, { method: 'DELETE' })).status).toBe(200);
    } else {
      await getTestDb().execute(sql`UPDATE software_upload_sessions SET last_activity_at = now() - interval '3 days' WHERE id = ${id}`);
      expect(await B.cleanup.runSoftwareUploadSessionCleanup()).toMatchObject({ deletedCount: 1 });
    }
    resume();
    const late = await stalled;
    expect(await filesOf(id)).toEqual([]);
    expect(late.status).toBe(404);
    expect(await seeded.session(id)).toBeUndefined();
  });

  runDb('an abort cannot delete a session that /complete is publishing', async () => {
    const seeded = await seed();
    const id = await seeded.create(A);
    for (const offset of OFFSETS) expect((await seeded.put(A, id, offset)).status).toBe(200);
    let abort!: Promise<Response>;
    vi.mocked(uploadBinary).mockImplementationOnce(async (file, _key, checksum) => {
      await expireLock(id);
      abort = Promise.resolve(seeded.call(B, `/${id}`, { method: 'DELETE' }));
      await pause(400);
      uploaded.push({ checksum: checksum!, bytes: await readFile(file) });
    });
    expect((await seeded.call(A, `/${id}/complete`, { method: 'POST' })).status).toBe(201);
    expect((await abort).status).toBe(404);
    expect(uploaded).toEqual([{ checksum: SHA, bytes: FILE }]);
    expect(await filesOf(id)).toEqual([]);
  });

  runDb.each([['missing', (f: string) => rm(f)], ['short', (f: string) => truncate(f, 10)]] as const)(
    'a %s chunk file restarts the upload instead of publishing it', async (_how, damage) => {
      const seeded = await seed();
      const id = await seeded.create(A);
      for (const offset of OFFSETS) expect((await seeded.put(A, id, offset)).status).toBe(200);
      const first = (await filesOf(id)).find((name) => path.basename(name).startsWith('chunk-0-'))!;
      await damage(path.join(root, 'uploads', first));
      const res = await seeded.call(B, `/${id}/complete`, { method: 'POST' });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ bytesReceived: 0 });
      expect(uploaded).toEqual([]);
      await finishAndVerify(seeded, id, OFFSETS);
    });

  runDb('a chunk whose predecessor is gone resets the session before it is written', async () => {
    const seeded = await seed();
    const id = await seeded.create(A);
    expect((await seeded.put(A, id, 0)).status).toBe(200);
    await rm(path.join(root, 'uploads', `session-${id}.part.d`), { recursive: true });
    const res = await seeded.put(B, id, CHUNK);
    expect([res.status, await res.json()]).toMatchObject([409, { bytesReceived: 0 }]);
    await finishAndVerify(seeded, id, OFFSETS);
  });

  runDb('a stale holder cannot reset a session its successor has restarted', async () => {
    const seeded = await seed();
    const id = await seeded.create(A);
    expect((await seeded.put(A, id, 0)).status).toBe(200);
    await rm(path.join(root, 'uploads', `session-${id}.part.d`), { recursive: true });
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    openGates.push(resume);
    let reached!: () => void;
    const stalledAt = new Promise<void>((resolve) => { reached = resolve; });
    fsHooks.stat = async () => { fsHooks.stat = undefined; reached(); await gate; };
    const stalled = seeded.put(A, id, CHUNK);
    await stalledAt;
    await expireLock(id);
    expect((await seeded.put(B, id, CHUNK)).status).toBe(409);
    expect((await seeded.put(B, id, 0)).status).toBe(200);
    resume();
    expect((await stalled).status).toBe(409);
    expect((await seeded.session(id))!.bytesReceived).toBe(CHUNK);
    await finishAndVerify(seeded, id, OFFSETS.slice(1));
  });

  runDb('refuses a chunk that is neither the minimum size nor the last, and stores nothing', async () => {
    const seeded = await seed();
    const id = await seeded.create(A);
    expect((await seeded.put(A, id, 0, new Uint8Array(10))).status).toBe(400);
    expect((await seeded.put(A, id, 0, new Uint8Array(CHUNK + 1))).status).toBe(413);
    expect((await storedSizes(id)).filter((size) => size !== null)).toEqual([]);
    expect((await seeded.session(id))!.bytesReceived).toBe(0);
  });

  runDb('an empty chunk after the last one is refused and the upload still completes', async () => {
    const seeded = await seed();
    const id = await seeded.create(A);
    for (const offset of OFFSETS) expect((await seeded.put(A, id, offset)).status).toBe(200);
    const empty = new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } });
    expect((await seeded.put(A, id, FILE.length, empty)).status).toBe(400);
    await finishAndVerify(seeded, id, []);
  });
});

describe('lock identity, stream errors and wait bounds (#14253)', () => {
  runDb('a mixed-case session id takes the same lock as the lower-case one, across and within processes', async () => {
    const { create, call, put } = await seed();
    const settled = async (p: Promise<Response>) => Promise.race([p.then(() => true), pause(500).then(() => false)]);

    const shared = await create(A);
    await A.redis.getRedis()!.set(A.lock.uploadLockKey(shared), 'a-writer', 'PX', 30_000);
    const across = Promise.resolve(call(B, `/${shared.toUpperCase()}`, { method: 'DELETE' }));
    expect(await settled(across), 'must wait for the lower-case holder').toBe(false);
    await expireLock(shared);
    expect((await across).status).toBe(200);

    configure('configured');
    const local = await create(A);
    const gated = gatedChunk(0);
    const append = put(A, local, 0, gated.body);
    await until(async () => (await storedSizes(local)).includes(1000));
    const within = Promise.resolve(call(A, `/${local.toUpperCase()}`, { method: 'DELETE' }));
    expect(await settled(within), 'must wait for the lower-case holder').toBe(false);
    gated.release();
    expect((await append).status).toBe(200);
    expect((await within).status).toBe(200);
  });

  runDb('a client that disconnects while the chunk file is being opened gets no uncaught exception', async () => {
    const { create, put, session } = await seed();
    const id = await create(A);
    let disconnect!: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { disconnect = () => controller.error(new Error('client gone')); },
    });
    fsHooks.open = async () => { fsHooks.open = undefined; disconnect(); await pause(50); };
    const uncaught: unknown[] = [];
    const record = (err: unknown) => { uncaught.push(err); };
    const previous = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', record);
    let res: Response;
    try {
      res = await put(A, id, 0, body);
      await pause(50);
    } finally {
      process.removeListener('uncaughtException', record);
      for (const listener of previous) process.on('uncaughtException', listener);
    }
    expect(uncaught).toEqual([]);
    expect(res.status).toBe(500);
    expect((await storedSizes(id)).filter((size) => size !== null)).toEqual([]);
    expect((await session(id))!.bytesReceived).toBe(0);
  });

  runDb('a request queued behind a writer in its own process answers 503 once the wait budget is spent', async () => {
    const { create, put } = await seed();
    const id = await create(A);
    const gated = gatedChunk(0);
    const append = put(A, id, 0, gated.body);
    await until(async () => (await storedSizes(id)).includes(1000));
    const queued = Promise.resolve(put(A, id, 0));
    await pause(300);
    const real = performance.now.bind(performance);
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => real() + 15_000);
    let answer: Response | undefined;
    try {
      answer = await Promise.race([queued, pause(2_000).then(() => undefined)]);
    } finally {
      clock.mockRestore();
      gated.release();
      await append;
    }
    expect(answer?.status).toBe(503);
    expect(answer?.headers.get('Retry-After')).toBeTruthy();
  });
});

describe('files written by one process, used by another (#14253)', () => {
  runDb('a screenshot written by one process is read by another', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const device = await createDevice({ orgId: env.organization.id, siteId: env.site.id });
    const stored = await A.database.withSystemDbAccessContext(() => A.screenshots.storeScreenshot({
      deviceId: device.id, orgId: env.organization.id, imageBase64: Buffer.from('jpeg').toString('base64'),
      width: 1, height: 1, capturedBy: 'user', reason: 'test',
    }));
    const read = await B.database.withSystemDbAccessContext(
      () => B.screenshots.getScreenshot(stored.id, env.organization.id),
    );
    expect(read?.data.toString()).toBe('jpeg');
  });

  runDb('two upload reapers running at once never fail on ENOENT', async () => {
    const { create, put, session } = await seed();
    const id = await create(A);
    expect((await put(A, id, 0)).status).toBe(200);
    await getTestDb().execute(sql`UPDATE software_upload_sessions SET last_activity_at = now() - interval '3 days' WHERE id = ${id}`);
    const orphan = path.join(root, 'uploads', `session-${randomUUID()}.part`);
    await writeFile(orphan, 'x');
    const old = new Date(Date.now() - 3 * 86_400_000);
    await utimes(orphan, old, old);

    const results = await Promise.all([
      A.cleanup.runSoftwareUploadSessionCleanup(),
      B.cleanup.runSoftwareUploadSessionCleanup(),
    ]);
    expect(results.reduce((n, r) => n + r.deletedCount, 0)).toBe(1);
    expect(await session(id)).toBeUndefined();
    expect(await filesOf(id)).toEqual([]);
    expect(existsSync(orphan)).toBe(false);
  });

  runDb('the reaper and orphan sweep leave a session alone while its lock is held', async () => {
    const { create, put, session } = await seed();
    const id = await create(A);
    expect((await put(A, id, 0)).status).toBe(200);
    await getTestDb().execute(sql`UPDATE software_upload_sessions SET last_activity_at = now() - interval '3 days' WHERE id = ${id}`);
    const orphanId = randomUUID();
    const orphan = path.join(root, 'uploads', `session-${orphanId}.part.d`);
    await mkdir(orphan);
    await writeFile(path.join(orphan, 'x'), 'x');
    const old = new Date(Date.now() - 3 * 86_400_000);
    await utimes(orphan, old, old);
    const redis = A.redis.getRedis()!;
    for (const held of [id, orphanId]) await redis.set(A.lock.uploadLockKey(held), 'a-writer', 'PX', 30_000);

    expect(await B.cleanup.runSoftwareUploadSessionCleanup()).toMatchObject({ deletedCount: 0, orphanFilesRemoved: 0 });
    expect(await session(id)).toBeDefined();
    expect([(await filesOf(id)).length > 0, existsSync(orphan)]).toEqual([true, true]);

    await redis.del(A.lock.uploadLockKey(id), A.lock.uploadLockKey(orphanId));
    expect(await B.cleanup.runSoftwareUploadSessionCleanup()).toMatchObject({ deletedCount: 1, orphanFilesRemoved: 1 });
    expect([(await filesOf(id)).length > 0, existsSync(orphan)]).toEqual([false, false]);
  });

  runDb('two transcript sweepers running at once never fail on ENOENT', async () => {
    const config = path.join(root, 'claude');
    process.env.CLAUDE_CONFIG_DIR = config;
    const projects = path.join(config, 'projects');
    await mkdir(path.join(projects, '-app'), { recursive: true });
    const old = new Date(Date.now() - 3 * 86_400_000);
    for (let i = 0; i < 25; i += 1) {
      const file = path.join(projects, '-app', `${randomUUID()}.jsonl`);
      await writeFile(file, '{}\n');
      await utimes(file, old, old);
    }
    const [one, two] = await Promise.all([A, B].map((instance) => instance.sweeper.sweepOrphanTranscripts({
      projectsDir: projects, graceMs: 3_600_000,
    })));
    expect([one!.failed, two!.failed]).toEqual([0, 0]);
    expect(one!.deleted + two!.deleted).toBeGreaterThanOrEqual(25);
  });
});

describe('follow-ups before the shared directory ships (#14327)', () => {
  const OFFSETS = [0, CHUNK, CHUNK * 2];

  // Item 1: the completion transaction rejects when its connection dies, while
  // its callback is still hashing or uploading the assembled file.
  runDb('a connection killed mid-completion does not remove the file the completion is still uploading', async () => {
    const { create, put, call } = await seed();
    const id = await create(A);
    for (const offset of OFFSETS) expect((await put(A, id, offset)).status).toBe(200);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached!: (at: { file: string; pid: number }) => void;
    const inUpload = new Promise<{ file: string; pid: number }>((resolve) => { reached = resolve; });
    vi.mocked(uploadBinary).mockImplementationOnce(async (file: string, _key: string, checksum?: string) => {
      // Inside the completion's transaction: its connection is the one to kill.
      const [row] = await A.database.db.execute(sql`SELECT pg_backend_pid() AS pid`) as unknown as Array<{ pid: number }>;
      reached({ file, pid: Number(row!.pid) });
      await gate;
      uploaded.push({ checksum: checksum!, bytes: await readFile(file) });
    });
    const completing = Promise.resolve(call(A, `/${id}/complete`, { method: 'POST' }));
    const { file: assembled, pid } = await inUpload;
    expect(path.basename(assembled)).toMatch(/^assembled-/);

    const [killed] = await getTestDb().execute(sql`SELECT pg_terminate_backend(${pid}) AS killed`) as unknown as Array<{ killed: boolean }>;
    expect(killed!.killed).toBe(true);
    await until(async () => ((await getTestDb().execute(sql`SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE pid = ${pid}`)) as unknown as Array<{ n: number }>)[0]!.n === 0);
    // Room for the transaction's rejection to reach the route.
    await pause(300);
    expect(existsSync(assembled), 'the file must stay while the completion uses it').toBe(true);
    release();
    const res = await completing;
    expect(res.status, await res.clone().text()).toBe(500);
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]!.bytes.equals(FILE)).toBe(true);
    // Removed once the completion has settled.
    await until(() => !existsSync(assembled));
  });

  // #14465 review: once the lease is lost, a completion goes on to object
  // storage only while its transaction, and with it the row lock, is alive.
  runDb('a completion that lost both its lease and its transaction stops before the storage upload', async () => {
    const { create, put, call, session } = await seed();
    const id = await create(A);
    for (const offset of OFFSETS) expect((await put(A, id, offset)).status).toBe(200);
    vi.mocked(uploadBinary).mockClear();

    fsHooks.stat = async () => {
      fsHooks.stat = undefined;
      // Inside the completion's transaction, before it hashes and uploads.
      const [row] = await A.database.db.execute(sql`SELECT pg_backend_pid() AS pid`) as unknown as Array<{ pid: number }>;
      await A.redis.getRedis()!.set(A.lock.uploadLockKey(id), 'the-next-holder');
      await getTestDb().execute(sql`SELECT pg_terminate_backend(${Number(row!.pid)})`);
      // One renewal tick (10 s) finds the key taken.
      await pause(10_500);
    };
    const res = await call(A, `/${id}/complete`, { method: 'POST' });

    expect(res.status, await res.clone().text()).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('2');
    expect(((await res.json()) as { error: string }).error).toBe('upload_lock_unavailable');
    expect(vi.mocked(uploadBinary)).not.toHaveBeenCalled();
    expect(uploaded).toHaveLength(0);
    // The claim rolled back with the transaction: a retry can still complete it.
    expect((await session(id))?.bytesReceived).toBe(FILE.length);
    await A.redis.getRedis()!.del(A.lock.uploadLockKey(id));
    const retried = await call(B, `/${id}/complete`, { method: 'POST' });
    expect(retried.status, await retried.clone().text()).toBe(201);
  }, 30_000);

  // Item 2: a session records the mode it was started in.
  runDb('a session started in the shared mode is refused retryably by a process in the default mode', async () => {
    const { create, put, call, session } = await seed();
    const id = await create(A);
    expect((await put(A, id, 0)).status).toBe(200);
    configure('configured');
    for (const res of [await put(A, id, CHUNK), await call(A, `/${id}/complete`, { method: 'POST' })]) {
      expect(res.status, await res.clone().text()).toBe(503);
      expect(res.headers.get('Retry-After')).toBeTruthy();
      expect(((await res.json()) as { error: string }).error).toBe('upload_mode_mismatch');
    }
    expect((await session(id))!.bytesReceived).toBe(CHUNK);
    configure('shared');
    for (const offset of [CHUNK, CHUNK * 2]) expect((await put(B, id, offset)).status).toBe(200);
    expect((await call(B, `/${id}/complete`, { method: 'POST' })).status).toBe(201);
    expect(uploaded[0]!.checksum).toBe(SHA);
  });

  runDb('a session started in the default mode keeps its bytes when a shared process is asked to continue or complete it', async () => {
    const { create, put, call, session } = await seed();
    configure('configured');
    const id = await create(A);
    expect((await put(A, id, 0)).status).toBe(200);
    configure('shared');
    for (const res of [await put(B, id, CHUNK), await call(B, `/${id}/complete`, { method: 'POST' })]) {
      expect(res.status, await res.clone().text()).toBe(503);
      expect(((await res.json()) as { error: string }).error).toBe('upload_mode_mismatch');
    }
    const row = (await session(id))!;
    expect(row.bytesReceived).toBe(CHUNK);
    expect(row.tempPath).toBe(path.join(root, 'uploads', `session-${id}.part`));
    expect((await readFile(row.tempPath)).length).toBe(CHUNK);
    // The process that started it finishes it.
    configure('configured');
    for (const offset of [CHUNK, CHUNK * 2]) expect((await put(A, id, offset)).status).toBe(200);
    expect((await call(A, `/${id}/complete`, { method: 'POST' })).status).toBe(201);
    expect(uploaded[0]!.checksum).toBe(SHA);
  });

  // Item 3: the legacy multipart route stages `<uuid>.upload` files; a killed
  // process leaves them behind, in either mode. No row names them, so a file is
  // removed only once neither its modification nor its status-change time is
  // within the session age limit. `utimes` sets the status-change time to now,
  // so the removal runs on a clock moved 25 hours on.
  const hoursFromNow = (h: number) => new Date(Date.now() + h * 3_600_000);
  async function cleanupAt(instance: Instance, now: Date) {
    vi.useFakeTimers({ toFake: ['Date'], now });
    try {
      return await instance.cleanup.runSoftwareUploadSessionCleanup();
    } finally {
      vi.useRealTimers();
    }
  }

  for (const mode of ['configured', 'shared'] as const) {
    runDb(`the cleanup removes legacy staging files past the session age limit, mode ${mode}`, async () => {
      configure(mode);
      vi.stubEnv('SOFTWARE_UPLOAD_SESSION_MAX_AGE_HOURS', '24');
      const dir = path.join(root, 'uploads');
      await mkdir(dir, { recursive: true });
      const stale = path.join(dir, `${randomUUID()}.upload`);
      const backdated = path.join(dir, `${randomUUID()}.upload`);
      const recent = path.join(dir, `${randomUUID()}.upload`);
      const other = path.join(dir, 'notes.upload.txt');
      const notAFile = path.join(dir, `${randomUUID()}.upload`);
      try {
        for (const file of [stale, backdated, recent, other]) await writeFile(file, 'x');
        await mkdir(notAFile);
        await utimes(backdated, hoursFromNow(-48), hoursFromNow(-48));
        await utimes(recent, hoursFromNow(2), hoursFromNow(2));

        // Now: an old modification time alone is not enough.
        await A.cleanup.runSoftwareUploadSessionCleanup();
        expect(existsSync(backdated)).toBe(true);
        expect(existsSync(stale)).toBe(true);

        const result = await cleanupAt(A, hoursFromNow(25));

        expect(existsSync(stale)).toBe(false);
        expect(existsSync(backdated)).toBe(false);
        expect(existsSync(recent)).toBe(true);
        expect(existsSync(other)).toBe(true);
        expect(existsSync(notAFile)).toBe(true);
        expect(result.orphanFilesRemoved).toBeGreaterThanOrEqual(2);
      } finally {
        vi.unstubAllEnvs();
        for (const entry of [stale, backdated, recent, other, notAFile]) await rm(entry, { recursive: true, force: true });
      }
    });
  }

  runDb('the legacy sweep never follows an upload directory that is a symbolic link', async () => {
    const target = path.join(root, 'elsewhere');
    const link = path.join(root, 'linked-uploads');
    await mkdir(target, { recursive: true });
    await symlink(target, link);
    process.env.SOFTWARE_UPLOAD_DIR = link;
    vi.stubEnv('SOFTWARE_UPLOAD_SESSION_MAX_AGE_HOURS', '24');
    const file = path.join(target, `${randomUUID()}.upload`);
    try {
      await writeFile(file, 'x');

      await cleanupAt(A, hoursFromNow(25));

      expect(existsSync(file)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      await rm(link, { force: true });
      await rm(target, { recursive: true, force: true });
    }
  });
});
