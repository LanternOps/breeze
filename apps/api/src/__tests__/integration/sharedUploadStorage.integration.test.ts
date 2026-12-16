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
import { appendFile, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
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
vi.mock('../../services/auditEvents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/auditEvents')>()),
  writeRouteAudit: vi.fn(),
}));

import { getTestDb } from './setup';
import { createDevice, setupTestEnvironment } from './db-utils';
import { softwareCatalog, softwareUploadSessions, softwareVersions } from '../../db/schema';
import { deleteBinary, uploadBinary } from '../../services/s3Storage';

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
      body: JSON.stringify({ fileName: 'tool.msi', fileSize: FILE.length, chunkSize: CHUNK, version: '1.0.0' }),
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

/** A chunk body that sends its first bytes, then waits for `release()`. */
function gatedChunk(offset: number) {
  const chunk = FILE.subarray(offset, offset + CHUNK);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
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
    expect((await readFile(path.join(root, 'uploads', `session-${id}.part`))).equals(FILE)).toBe(true);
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
    configure('shared');
    expect((await put(B, id, 0)).status).toBe(200);
  });

  runDb('two processes appending the same chunk offset at once write it once and the file verifies', async () => {
    const { create, put, call, session } = await seed();
    const id = await create(A);
    const first = gatedChunk(0);
    const second = gatedChunk(0);
    const one = put(A, id, 0, first.body);
    await until(() => existsSync(path.join(root, 'uploads', `session-${id}.part`)));
    const two = put(B, id, 0, second.body);
    await pause(400);
    second.release();
    await pause(100);
    first.release();
    const results = await Promise.all([one, two]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect((await session(id))!.bytesReceived).toBe(CHUNK);
    expect((await readFile(path.join(root, 'uploads', `session-${id}.part`))).equals(FILE.subarray(0, CHUNK))).toBe(true);
    for (const offset of [CHUNK, CHUNK * 2]) expect((await put(B, id, offset)).status).toBe(200);
    expect((await call(A, `/${id}/complete`, { method: 'POST' })).status).toBe(201);
    expect(uploaded[0]!.checksum).toBe(SHA);
  });

  runDb('abort during an append on another process leaves no partial file', async () => {
    const { create, put, call, session } = await seed();
    const id = await create(A);
    const gated = gatedChunk(0);
    const append = put(A, id, 0, gated.body);
    const file = path.join(root, 'uploads', `session-${id}.part`);
    await until(() => existsSync(file));
    let aborted = false;
    const abort = Promise.resolve(call(B, `/${id}`, { method: 'DELETE' })).then((r) => { aborted = true; return r; });
    await pause(500);
    expect(aborted, 'abort must wait for the append that holds the session').toBe(false);
    gated.release();
    expect((await append).status).toBe(200);
    expect((await abort).status).toBe(200);
    expect(existsSync(file)).toBe(false);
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
    expect(existsSync(path.join(root, 'uploads', `session-${id}.part`))).toBe(false);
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
  const quick = { ttlMs: 600, renewMs: 100, marginMs: 100, waitMs: 0, pollMs: 20 };
  const lockModule = () => import('../../services/uploadSessionLock');

  it('keeps the lock for a write longer than its TTL, and refuses a second holder meanwhile', async () => {
    const { withUploadSessionRedisLock } = await lockModule();
    const id = randomUUID();
    await withUploadSessionRedisLock(id, async (lease) => {
      await pause(1_500);
      expect(lease.isHeld()).toBe(true);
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

  it('reports the lease lost, and aborts, once another token owns the key', async () => {
    const { withUploadSessionRedisLock, uploadLockKey } = await lockModule();
    const id = randomUUID();
    await withUploadSessionRedisLock(id, async (lease) => {
      await A.redis.getRedis()!.set(uploadLockKey(id), 'someone-else');
      await until(() => lease.signal.aborted);
      expect(lease.isHeld()).toBe(false);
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

  runDb('a stray append from a stalled former holder cannot shift the current holder\'s bytes', async () => {
    const { create, put } = await seed();
    const id = await create(A);
    const gated = gatedChunk(0);
    const append = put(A, id, 0, gated.body);
    const file = path.join(root, 'uploads', `session-${id}.part`);
    await until(async () => existsSync(file) && (await readFile(file)).length === 1000);
    // What a write queued before a stall does when the process wakes.
    await appendFile(file, Buffer.alloc(700, 0xee));
    gated.release();
    expect((await append).status).toBe(200);
    expect((await readFile(file)).subarray(0, CHUNK).equals(FILE.subarray(0, CHUNK))).toBe(true);
    // Any tail left past the recorded offset is cut by the next chunk.
    expect((await put(B, id, CHUNK)).status).toBe(200);
    expect((await readFile(file)).equals(FILE.subarray(0, CHUNK * 2))).toBe(true);
  });

  runDb('a chunk whose lease lapsed mid-write stops, and neither rolls back nor advances', async () => {
    const { create, put, session } = await seed();
    const id = await create(A);
    const gated = gatedChunk(0);
    const append = put(A, id, 0, gated.body);
    const file = path.join(root, 'uploads', `session-${id}.part`);
    await until(async () => existsSync(file) && (await readFile(file)).length === 1000);
    // The process stalled past the TTL: by its own clock the key may be gone.
    const real = performance.now.bind(performance);
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => real() + 60_000);
    let res: Response;
    try {
      gated.release();
      res = await append;
    } finally {
      clock.mockRestore();
    }
    expect(res.status).toBe(503);
    // Untouched: the next holder cuts the tail at its own offset.
    expect((await readFile(file)).length).toBe(1000);
    expect((await session(id))!.bytesReceived).toBe(0);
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
    expect(existsSync(path.join(root, 'uploads', `session-${id}.part`))).toBe(false);
    expect(existsSync(orphan)).toBe(false);
  });

  runDb('the reaper and orphan sweep leave a session alone while its lock is held', async () => {
    const { create, put, session } = await seed();
    const id = await create(A);
    expect((await put(A, id, 0)).status).toBe(200);
    await getTestDb().execute(sql`UPDATE software_upload_sessions SET last_activity_at = now() - interval '3 days' WHERE id = ${id}`);
    const orphanId = randomUUID();
    const orphan = path.join(root, 'uploads', `session-${orphanId}.part`);
    await writeFile(orphan, 'x');
    const old = new Date(Date.now() - 3 * 86_400_000);
    await utimes(orphan, old, old);
    const file = path.join(root, 'uploads', `session-${id}.part`);
    const redis = A.redis.getRedis()!;
    for (const held of [id, orphanId]) await redis.set(A.lock.uploadLockKey(held), 'a-writer', 'PX', 30_000);

    expect(await B.cleanup.runSoftwareUploadSessionCleanup()).toMatchObject({ deletedCount: 0, orphanFilesRemoved: 0 });
    expect(await session(id)).toBeDefined();
    expect([existsSync(file), existsSync(orphan)]).toEqual([true, true]);

    await redis.del(A.lock.uploadLockKey(id), A.lock.uploadLockKey(orphanId));
    expect(await B.cleanup.runSoftwareUploadSessionCleanup()).toMatchObject({ deletedCount: 1, orphanFilesRemoved: 1 });
    expect([existsSync(file), existsSync(orphan)]).toEqual([false, false]);
  });

  runDb('a completion whose lease lapsed during the storage upload records no version', async () => {
    const { create, put, call, session } = await seed();
    const id = await create(A);
    for (const offset of [0, CHUNK, CHUNK * 2]) expect((await put(A, id, offset)).status).toBe(200);
    const real = performance.now.bind(performance);
    let stalled: ReturnType<typeof vi.spyOn> | undefined;
    vi.mocked(uploadBinary).mockImplementationOnce(async () => {
      stalled = vi.spyOn(performance, 'now').mockImplementation(() => real() + 60_000);
    });
    let res: Response;
    try {
      res = await call(A, `/${id}/complete`, { method: 'POST' });
    } finally {
      stalled?.mockRestore();
    }
    expect(res.status).toBe(503);
    expect(deleteBinary).toHaveBeenCalledTimes(1);
    expect(await getTestDb().select().from(softwareVersions)).toEqual([]);
    expect(await session(id)).toBeDefined();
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
