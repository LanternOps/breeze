import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// #12843: the deploy -> promote window in BINARY_SOURCE=local mode.
//
// A deploy overwrites the binaries volume in place (binaries-init is a plain
// `cp -r`), so the volume only ever holds the newest build. Under
// AGENT_AUTO_PROMOTE=false the promoted agent_versions row stays on the
// previous release until someone promotes, and install.ps1 pins its download to
// the promoted version (`?version=`, #5159/#10329). Before the fix the route had
// nothing but the new build and 409'd every new Windows install for the whole
// canary soak.
//
// This replays that sequence against a fake bucket that snapshots the BYTES at
// upload time (not a path), so a later deploy overwriting the volume cannot
// make an old object look current: boot on N, redeploy the same volume dirs
// with N+1, then ask for N.

const bucket = vi.hoisted(() => ({
  objects: new Map<string, Buffer>(),
  reads: [] as string[],
}));

vi.mock('./s3Storage', () => {
  const notFound = () => Object.assign(new Error('NotFound'), { name: 'NotFound' });
  return {
    isS3Configured: () => true,
    isS3NotFound: (err: unknown) => (err as { name?: string })?.name === 'NotFound',
    syncDirectory: async (dir: string, prefix: string) => {
      let uploaded = 0;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        bucket.objects.set(`${prefix}/${entry.name}`, readFileSync(join(dir, entry.name)));
        uploaded++;
      }
      return { uploaded, skipped: 0, errors: [], failedKeys: [] };
    },
    getPresignedUrl: async (key: string) => {
      bucket.reads.push(key);
      if (!bucket.objects.has(key)) throw notFound();
      return `https://bucket.test/${key}`;
    },
    getObjectStream: async (key: string) => {
      bucket.reads.push(key);
      const bytes = bucket.objects.get(key);
      if (!bytes) return { body: null, contentLength: null };
      return { body: Readable.from(bytes), contentLength: bytes.length };
    },
  };
});

// The server-only boot path only reads agent_versions, best-effort.
vi.mock('../db', () => ({
  db: {
    select: () => {
      throw new Error('no database in this test');
    },
  },
  withSystemDbAccessContext: async (fn: () => Promise<unknown>) => fn(),
  assertOutsideHeldDbContext: () => {},
}));
vi.mock('./sentry', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('./manifestSigning', () => ({
  ensureActiveSigningKey: vi.fn(),
  signManifest: vi.fn(),
}));
vi.mock('./index', () => ({ getRedis: vi.fn(() => ({})) }));
vi.mock('./rate-limit', () => ({
  rateLimiter: vi.fn(async () => ({ allowed: true, remaining: 99, resetAt: new Date() })),
}));

// Both releases are registered in agent_versions (registration rows outlive a
// deploy; only the bytes did not). 0.128.0 is registered but was never synced
// by a build that kept versioned copies.
const REGISTERED = new Set(['0.128.0', '0.129.0', '0.130.0']);
vi.mock('./promotedAgentVersion', () => ({
  getPromotedComponentVersion: vi.fn(async () => '0.129.0'),
  getRegisteredComponentVersion: vi.fn(
    async (_component: string, _os: string, _arch: string, version: string) =>
      REGISTERED.has(version) ? version : null,
  ),
}));

import { syncBinaries } from './binarySync';
import { downloadRoutes } from '../routes/agents/download';

const PREVIOUS = '0.129.0'; // promoted
const DEPLOYED = '0.130.0'; // on the volume after the deploy

const AGENT_FILES = [
  'breeze-agent-windows-amd64.exe',
  'breeze-agent-linux-amd64',
  'breeze-watchdog-windows-amd64.exe',
  'breeze-backup-windows-amd64.exe',
  'breeze-user-helper-windows-amd64.exe',
];

const ENV_KEYS = [
  'BINARY_SOURCE',
  'BINARY_VERSION',
  'BREEZE_VERSION',
  'BREEZE_BINARIES_VERSION',
  'BINARY_VERSION_FILE',
  'AGENT_BINARY_DIR',
  'VIEWER_BINARY_DIR',
  'HELPER_BINARY_DIR',
] as const;

const bytesFor = (version: string, file: string) => Buffer.from(`${file} built for ${version}`);

/** What binaries-init does on a deploy: overwrite the same files in place. */
function deployVolume(root: string, version: string) {
  const agentDir = join(root, 'agent');
  const viewerDir = join(root, 'viewer');
  const helperDir = join(root, 'helper');
  for (const dir of [agentDir, viewerDir, helperDir]) mkdirSync(dir, { recursive: true });
  for (const file of AGENT_FILES) writeFileSync(join(agentDir, file), bytesFor(version, file));
  writeFileSync(join(root, 'VERSION'), version);

  process.env.BINARY_SOURCE = 'local';
  // Server-only pairing keeps syncBinaries() on the path that writes no
  // agent_versions rows, so the test needs no database. The S3 mirror it runs
  // is the same one every local-mode boot runs.
  process.env.BREEZE_BINARIES_VERSION = version;
  delete process.env.BINARY_VERSION;
  process.env.BREEZE_VERSION = version;
  process.env.BINARY_VERSION_FILE = join(root, 'VERSION');
  process.env.AGENT_BINARY_DIR = agentDir;
  process.env.VIEWER_BINARY_DIR = viewerDir;
  process.env.HELPER_BINARY_DIR = helperDir;
}

/** Resolve a download response to the bytes the caller ends up with. */
async function bytesServed(res: Response): Promise<Buffer> {
  if (res.status === 302) {
    const location = res.headers.get('location') ?? '';
    expect(location.startsWith('https://bucket.test/')).toBe(true);
    const object = bucket.objects.get(location.slice('https://bucket.test/'.length));
    expect(object, `redirect target ${location} is not an object in the bucket`).toBeDefined();
    return object!;
  }
  expect(res.status).toBe(200);
  return Buffer.from(await res.arrayBuffer());
}

describe('#12843 install during the deploy -> promote window (local mode)', () => {
  const savedEnv: Record<string, string | undefined> = {};
  let root: string;

  beforeAll(async () => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    root = mkdtempSync(join(tmpdir(), 'breeze-12843-'));
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    // Boot on the release that is (and stays) promoted...
    deployVolume(root, PREVIOUS);
    await syncBinaries();
    // ...then the next deploy replaces the volume with N+1. No promote.
    deployVolume(root, DEPLOYED);
    await syncBinaries();
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    bucket.reads.length = 0;
  });

  it('the volume now holds only the deployed build', () => {
    const onDisk = readFileSync(join(root, 'agent', 'breeze-agent-windows-amd64.exe'));
    expect(onDisk.equals(bytesFor(DEPLOYED, 'breeze-agent-windows-amd64.exe'))).toBe(true);
  });

  it('serves the PROMOTED build to install.ps1, which pins ?version= to it', async () => {
    // install.ps1: GET /agent-versions/latest -> 0.129.0, then this request.
    const res = await downloadRoutes.request(`/download/windows/amd64?version=${PREVIOUS}`);
    expect(res.status).not.toBe(409);
    const served = await bytesServed(res);
    expect(served.equals(bytesFor(PREVIOUS, 'breeze-agent-windows-amd64.exe'))).toBe(true);
  });

  it.each([
    ['watchdog', '/download/watchdog/windows/amd64', 'breeze-watchdog-windows-amd64.exe'],
    ['backup', '/download/backup/windows/amd64', 'breeze-backup-windows-amd64.exe'],
    ['user-helper', '/download/user-helper/windows/amd64', 'breeze-user-helper-windows-amd64.exe'],
    ['agent (linux)', '/download/linux/amd64', 'breeze-agent-linux-amd64'],
  ])('serves the promoted %s build for a pinned request', async (_label, path, file) => {
    const served = await bytesServed(await downloadRoutes.request(`${path}?version=${PREVIOUS}`));
    expect(served.equals(bytesFor(PREVIOUS, file))).toBe(true);
  });

  it('still serves the deployed build for its own version and for an unpinned request', async () => {
    const file = 'breeze-agent-windows-amd64.exe';
    const pinned = await bytesServed(await downloadRoutes.request(`/download/windows/amd64?version=${DEPLOYED}`));
    expect(pinned.equals(bytesFor(DEPLOYED, file))).toBe(true);
    const unpinned = await bytesServed(await downloadRoutes.request('/download/windows/amd64'));
    expect(unpinned.equals(bytesFor(DEPLOYED, file))).toBe(true);
  });

  it('refuses a registered version this server never kept bytes for, rather than substituting', async () => {
    const res = await downloadRoutes.request('/download/windows/amd64?version=0.128.0');
    expect(res.status).toBe(409);
  });

  it('refuses an unregistered version without reading object storage', async () => {
    const res = await downloadRoutes.request('/download/windows/amd64?version=..%2F..%2Fsecret');
    expect(res.status).toBe(409);
    expect(bucket.reads).toEqual([]);
  });
});
