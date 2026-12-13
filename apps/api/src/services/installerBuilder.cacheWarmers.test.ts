import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #13938: the regular-MSI cache warmer used to re-download and re-hash the
// whole MSI on every tick (every 270 s), blocking the event loop each time.
// It now re-checks the signed release identity (manifest pair, a few KB) and
// fetches bytes only when that identity changed, the cache is empty, or the
// last attempt failed. These tests pin both halves: no needless byte work,
// and no loosening of what may be served.
const { safeFetchFollowingRedirectsMock, readStreamPaths, hashLog, stall } = vi.hoisted(() => ({
  safeFetchFollowingRedirectsMock: vi.fn((url: string) => globalThis.fetch(url)),
  readStreamPaths: [] as string[],
  hashLog: { sha256Hashes: 0, largestUpdate: 0 },
  // Local reads that never complete: a hung disk or network mount.
  stall: { manifestRead: false, assetRead: false },
}));

vi.mock('./urlSafety', () => ({
  safeFetchFollowingRedirects: safeFetchFollowingRedirectsMock,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const { Readable } = await import('node:stream');
  const createReadStream = ((path: unknown, ...rest: unknown[]) => {
    readStreamPaths.push(String(path));
    if (stall.assetRead) return new Readable({ read() {} });
    return (actual.createReadStream as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof actual.createReadStream;
  return { ...actual, createReadStream, default: { ...actual, createReadStream } };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const readFile = ((path: unknown, ...rest: unknown[]) => {
    if (stall.manifestRead && String(path).endsWith('release-artifact-manifest.json')) {
      return new Promise(() => {});
    }
    return (actual.readFile as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof actual.readFile;
  return { ...actual, readFile, default: { ...actual, readFile } };
});

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  const createHash = ((algorithm: string, options?: unknown) => {
    const hash = actual.createHash(algorithm, options as never);
    if (algorithm !== 'sha256') return hash;
    hashLog.sha256Hashes += 1;
    const update = hash.update.bind(hash) as (...args: unknown[]) => unknown;
    (hash as unknown as { update: unknown }).update = (data: { length: number }, ...rest: unknown[]) => {
      hashLog.largestUpdate = Math.max(hashLog.largestUpdate, data.length);
      update(data, ...rest);
      return hash;
    };
    return hash;
  }) as typeof actual.createHash;
  return { ...actual, createHash, default: { ...actual, createHash } };
});

import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as builder from './installerBuilder';

const {
  fetchRegularMsi,
  startRegularMsiCacheWarmer,
  __stopRegularMsiCacheWarmer,
  __resetRegularMsiCache,
  assertMacosInstallerPkgsReachable,
  fetchVerifiedMacosPkg,
  __resetVerifiedMacosPkgCache,
  __settleMacosPkgWarm,
} = builder;

const TICK_MS = 270_000;

type Signed = { manifest: Buffer; signature: Buffer; publicKey: string };

const keys = generateKeyPairSync('ed25519');
const publicDer = keys.publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
const PUBLIC_KEY = publicDer.subarray(publicDer.length - 32).toString('base64');

function signedManifest(asset: Buffer, opts: { release?: string; entry?: Record<string, unknown> } = {}): Signed {
  const manifest = Buffer.from(JSON.stringify({
    schemaVersion: 1,
    repository: 'lanternops/breeze',
    release: opts.release ?? 'v1.2.3',
    assets: [{
      name: 'breeze-agent.msi',
      sha256: createHash('sha256').update(asset).digest('hex'),
      size: asset.length,
      platformTrust: 'windows-authenticode-required',
      ...opts.entry,
    }],
  }));
  return {
    manifest,
    signature: Buffer.from(sign(null, manifest, keys.privateKey).toString('base64')),
    publicKey: PUBLIC_KEY,
  };
}

/** Waits for the warmer's in-flight tick, including any real file I/O it does. */
async function settleWarm(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  const settle = (builder as { __settleRegularMsiWarm?: () => Promise<void> }).__settleRegularMsiWarm;
  if (settle) {
    await settle();
  } else {
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
  }
}

async function tick(count = 1): Promise<void> {
  for (let i = 0; i < count; i++) {
    await vi.advanceTimersByTimeAsync(TICK_MS);
    await settleWarm();
  }
}

describe('regular MSI cache warmer: GitHub source (#13938)', () => {
  const originalEnv = process.env;
  let release: { version: string; asset: Buffer; signed: Signed; status?: number };
  // Held responses: the answer is fixed when the request is made (so a held
  // manifest is the pair that was current then) but delivered only on release.
  let holds: { manifest: boolean; body: boolean; lateAnswer?: boolean };
  let held: (() => void)[];
  // The signed pair served to the Nth manifest (and Nth signature) lookup,
  // overriding the current release: a lagging replica, or a peek that saw
  // a release the later lookup does not.
  let pairAt: Map<number, Signed>;
  const releaseHeld = () => held.splice(0).forEach((deliver) => deliver());

  const calls = (suffix: string) =>
    safeFetchFollowingRedirectsMock.mock.calls.filter(([url]) => String(url).endsWith(suffix)).length;
  const bodyFetches = () => calls('/breeze-agent.msi');
  const manifestFetches = () => calls('/release-artifact-manifest.json');

  function publish(asset: Buffer, opts: { version?: string; signedFor?: Buffer } = {}) {
    const version = opts.version ?? 'v1.2.3';
    release = { version, asset, signed: signedManifest(opts.signedFor ?? asset, { release: version }) };
  }
  /** A validly signed manifest for the same release that no longer lists the MSI. */
  function publishRemoval() {
    release = {
      version: release.version,
      asset: release.asset,
      signed: signedManifest(Buffer.from('other'), { release: release.version, entry: { name: 'breeze-other.msi' } }),
    };
  }

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      BINARY_SOURCE: 'github',
      BINARY_VERSION: '1.2.3',
      RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: PUBLIC_KEY,
    };
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    safeFetchFollowingRedirectsMock.mockClear();
    __resetRegularMsiCache();
    publish(Buffer.from('msi-v1'));
    holds = { manifest: false, body: false };
    held = [];
    pairAt = new Map();
    let manifestLookups = 0;
    let signatureLookups = 0;
    const answer = (url: string, lookup: number): Response => {
      if (release.status) return new Response('boom', { status: release.status });
      const base = `/download/${release.version}`;
      if (!url.includes(base)) return new Response('not found', { status: 404 });
      const signed = pairAt.get(lookup) ?? release.signed;
      if (url.endsWith('/breeze-agent.msi')) return new Response(new Uint8Array(release.asset));
      if (url.endsWith('/release-artifact-manifest.json')) return new Response(new Uint8Array(signed.manifest));
      if (url.endsWith('/release-artifact-manifest.json.ed25519')) return new Response(new Uint8Array(signed.signature));
      return new Response('not found', { status: 404 });
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const lookup = url.endsWith('/release-artifact-manifest.json') ? manifestLookups++
        : url.endsWith('.ed25519') ? signatureLookups++ : -1;
      const response = answer(url, lookup);
      const hold = url.endsWith('.msi') ? holds.body : holds.manifest;
      if (!hold) return response;
      // lateAnswer: the origin is read when the held response is delivered,
      // so a stalled read sees whatever was published meanwhile.
      const late = holds.lateAnswer;
      return new Promise<Response>((resolve) => held.push(() => resolve(late ? answer(url, lookup) : response)));
    }));
    hashLog.sha256Hashes = 0;
  });

  afterEach(() => {
    releaseHeld();
    __stopRegularMsiCacheWarmer();
    __resetRegularMsiCache();
    process.env = originalEnv;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('ticks with an unchanged release identity fetch and hash the bytes exactly once', async () => {
    startRegularMsiCacheWarmer();
    await settleWarm();
    await expect(fetchRegularMsi()).resolves.toEqual(Buffer.from('msi-v1'));
    expect(bodyFetches()).toBe(1);
    expect(hashLog.sha256Hashes).toBe(1);
    const manifestsAfterBoot = manifestFetches();

    await tick(5);

    // The identity (signed manifest pair) was re-checked on every tick...
    expect(manifestFetches()).toBe(manifestsAfterBoot + 5);
    // ...but the bytes were neither re-downloaded nor re-hashed.
    expect(bodyFetches()).toBe(1);
    expect(hashLog.sha256Hashes).toBe(1);

    // 5 ticks = 22.5 min, far past the 5 min TTL: the entry was kept warm, so
    // a request is a pure cache hit that touches no network at all.
    const before = safeFetchFollowingRedirectsMock.mock.calls.length;
    await expect(fetchRegularMsi()).resolves.toEqual(Buffer.from('msi-v1'));
    expect(safeFetchFollowingRedirectsMock.mock.calls.length).toBe(before);
  });

  it('a new signed digest triggers exactly one more byte fetch, then serves the new bytes', async () => {
    startRegularMsiCacheWarmer();
    await settleWarm();
    expect(bodyFetches()).toBe(1);

    publish(Buffer.from('msi-v1-republished'));
    const hashesBefore = hashLog.sha256Hashes; // publish() hashed the fixture itself
    await tick();
    expect(bodyFetches()).toBe(2);
    expect(hashLog.sha256Hashes).toBe(hashesBefore + 1);
    await expect(fetchRegularMsi()).resolves.toEqual(Buffer.from('msi-v1-republished'));

    await tick(2);
    expect(bodyFetches()).toBe(2);
  });

  it('a different release version is a different identity: the old copy is not reused for it', async () => {
    startRegularMsiCacheWarmer();
    await settleWarm();
    expect(bodyFetches()).toBe(1);

    // Same bytes, same digest, but now published (and pinned) as v1.2.4.
    process.env.BINARY_VERSION = '1.2.4';
    publish(Buffer.from('msi-v1'), { version: 'v1.2.4' });
    await tick();

    expect(bodyFetches()).toBe(2);
    expect(safeFetchFollowingRedirectsMock).toHaveBeenLastCalledWith(
      expect.stringMatching(/\/download\/v1\.2\.4\/breeze-agent\.msi$/),
      expect.anything(),
    );
    // And the new pin is then an ordinary unchanged identity: no more fetches.
    // (An implementation that refetched every tick passes the lines above but
    // not this one; one that ignored the pin fails the lines above.)
    await tick(2);
    expect(bodyFetches()).toBe(2);
  });

  it('a re-check that fails evicts the copy as main did; requests fall back to their own fetch', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    startRegularMsiCacheWarmer();
    await settleWarm();
    expect(bodyFetches()).toBe(1);

    release.status = 500;
    await tick();
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining('background MSI cache warm failed'),
      expect.stringMatching(/500/),
    );
    // The warmer could not confirm the release, so the copy is no longer
    // served: a request makes its own bounded fetch, which fails the same way.
    await expect(fetchRegularMsi()).rejects.toThrow(/500/);

    delete release.status;
    await expect(fetchRegularMsi()).resolves.toEqual(Buffer.from('msi-v1'));
    const bodiesAfterRecovery = bodyFetches();
    await tick();
    expect(bodyFetches()).toBe(bodiesAfterRecovery); // identity unchanged again: no byte refetch
  });

  it('an authenticated removal (signed manifest no longer lists the MSI) stops serving it at once', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    startRegularMsiCacheWarmer();
    await settleWarm();

    publishRemoval();
    await tick();

    await expect(fetchRegularMsi()).rejects.toThrow(/breeze-agent\.msi/);
  });

  it('an observed new digest stops serving the old copy at once, even while the new one downloads', async () => {
    startRegularMsiCacheWarmer();
    await settleWarm();

    publish(Buffer.from('msi-v2'));
    holds.body = true;
    await vi.advanceTimersByTimeAsync(TICK_MS); // the tick sees v2 and starts its download
    await vi.waitFor(() => expect(bodyFetches()).toBe(2));
    const request = fetchRegularMsi();
    let settled = false;
    void request.then(() => { settled = true; }, () => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false); // waits for v2; v1 is not handed out

    releaseHeld();
    await expect(request).resolves.toEqual(Buffer.from('msi-v2'));
  });

  it('a re-check that observed the old pair before a rotation cannot extend it past its own observation time', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    startRegularMsiCacheWarmer();
    await settleWarm(); // v1 cached at t=0, valid until t=300 s

    holds.manifest = true;
    await vi.advanceTimersByTimeAsync(TICK_MS); // t=270 s: re-check asks for the (v1) pair; stalls
    holds.manifest = false;
    publish(Buffer.from('msi-v2')); // rotation while the re-check is stalled
    await vi.advanceTimersByTimeAsync(330_000); // t=600 s
    releaseHeld(); // the stale v1 pair finally arrives and still "matches"
    await settleWarm();

    // Observed at t=270 s, so it could only have extended v1 to t=570 s.
    await expect(fetchRegularMsi()).resolves.toEqual(Buffer.from('msi-v2'));
  });

  it('an older observation never reinstates a copy after a newer request saw the MSI removed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    startRegularMsiCacheWarmer();
    await settleWarm(); // v1 at t=0

    publish(Buffer.from('msi-v2'));
    holds.body = true;
    await vi.advanceTimersByTimeAsync(TICK_MS); // t=270 s: the tick starts downloading v2; stalls
    await vi.waitFor(() => expect(bodyFetches()).toBe(2));
    const attached = fetchRegularMsi(); // a request waits on that download
    void attached.catch(() => {});
    await vi.advanceTimersByTimeAsync(301_000); // t=571 s: everything the tick could publish has expired
    holds.body = false;
    publishRemoval();
    // A newer request observes the removal and is refused.
    await expect(fetchRegularMsi()).rejects.toThrow(/breeze-agent\.msi/);

    releaseHeld(); // the old tick's v2 download completes late
    await settleWarm();

    // Neither the request already waiting on it nor a later one gets v2.
    await expect(attached).rejects.toThrow(/breeze-agent\.msi/);
    await expect(fetchRegularMsi()).rejects.toThrow(/breeze-agent\.msi/);
  });

  it('reversed order: a re-check that began first and read the removal late cannot outlive the newer copy\'s own TTL', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    startRegularMsiCacheWarmer();
    await settleWarm(); // v1 at t=0

    holds.manifest = true;
    holds.lateAnswer = true;
    await vi.advanceTimersByTimeAsync(TICK_MS); // t=270 s: the re-check's lookup stalls
    await vi.advanceTimersByTimeAsync(31_000); // t=301 s: v1 has lapsed
    holds.manifest = false;
    const attached = fetchRegularMsi(); // observes v1 at t=301 s
    await expect(attached).resolves.toEqual(Buffer.from('msi-v1'));
    publishRemoval();
    releaseHeld(); // the re-check that started first now reads the removal
    await settleWarm();

    // The request's own observation at t=301 s vouches for v1 until t=601 s at
    // most (one TTL, as on main), and the warmer's next tick (t=540 s) sees
    // the removal itself. Nothing serves v1 past that bound.
    await vi.advanceTimersByTimeAsync(300_000); // t=601 s
    await settleWarm();
    await expect(fetchRegularMsi()).rejects.toThrow(/breeze-agent\.msi/);
  });

  it('a replacement fetch never waits on an earlier fetch that stalled', async () => {
    holds.body = true;
    const stalled = fetchRegularMsi();
    void stalled.catch(() => {});
    await vi.waitFor(() => expect(bodyFetches()).toBe(1));
    holds.body = false;
    await vi.advanceTimersByTimeAsync(301_000); // the stalled fetch's entry lapses

    await expect(fetchRegularMsi()).resolves.toEqual(Buffer.from('msi-v1'));
  });

  it('a refetch after an observed change must produce the identity it observed; anything else is a failure', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    startRegularMsiCacheWarmer();
    await settleWarm(); // v1 (lookup 0)

    // The tick's re-check (lookup 1) sees a signed v2; every later lookup,
    // including the refetch's own, hits a replica still serving the v1 pair
    // and v1's bytes, which verify against it.
    pairAt.set(1, signedManifest(Buffer.from('msi-v2')));
    holds.body = true;
    await vi.advanceTimersByTimeAsync(TICK_MS);
    await vi.waitFor(() => expect(bodyFetches()).toBe(2));
    const attached = fetchRegularMsi(); // waits on that refetch
    void attached.catch(() => {});
    holds.body = false;
    releaseHeld();

    await expect(attached).rejects.toThrow(/observed/);
    await settleWarm();
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining('background MSI cache warm failed'),
      expect.stringMatching(/observed/),
    );
  });

  it('a failed first warm is retried on the next tick, and the request-path fallback still works meanwhile', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    release.status = 500;
    startRegularMsiCacheWarmer();
    await settleWarm();
    await expect(fetchRegularMsi()).rejects.toThrow(/500/);

    delete release.status;
    // A request before the next tick does its own bounded fetch.
    await expect(fetchRegularMsi()).resolves.toEqual(Buffer.from('msi-v1'));
    expect(bodyFetches()).toBe(1);

    await tick();
    expect(bodyFetches()).toBe(1);
  });

  it('the next tick fetches bytes again when the cache is empty after a failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    release.status = 500;
    startRegularMsiCacheWarmer();
    await settleWarm();
    const manifestsAfterFailure = manifestFetches();

    delete release.status;
    await tick();
    expect(manifestFetches()).toBeGreaterThan(manifestsAfterFailure);
    expect(bodyFetches()).toBe(1);
    const before = safeFetchFollowingRedirectsMock.mock.calls.length;
    await expect(fetchRegularMsi()).resolves.toEqual(Buffer.from('msi-v1'));
    expect(safeFetchFollowingRedirectsMock.mock.calls.length).toBe(before);
  });

  it('bytes that do not match a new signed digest are refused and never cached', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    startRegularMsiCacheWarmer();
    await settleWarm();

    // The manifest now signs a different digest than the bytes served.
    // Same size, different bytes.
    publish(Buffer.from('msi-v2-tampered!'), { signedFor: Buffer.from('msi-v2-authentic') });
    await tick();
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining('background MSI cache warm failed'),
      expect.stringMatching(/digest mismatch/),
    );
    // The tampered bytes are never served, and neither is the copy verified
    // against the previous manifest: the release changed. A request fetches
    // for itself and is refused, as on main.
    await expect(fetchRegularMsi()).rejects.toThrow(/digest mismatch/);
  });
});

describe('regular MSI cache warmer: local source (#13938)', () => {
  const originalEnv = process.env;
  let root: string;
  let binaryDir: string;
  let msiPath: string;

  function stage(asset: Buffer, signedFor: Buffer = asset) {
    writeFileSync(msiPath, asset);
    const signed = signedManifest(signedFor, { entry: { edition: 'hosted' } });
    writeFileSync(join(root, 'release-artifact-manifest.json'), signed.manifest);
    writeFileSync(join(root, 'release-artifact-manifest.json.ed25519'), signed.signature);
  }
  const msiReads = () => readStreamPaths.filter((p) => p === msiPath).length;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'breeze-msi-warmer-'));
    binaryDir = join(root, 'bin');
    mkdirSync(binaryDir, { recursive: true });
    msiPath = join(binaryDir, 'breeze-agent.msi');
    process.env = {
      ...originalEnv,
      BINARY_SOURCE: 'local',
      BINARY_VERSION: '1.2.3',
      BINARY_EDITION: 'hosted',
      AGENT_BINARY_DIR: binaryDir,
      RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: PUBLIC_KEY,
    };
    delete process.env.S3_BUCKET;
    delete process.env.S3_ACCESS_KEY;
    delete process.env.S3_SECRET_KEY;
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    __resetRegularMsiCache();
    readStreamPaths.length = 0;
    hashLog.sha256Hashes = 0;
    hashLog.largestUpdate = 0;
  });

  afterEach(() => {
    stall.manifestRead = false;
    stall.assetRead = false;
    __stopRegularMsiCacheWarmer();
    __resetRegularMsiCache();
    process.env = originalEnv;
    vi.restoreAllMocks();
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });

  it('a manifest read that never completes fails at its deadline', async () => {
    stage(Buffer.from('local-msi'));
    stall.manifestRead = true;
    const outcome = fetchRegularMsi().then(() => 'resolved', (err: Error) => err.message);
    await vi.advanceTimersByTimeAsync(31_000);
    await expect(outcome).resolves.toMatch(/deadline/);
  });

  it('an MSI read that never completes fails at its deadline', async () => {
    stage(Buffer.from('local-msi'));
    stall.assetRead = true;
    const outcome = fetchRegularMsi().then(() => 'resolved', (err: Error) => err.message);
    await vi.waitFor(() => expect(msiReads()).toBe(1));
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1_000);
    await expect(outcome).resolves.toMatch(/deadline/);
  });

  it('ticks with an unchanged file and manifest read and hash the MSI exactly once', async () => {
    const asset = Buffer.from('local-msi');
    stage(asset);
    hashLog.sha256Hashes = 0;
    startRegularMsiCacheWarmer();
    await settleWarm();
    await expect(fetchRegularMsi()).resolves.toEqual(asset);
    expect(msiReads()).toBe(1);
    expect(hashLog.sha256Hashes).toBe(1);

    await tick(4);
    expect(msiReads()).toBe(1);
    expect(hashLog.sha256Hashes).toBe(1);
  });

  it('a touched file (new mtime) is re-read and re-verified once', async () => {
    const asset = Buffer.from('local-msi');
    stage(asset);
    startRegularMsiCacheWarmer();
    await settleWarm();
    expect(msiReads()).toBe(1);

    const later = new Date(Date.now() + 3_600_000);
    utimesSync(msiPath, later, later);
    await tick();
    expect(msiReads()).toBe(2);
    await tick();
    expect(msiReads()).toBe(2);
    await expect(fetchRegularMsi()).resolves.toEqual(asset);
  });

  it('a restaged release (new bytes + manifest) is picked up on the next tick', async () => {
    stage(Buffer.from('local-msi'));
    startRegularMsiCacheWarmer();
    await settleWarm();

    stage(Buffer.from('local-msi-v2'));
    await tick();
    expect(msiReads()).toBe(2);
    await expect(fetchRegularMsi()).resolves.toEqual(Buffer.from('local-msi-v2'));
  });

  it('a replaced file that fails the signed digest is refused and never cached', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const asset = Buffer.from('local-msi');
    stage(asset);
    startRegularMsiCacheWarmer();
    await settleWarm();

    writeFileSync(msiPath, Buffer.from('local-mXX'));
    await tick();
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining('background MSI cache warm failed'),
      expect.stringMatching(/digest mismatch/),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(fetchRegularMsi()).rejects.toThrow(/digest mismatch/);
  });

  it('streams the file through the hash in chunk-sized steps', async () => {
    const asset = Buffer.alloc(1024 * 1024 + 123, 0x5a);
    stage(asset);
    hashLog.largestUpdate = 0;
    startRegularMsiCacheWarmer();
    await settleWarm();

    await expect(fetchRegularMsi()).resolves.toEqual(asset);
    expect(hashLog.largestUpdate).toBeGreaterThan(0);
    expect(hashLog.largestUpdate).toBeLessThanOrEqual(64 * 1024);
  });
});

describe('macOS pkg cache warmer (#13938)', () => {
  const originalEnv = process.env;
  const PKG_TRUST = {
    platformTrust: 'macos-developer-id-notarization-required',
    edition: 'self-host',
    signingIdentity: 'Developer ID Installer: LanternOps LLC (D8W6N2JYMA)',
    signingTeamId: 'D8W6N2JYMA',
  };

  function signedPkgManifest(pkgs: Record<string, Buffer>): Signed {
    const manifest = Buffer.from(JSON.stringify({
      schemaVersion: 1,
      repository: 'lanternops/breeze',
      release: 'v1.2.3',
      assets: Object.entries(pkgs).map(([name, bytes]) => ({
        name,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        size: bytes.length,
        ...PKG_TRUST,
      })),
    }));
    return {
      manifest,
      signature: Buffer.from(sign(null, manifest, keys.privateKey).toString('base64')),
      publicKey: PUBLIC_KEY,
    };
  }

  afterEach(() => {
    __stopRegularMsiCacheWarmer();
    __resetVerifiedMacosPkgCache();
    process.env = originalEnv;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('GitHub source', () => {
    type Release = { pkgs: Record<string, Buffer>; signed: Signed };
    let release: Release;
    let held: { url: string; release: Release; resolve: (r: Response) => void }[];
    let holdManifests: boolean;
    let holdBodies: boolean;
    let heldBodies: (() => void)[];
    let manifestStatus: number | undefined;

    function publish(tag: string): Release {
      const pkgs = {
        'breeze-agent-darwin-amd64.pkg': Buffer.from(`amd64-${tag}`),
        'breeze-agent-darwin-arm64.pkg': Buffer.from(`arm64-${tag}`),
      };
      return { pkgs, signed: signedPkgManifest(pkgs) };
    }
    const manifestResponse = (url: string, r: Release) =>
      new Response(new Uint8Array(url.endsWith('.ed25519') ? r.signed.signature : r.signed.manifest));

    afterEach(() => {
      held.splice(0).forEach((h) => h.resolve(new Response('gone', { status: 503 })));
      heldBodies.splice(0).forEach((deliver) => deliver());
    });

    beforeEach(() => {
      process.env = {
        ...originalEnv,
        BINARY_SOURCE: 'github',
        BINARY_VERSION: '1.2.3',
        RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: PUBLIC_KEY,
      };
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
      __resetVerifiedMacosPkgCache();
      release = publish('v1');
      held = [];
      holdManifests = false;
      holdBodies = false;
      heldBodies = [];
      manifestStatus = undefined;
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (url.includes('release-artifact-manifest.json')) {
          if (manifestStatus) return new Response('unavailable', { status: manifestStatus });
          if (holdManifests) {
            const snapshot = release;
            return new Promise<Response>((resolve) => held.push({ url, release: snapshot, resolve }));
          }
          return manifestResponse(url, release);
        }
        for (const [name, bytes] of Object.entries(release.pkgs)) {
          if (url.endsWith(`/${name}`)) {
            const response = new Response(new Uint8Array(bytes));
            if (!holdBodies) return response;
            return new Promise<Response>((resolve) => heldBodies.push(() => resolve(response)));
          }
        }
        return new Response('not found', { status: 404 });
      }));
    });
    const manifestCalls = () =>
      (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls
        .filter(([u]) => String(u).endsWith('/release-artifact-manifest.json')).length;
    async function settle() {
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 20; i++) await Promise.resolve();
    }

    it('a stalled refresh is shared, not restarted: one outstanding refresh per architecture', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await assertMacosInstallerPkgsReachable();
      const before = manifestCalls();

      holdManifests = true;
      await vi.advanceTimersByTimeAsync(270_000);
      const afterFirstTick = manifestCalls();
      expect(afterFirstTick).toBe(before + 2); // one re-check per architecture
      await vi.advanceTimersByTimeAsync(270_000);
      await vi.advanceTimersByTimeAsync(270_000);
      expect(manifestCalls()).toBe(afterFirstTick); // still the same two, not six
    });

    it('an observed new digest is fetched in the background while the verified pkg keeps serving, as main did', async () => {
      await assertMacosInstallerPkgsReachable();

      release = publish('v2');
      holdBodies = true;
      await vi.advanceTimersByTimeAsync(270_000);
      await vi.waitFor(() => expect(heldBodies.length).toBe(2));
      // A request meanwhile is not made to wait on a 128 MiB download.
      await expect(fetchVerifiedMacosPkg('arm64')).resolves.toMatchObject({ buffer: Buffer.from('arm64-v1') });

      heldBodies.splice(0).forEach((deliver) => deliver());
      await __settleMacosPkgWarm();
      await expect(fetchVerifiedMacosPkg('arm64')).resolves.toMatchObject({ buffer: Buffer.from('arm64-v2') });
    });

    it('a transient re-check failure keeps serving the pkg within its TTL, as main did', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await assertMacosInstallerPkgsReachable(); // t=0

      manifestStatus = 503;
      await vi.advanceTimersByTimeAsync(270_000);
      await __settleMacosPkgWarm();
      expect(warn).toHaveBeenCalled();
      const fetches = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.length;
      await expect(fetchVerifiedMacosPkg('arm64')).resolves.toMatchObject({ buffer: Buffer.from('arm64-v1') });
      expect((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(fetches);
    });

    it('an authenticated removal (signed manifest no longer lists the pkg) stops serving it at once', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await assertMacosInstallerPkgsReachable();

      const removed = { 'breeze-agent-darwin-amd64.pkg': Buffer.from('amd64-v1') };
      release = { pkgs: removed, signed: signedPkgManifest(removed) };
      await vi.advanceTimersByTimeAsync(270_000);
      await __settleMacosPkgWarm();

      await expect(fetchVerifiedMacosPkg('arm64')).rejects.toThrow(/breeze-agent-darwin-arm64\.pkg/);
    });

    it('an older observation never reinstates a pkg after a newer request saw it removed', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await assertMacosInstallerPkgsReachable(); // v1 at t=0

      release = publish('v2');
      holdBodies = true;
      await vi.advanceTimersByTimeAsync(270_000); // the tick starts downloading v2; stalls
      await vi.advanceTimersByTimeAsync(31_000); // t=301 s: v1 has lapsed
      const attached = fetchVerifiedMacosPkg('arm64'); // a request's own v2 fetch; stalls too
      void attached.catch(() => {});
      await vi.advanceTimersByTimeAsync(301_000); // t=602 s: past anything either could publish
      holdBodies = false;
      const removed = { 'breeze-agent-darwin-amd64.pkg': Buffer.from('amd64-v3') };
      release = { pkgs: removed, signed: signedPkgManifest(removed) }; // arm64 no longer listed
      await expect(fetchVerifiedMacosPkg('arm64')).rejects.toThrow();

      heldBodies.splice(0).forEach((deliver) => deliver());
      await settle();

      // Neither the request already waiting on a v2 download nor a later one gets v2.
      await expect(attached).rejects.toThrow(/breeze-agent-darwin-arm64\.pkg/);
      await expect(fetchVerifiedMacosPkg('arm64')).rejects.toThrow();
    });

    it('a slow identity re-check never overwrites a newer copy a request cached meanwhile', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await assertMacosInstallerPkgsReachable(); // caches v1, arms the warmer

      // The warmer's tick starts its identity re-check; the manifest answer stalls.
      holdManifests = true;
      await vi.advanceTimersByTimeAsync(270_000);
      expect(held.length).toBeGreaterThan(0);

      // The v1 entry lapses; v2 is published; a request refetches and caches v2.
      await vi.advanceTimersByTimeAsync(31_000);
      holdManifests = false;
      release = publish('v2');
      await expect(fetchVerifiedMacosPkg('arm64')).resolves.toMatchObject({
        buffer: Buffer.from('arm64-v2'),
      });

      // The stalled re-check now completes against the v1 manifest it asked for
      // and finds the v1 copy it started with "current". It must not write that
      // copy back over the v2 one.
      for (const h of held) h.resolve(manifestResponse(h.url, h.release));
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 20; i++) await Promise.resolve();

      await expect(fetchVerifiedMacosPkg('arm64')).resolves.toMatchObject({
        buffer: Buffer.from('arm64-v2'),
      });
    });
  });

  describe('local source (disk)', () => {
    let root: string;
    let binaryDir: string;
    const pkgPath = (arch: string) => join(binaryDir, `breeze-agent-darwin-${arch}.pkg`);
    const pkgReads = () => readStreamPaths.filter((p) => p.endsWith('.pkg')).length;

    function stage(tag: string) {
      const pkgs = {
        'breeze-agent-darwin-amd64.pkg': Buffer.from(`amd64-${tag}`),
        'breeze-agent-darwin-arm64.pkg': Buffer.from(`arm64-${tag}`),
      };
      for (const [name, bytes] of Object.entries(pkgs)) writeFileSync(join(binaryDir, name), bytes);
      const signed = signedPkgManifest(pkgs);
      writeFileSync(join(root, 'release-artifact-manifest.json'), signed.manifest);
      writeFileSync(join(root, 'release-artifact-manifest.json.ed25519'), signed.signature);
    }

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'breeze-pkg-warmer-'));
      binaryDir = join(root, 'bin');
      mkdirSync(binaryDir, { recursive: true });
      process.env = {
        ...originalEnv,
        BINARY_SOURCE: 'local',
        BINARY_VERSION: '1.2.3',
        BINARY_EDITION: 'self-host',
        AGENT_BINARY_DIR: binaryDir,
        RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: PUBLIC_KEY,
      };
      delete process.env.S3_BUCKET;
      delete process.env.S3_ACCESS_KEY;
      delete process.env.S3_SECRET_KEY;
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
      __resetVerifiedMacosPkgCache();
      readStreamPaths.length = 0;
    });

    afterEach(() => {
      rmSync(root, { recursive: true, force: true });
    });

    /** The macOS warmer has no settle hook; let its real file I/O finish. */
    async function macosTick(): Promise<void> {
      await vi.advanceTimersByTimeAsync(270_000);
      for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r));
    }

    it('unchanged staged pkgs are read once, then only re-checked; a touched pkg is re-read', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      stage('v1');
      await assertMacosInstallerPkgsReachable();
      expect(pkgReads()).toBe(2);

      await macosTick();
      await macosTick();
      expect(pkgReads()).toBe(2);

      const later = new Date(Date.now() + 3_600_000);
      utimesSync(pkgPath('arm64'), later, later);
      await macosTick();
      expect(pkgReads()).toBe(3);
      await expect(fetchVerifiedMacosPkg('arm64')).resolves.toMatchObject({
        buffer: Buffer.from('arm64-v1'),
      });
    });
  });
});
