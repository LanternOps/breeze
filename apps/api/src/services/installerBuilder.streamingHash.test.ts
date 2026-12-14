import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #13938: the installer fetch path hashed the whole installer (up to 128 MiB)
// in one synchronous SHA-256 call, after concatenating it into one buffer.
// Each call site now hashes chunk by chunk as the bytes arrive. These tests
// count the largest single SHA-256 update the fetch performs: on main it is
// the whole installer, here never more than one transport chunk.
const { hashLog } = vi.hoisted(() => ({ hashLog: { largestUpdate: 0 } }));

vi.mock('./urlSafety', () => ({
  safeFetchFollowingRedirects: vi.fn((url: string) => globalThis.fetch(url)),
}));

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  const createHash = ((algorithm: string, options?: unknown) => {
    const hash = actual.createHash(algorithm, options as never);
    if (algorithm !== 'sha256') return hash;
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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as s3Storage from './s3Storage';
import {
  __resetRegularMsiCache,
  __resetVerifiedMacosPkgCache,
  fetchRegularMsi,
  fetchVerifiedMacosPkg,
} from './installerBuilder';

const CHUNK = 64 * 1024;
const INSTALLER_BYTES = 16 * CHUNK; // 1 MiB, delivered in 64 KiB chunks

const keys = generateKeyPairSync('ed25519');
const publicDer = keys.publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
const PUBLIC_KEY = publicDer.subarray(publicDer.length - 32).toString('base64');

function installer(seed: number): Buffer {
  const bytes = Buffer.alloc(INSTALLER_BYTES);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + seed) & 0xff;
  return bytes;
}

function signedManifest(assets: { name: string; bytes: Buffer; entry?: Record<string, unknown> }[]) {
  const manifest = Buffer.from(JSON.stringify({
    schemaVersion: 1,
    repository: 'lanternops/breeze',
    release: 'v1.2.3',
    assets: assets.map(({ name, bytes, entry }) => ({
      name,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      size: bytes.length,
      ...entry,
    })),
  }));
  return { manifest, signature: Buffer.from(sign(null, manifest, keys.privateKey).toString('base64')) };
}

function chunked(bytes: Buffer): Buffer[] {
  const chunks: Buffer[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK) chunks.push(bytes.subarray(i, i + CHUNK));
  return chunks;
}

describe('installer fetch path hashes incrementally (#13938)', () => {
  const originalEnv = process.env;
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'breeze-streaming-hash-'));
    __resetRegularMsiCache();
    __resetVerifiedMacosPkgCache();
  });

  afterEach(() => {
    __resetRegularMsiCache();
    __resetVerifiedMacosPkgCache();
    process.env = originalEnv;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('GitHub source: the MSI download is hashed in chunk-sized updates', async () => {
    const msi = installer(1);
    const signed = signedManifest([{
      name: 'breeze-agent.msi',
      bytes: msi,
      entry: { platformTrust: 'windows-authenticode-required' },
    }]);
    process.env = {
      ...originalEnv,
      BINARY_SOURCE: 'github',
      BINARY_VERSION: '1.2.3',
      RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: PUBLIC_KEY,
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/breeze-agent.msi')) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunked(msi)) controller.enqueue(new Uint8Array(chunk));
            controller.close();
          },
        });
        return new Response(body);
      }
      if (url.endsWith('/release-artifact-manifest.json')) return new Response(new Uint8Array(signed.manifest));
      if (url.endsWith('/release-artifact-manifest.json.ed25519')) return new Response(new Uint8Array(signed.signature));
      return new Response('not found', { status: 404 });
    }));

    hashLog.largestUpdate = 0;
    await expect(fetchRegularMsi()).resolves.toEqual(msi);
    expect(hashLog.largestUpdate).toBeGreaterThan(0);
    expect(hashLog.largestUpdate).toBeLessThanOrEqual(CHUNK);
  });

  it('local source: the MSI file is hashed in chunk-sized updates', async () => {
    const msi = installer(2);
    const binaryDir = join(root, 'bin');
    mkdirSync(binaryDir);
    writeFileSync(join(binaryDir, 'breeze-agent.msi'), msi);
    const signed = signedManifest([{
      name: 'breeze-agent.msi',
      bytes: msi,
      entry: { platformTrust: 'windows-authenticode-required', edition: 'hosted' },
    }]);
    writeFileSync(join(root, 'release-artifact-manifest.json'), signed.manifest);
    writeFileSync(join(root, 'release-artifact-manifest.json.ed25519'), signed.signature);
    process.env = {
      ...originalEnv,
      BINARY_SOURCE: 'local',
      BINARY_VERSION: '1.2.3',
      BINARY_EDITION: 'hosted',
      AGENT_BINARY_DIR: binaryDir,
      RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: PUBLIC_KEY,
    };
    delete process.env.S3_BUCKET;

    hashLog.largestUpdate = 0;
    await expect(fetchRegularMsi()).resolves.toEqual(msi);
    expect(hashLog.largestUpdate).toBeGreaterThan(0);
    expect(hashLog.largestUpdate).toBeLessThanOrEqual(CHUNK);
  });

  it('local source with S3: the pkg object is hashed in chunk-sized updates', async () => {
    const pkg = installer(3);
    const binaryDir = join(root, 'bin');
    mkdirSync(binaryDir);
    const signed = signedManifest([{
      name: 'breeze-agent-darwin-arm64.pkg',
      bytes: pkg,
      entry: {
        platformTrust: 'macos-developer-id-notarization-required',
        edition: 'self-host',
        signingIdentity: 'Developer ID Installer: LanternOps LLC (D8W6N2JYMA)',
        signingTeamId: 'D8W6N2JYMA',
      },
    }]);
    writeFileSync(join(root, 'release-artifact-manifest.json'), signed.manifest);
    writeFileSync(join(root, 'release-artifact-manifest.json.ed25519'), signed.signature);
    process.env = {
      ...originalEnv,
      BINARY_SOURCE: 'local',
      BINARY_VERSION: '1.2.3',
      BINARY_EDITION: 'self-host',
      AGENT_BINARY_DIR: binaryDir,
      RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: PUBLIC_KEY,
      S3_BUCKET: 'synthetic',
      S3_ACCESS_KEY: 'synthetic',
      S3_SECRET_KEY: 'synthetic',
    };
    vi.spyOn(s3Storage, 'getObjectStream').mockImplementation(async () => ({
      body: Readable.from(chunked(pkg)),
      contentLength: pkg.length,
    }));

    hashLog.largestUpdate = 0;
    const fetched = await fetchVerifiedMacosPkg('arm64');
    expect(fetched.buffer).toEqual(pkg);
    expect(hashLog.largestUpdate).toBeGreaterThan(0);
    expect(hashLog.largestUpdate).toBeLessThanOrEqual(CHUNK);
  });
});
