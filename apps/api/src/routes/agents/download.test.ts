import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateWindowsInstallScript } from '../../services/windowsInstallScript';

const { fetchVerifiedMacosPkgMock, fetchVerifiedHelperInstallerMock } = vi.hoisted(() => ({
  fetchVerifiedMacosPkgMock: vi.fn(),
  fetchVerifiedHelperInstallerMock: vi.fn(),
}));

vi.mock('../../services/installerBuilder', () => ({
  fetchVerifiedMacosPkg: fetchVerifiedMacosPkgMock,
  fetchVerifiedHelperInstaller: fetchVerifiedHelperInstallerMock,
}));

vi.mock('../../services/s3Storage', () => ({
  isS3Configured: vi.fn(() => false),
  getPresignedUrl: vi.fn(),
  getObjectStream: vi.fn(),
  isS3NotFound: (err: unknown) => {
    const name = (err as { name?: string }).name;
    return name === 'NotFound' || name === 'NoSuchKey';
  },
}));

vi.mock('../../services/binarySource', async (importOriginal) => ({
  // The real validator: the route's malformed-version refusals must be
  // tested against the rule the URL builder actually enforces.
  isServableGithubReleaseVersion: (
    await importOriginal<typeof import('../../services/binarySource')>()
  ).isServableGithubReleaseVersion,
  getBinarySource: vi.fn(() => 'local'),
  getGithubReleaseVersion: vi.fn(() => 'latest'),
  getGithubAgentUrl: vi.fn(),
  getGithubAgentPkgUrl: vi.fn(),
  getGithubHelperUrl: vi.fn(),
  getGithubUserHelperUrl: vi.fn(),
  getGithubWatchdogUrl: vi.fn(),
  getGithubBackupUrl: vi.fn(),
  HELPER_FILENAMES: {
    linux: 'breeze-desktop-helper-linux-amd64',
    darwin: 'breeze-desktop-helper-darwin',
    windows: 'breeze-desktop-helper-windows.exe',
  },
}));

const { rateLimiterMock } = vi.hoisted(() => ({
  rateLimiterMock: vi.fn(async (..._args: unknown[]) => ({ allowed: true, remaining: 19, resetAt: new Date() })),
}));

vi.mock('../../services', () => ({
  getRedis: vi.fn(() => ({})),
}));

vi.mock('../../services/rate-limit', () => ({
  rateLimiter: (...args: unknown[]) => rateLimiterMock(...args),
}));

vi.mock('../../services/promotedAgentVersion', () => ({
  // Default: no promoted row, so every pre-existing test keeps exercising the
  // historical env-resolved redirect path unchanged.
  getPromotedComponentVersion: vi.fn(async () => null),
  // #5159: default "the requested version is not registered here", so any
  // pre-existing test that stumbles onto the ?version= branch fails closed
  // rather than silently reusing the promoted row.
  getRegisteredComponentVersion: vi.fn(async () => null),
}));

import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { downloadRoutes } from './download';
import {
  extractPowerShellFunction,
  extractShellFunction,
  hasPwsh,
  runPowerShellBusyRetry,
  runShellBusyRetry,
} from '../../__tests__/helpers/installBusyRetryHarness';
import { getBinarySource, getGithubReleaseVersion, getGithubAgentUrl, getGithubHelperUrl, getGithubUserHelperUrl, getGithubWatchdogUrl, getGithubBackupUrl } from '../../services/binarySource';
import { isS3Configured, getPresignedUrl, getObjectStream } from '../../services/s3Storage';
import { getPromotedComponentVersion, getRegisteredComponentVersion } from '../../services/promotedAgentVersion';

// File-scoped so every describe block below gets a permissive default for
// the .pkg route's per-IP rate limiter, regardless of describe nesting or an
// earlier block's vi.restoreAllMocks().
beforeEach(() => {
  rateLimiterMock.mockReset();
  rateLimiterMock.mockImplementation(async () => ({ allowed: true, remaining: 19, resetAt: new Date() }));
});

describe('public agent binary downloads', () => {
  const originalAgentDir = process.env.AGENT_BINARY_DIR;
  const originalHelperDir = process.env.HELPER_BINARY_DIR;

  beforeEach(() => {
    process.env.AGENT_BINARY_DIR = '/tmp/breeze-secret-agent-binaries';
    process.env.HELPER_BINARY_DIR = '/tmp/breeze-secret-helper-binaries';
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    fetchVerifiedMacosPkgMock.mockRejectedValue(new Error('package unavailable'));
    fetchVerifiedHelperInstallerMock.mockRejectedValue(new Error('installer unavailable'));
    rateLimiterMock.mockReset();
    rateLimiterMock.mockImplementation(async () => ({ allowed: true, remaining: 19, resetAt: new Date() }));
  });

  afterEach(() => {
    if (originalAgentDir === undefined) delete process.env.AGENT_BINARY_DIR;
    else process.env.AGENT_BINARY_DIR = originalAgentDir;
    if (originalHelperDir === undefined) delete process.env.HELPER_BINARY_DIR;
    else process.env.HELPER_BINARY_DIR = originalHelperDir;
    vi.restoreAllMocks();
  });

  it('does not disclose AGENT_BINARY_DIR in public 404 responses', async () => {
    const res = await downloadRoutes.request('/download/linux/amd64');
    const body = await res.text();

    expect(res.status).toBe(404);
    expect(body).not.toContain('/tmp/breeze-secret-agent-binaries');
    expect(body).not.toContain('AGENT_BINARY_DIR');
    expect(console.warn).toHaveBeenCalledWith(
      '[agent-download] Local binary missing',
      { filename: 'breeze-agent-linux-amd64' },
    );
  });

  it('does not disclose the underlying failure in a public helper-installer 503 response', async () => {
    // Helper no longer streams from HELPER_BINARY_DIR/S3 directly — it always
    // goes through the manifest-verified fetch (fetchVerifiedHelperInstaller),
    // same as the .pkg route. See the dedicated describe block below for the
    // full verified-fetch behavior; this just pins that a rejection is
    // sanitized like every other privileged-artifact failure.
    fetchVerifiedHelperInstallerMock.mockRejectedValue(new Error('digest mismatch at /private/path'));

    const res = await downloadRoutes.request('/download/helper/linux/amd64');
    const body = await res.text();

    expect(res.status).toBe(503);
    expect(body).not.toContain('/tmp/breeze-secret-helper-binaries');
    expect(body).not.toContain('HELPER_BINARY_DIR');
    expect(body).not.toContain('digest mismatch');
    expect(body).not.toContain('/private/path');
  });

  it('does not disclose AGENT_BINARY_DIR in public watchdog 404 responses', async () => {
    // The watchdog binary is served from the same dir as the agent. The route
    // must exist (404, not 404-route-not-found) and not leak the path.
    const res = await downloadRoutes.request('/download/watchdog/linux/amd64');
    const body = await res.text();

    expect(res.status).toBe(404);
    expect(body).not.toContain('/tmp/breeze-secret-agent-binaries');
    expect(console.warn).toHaveBeenCalledWith(
      '[watchdog-download] Local binary missing',
      { filename: 'breeze-watchdog-linux-amd64' },
    );
  });

  it('redirects watchdog downloads to GitHub in github mode (per-arch, .exe on windows)', async () => {
    vi.mocked(getBinarySource).mockReturnValue('github');
    vi.mocked(getGithubWatchdogUrl).mockImplementation(
      (os: string, arch: string) =>
        `https://github.test/${os}-${arch}/breeze-watchdog`,
    );

    try {
      const lin = await downloadRoutes.request('/download/watchdog/linux/amd64');
      expect(lin.status).toBe(302);
      expect(lin.headers.get('location')).toBe('https://github.test/linux-amd64/breeze-watchdog');
      // Third arg is the promoted-row version (#3499); undefined here because
      // the default resolver mock reports no promoted row, so the builder
      // falls back to the env-resolved release tag.
      expect(getGithubWatchdogUrl).toHaveBeenCalledWith('linux', 'amd64', undefined);

      const win = await downloadRoutes.request('/download/watchdog/windows/amd64');
      expect(win.status).toBe(302);
      expect(getGithubWatchdogUrl).toHaveBeenCalledWith('windows', 'amd64', undefined);
    } finally {
      // Restore the module-mock default so later tests still see 'local'
      // (vi.restoreAllMocks does not reset vi.mock factory fns).
      vi.mocked(getBinarySource).mockReturnValue('local');
    }
  });

  it('rejects invalid OS/arch on the watchdog route', async () => {
    const badOs = await downloadRoutes.request('/download/watchdog/solaris/amd64');
    expect(badOs.status).toBe(400);
    const badArch = await downloadRoutes.request('/download/watchdog/linux/sparc');
    expect(badArch.status).toBe(400);
  });

  it('does not disclose AGENT_BINARY_DIR in public backup 404 responses', async () => {
    // The backup binary is served from the same dir as the agent, mirroring
    // the watchdog route. The route must exist (404, not route-not-found) and
    // not leak the path.
    const res = await downloadRoutes.request('/download/backup/linux/amd64');
    const body = await res.text();

    expect(res.status).toBe(404);
    expect(body).not.toContain('/tmp/breeze-secret-agent-binaries');
    expect(console.warn).toHaveBeenCalledWith(
      '[backup-download] Local binary missing',
      { filename: 'breeze-backup-linux-amd64' },
    );
  });

  it('redirects backup downloads to GitHub in github mode (per-arch, .exe on windows)', async () => {
    vi.mocked(getBinarySource).mockReturnValue('github');
    vi.mocked(getGithubBackupUrl).mockImplementation(
      (os: string, arch: string) =>
        `https://github.test/${os}-${arch}/breeze-backup`,
    );

    try {
      const lin = await downloadRoutes.request('/download/backup/linux/amd64');
      expect(lin.status).toBe(302);
      expect(lin.headers.get('location')).toBe('https://github.test/linux-amd64/breeze-backup');
      expect(getGithubBackupUrl).toHaveBeenCalledWith('linux', 'amd64', undefined);

      const win = await downloadRoutes.request('/download/backup/windows/amd64');
      expect(win.status).toBe(302);
      expect(getGithubBackupUrl).toHaveBeenCalledWith('windows', 'amd64', undefined);
    } finally {
      // Restore the module-mock default so later tests still see 'local'
      // (vi.restoreAllMocks does not reset vi.mock factory fns).
      vi.mocked(getBinarySource).mockReturnValue('local');
    }
  });

  it('rejects invalid OS/arch on the backup route', async () => {
    const badOs = await downloadRoutes.request('/download/backup/solaris/amd64');
    expect(badOs.status).toBe(400);
    const badArch = await downloadRoutes.request('/download/backup/linux/sparc');
    expect(badArch.status).toBe(400);
  });

  // #1878: user-helper (breeze-user-helper.exe) is a distinct Go binary from the
  // Tauri "helper" app, and its server-relative route must exist so the agent's
  // verified updater is not handed a github.com URL its host check rejects.
  it('does not disclose AGENT_BINARY_DIR in public user-helper 404 responses', async () => {
    const res = await downloadRoutes.request('/download/user-helper/windows/amd64');
    const body = await res.text();

    expect(res.status).toBe(404);
    expect(body).not.toContain('/tmp/breeze-secret-agent-binaries');
    expect(console.warn).toHaveBeenCalledWith(
      '[user-helper-download] Local binary missing',
      { filename: 'breeze-user-helper-windows-amd64.exe' },
    );
  });

  it('redirects user-helper downloads to GitHub in github mode (per-arch, .exe on windows)', async () => {
    vi.mocked(getBinarySource).mockReturnValue('github');
    vi.mocked(getGithubUserHelperUrl).mockImplementation(
      (os: string, arch: string) =>
        `https://github.test/${os}-${arch}/breeze-user-helper`,
    );

    try {
      const win = await downloadRoutes.request('/download/user-helper/windows/amd64');
      expect(win.status).toBe(302);
      expect(win.headers.get('location')).toBe('https://github.test/windows-amd64/breeze-user-helper');
      expect(getGithubUserHelperUrl).toHaveBeenCalledWith('windows', 'amd64', undefined);
    } finally {
      vi.mocked(getBinarySource).mockReturnValue('local');
    }
  });

  it('rejects invalid OS/arch on the user-helper route', async () => {
    const badOs = await downloadRoutes.request('/download/user-helper/solaris/amd64');
    expect(badOs.status).toBe(400);
    const badArch = await downloadRoutes.request('/download/user-helper/windows/sparc');
    expect(badArch.status).toBe(400);
  });

  it('fails closed when a local pkg lacks signed release authorization', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await downloadRoutes.request('/download/darwin/amd64/pkg');
    const body = await res.text();

    expect(res.status).toBe(503);
    expect(body).not.toContain('/tmp/breeze-secret-agent-binaries');
    expect(body).not.toContain('package unavailable');
  });

  it('rejects non-darwin pkg requests', async () => {
    const res = await downloadRoutes.request('/download/linux/amd64/pkg');
    expect(res.status).toBe(400);
  });
});

// Issue #3499. install.sh fetches the expected SHA-256 from
// GET /agent-versions/latest (the agent_versions isLatest row) and then
// downloads the bytes from GET /agents/download/:os/:arch. The download route
// used to build its GitHub redirect from BINARY_VERSION||BREEZE_VERSION
// resolved from per-process env, a completely independent source of truth. When
// the two disagreed — observed one full release apart, 0.104.0 metadata vs
// 0.105.1 bytes, after the GitHub sync stalled — the install aborted with
// "Checksum verification failed for downloaded agent binary".
//
// These tests pin the bytes to the SAME promoted row the checksum comes from.
// In each divergence case the env-resolved version (0.105.1) is what the route
// served BEFORE the fix, so asserting the promoted version (0.104.0) appears
// instead is what discriminates fixed from broken.
describe('component downloads serve the DB-promoted version (issue #3499)', () => {
  const ENV_VERSION = '0.105.1'; // BINARY_VERSION/BREEZE_VERSION in this process
  const PROMOTED_VERSION = '0.104.0'; // the agent_versions isLatest row

  // Stand-ins for the real builders: render whichever version the route passes,
  // falling back to the env-resolved version when it passes none.
  const urlFor =
    (component: string) =>
    (os: string, arch: string, version?: string) =>
      `https://github.test/releases/download/v${version ?? ENV_VERSION}/breeze-${component}-${os}-${arch}`;

  beforeEach(() => {
    vi.mocked(getBinarySource).mockReturnValue('github');
    vi.mocked(getGithubAgentUrl).mockImplementation(urlFor('agent'));
    vi.mocked(getGithubBackupUrl).mockImplementation(urlFor('backup'));
    vi.mocked(getGithubWatchdogUrl).mockImplementation(urlFor('watchdog'));
    vi.mocked(getGithubUserHelperUrl).mockImplementation(urlFor('user-helper'));
    vi.mocked(getGithubHelperUrl).mockImplementation(
      (os: string, version?: string) =>
        `https://github.test/releases/download/v${version ?? ENV_VERSION}/breeze-helper-${os}`,
    );
    vi.mocked(getPromotedComponentVersion).mockResolvedValue(PROMOTED_VERSION);
  });

  afterEach(() => {
    // Restore the module-mock defaults for later describes (vi.restoreAllMocks
    // does not reset vi.mock factory fns).
    vi.mocked(getBinarySource).mockReturnValue('local');
    vi.mocked(getPromotedComponentVersion).mockReset();
    vi.mocked(getPromotedComponentVersion).mockResolvedValue(null);
  });

  it('serves the agent binary from the promoted row, not the env-resolved version', async () => {
    const res = await downloadRoutes.request('/download/linux/amd64');

    expect(res.status).toBe(302);
    expect(getPromotedComponentVersion).toHaveBeenCalledWith('agent', 'linux', 'amd64');
    expect(res.headers.get('location')).toBe(
      `https://github.test/releases/download/v${PROMOTED_VERSION}/breeze-agent-linux-amd64`,
    );
    // The exact failure from the issue: env-resolved bytes against a
    // promoted-row checksum.
    expect(res.headers.get('location')).not.toContain(ENV_VERSION);
  });

  it('serves the backup binary from the promoted row (install.sh checksums this too)', async () => {
    const res = await downloadRoutes.request('/download/backup/darwin/arm64');

    expect(res.status).toBe(302);
    expect(getPromotedComponentVersion).toHaveBeenCalledWith('backup', 'darwin', 'arm64');
    expect(res.headers.get('location')).toBe(
      `https://github.test/releases/download/v${PROMOTED_VERSION}/breeze-backup-darwin-arm64`,
    );
  });

  it('serves watchdog and user-helper from their own promoted rows', async () => {
    const watchdog = await downloadRoutes.request('/download/watchdog/windows/amd64');
    expect(watchdog.headers.get('location')).toBe(
      `https://github.test/releases/download/v${PROMOTED_VERSION}/breeze-watchdog-windows-amd64`,
    );
    expect(getPromotedComponentVersion).toHaveBeenCalledWith('watchdog', 'windows', 'amd64');

    const userHelper = await downloadRoutes.request('/download/user-helper/windows/amd64');
    expect(userHelper.headers.get('location')).toBe(
      `https://github.test/releases/download/v${PROMOTED_VERSION}/breeze-user-helper-windows-amd64`,
    );
    expect(getPromotedComponentVersion).toHaveBeenCalledWith('user-helper', 'windows', 'amd64');

    // Helper (the Tauri desktop app) is deliberately NOT in this promoted-row
    // redirect family any more — it now always goes through the manifest-
    // verified fetch (fetchVerifiedHelperInstaller), same as the .pkg route.
    // See the dedicated helper-download describe block below.
  });

  it('falls back to the env-resolved version when no promoted row exists', async () => {
    // A deployment that has never completed a binary sync has no isLatest row.
    // Behavior must stay exactly as it was rather than 404/500 the download.
    vi.mocked(getPromotedComponentVersion).mockResolvedValue(null);

    const res = await downloadRoutes.request('/download/linux/amd64');

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(
      `https://github.test/releases/download/v${ENV_VERSION}/breeze-agent-linux-amd64`,
    );
  });

  it('503s instead of serving the env version when the promoted lookup faults', async () => {
    // The fallback-to-env path is reserved for "no promoted row at all". A
    // lookup FAULT must not silently serve a release that may not match the
    // checksum the client already holds — that is #3499, and it would report a
    // server-side DB fault to the end user as a checksum failure.
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(getPromotedComponentVersion).mockRejectedValue(
      new Error('connection terminated'),
    );

    const res = await downloadRoutes.request('/download/linux/amd64');

    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('30');
    const body = await res.text();
    // Must not leak the fault detail to an unauthenticated caller.
    expect(body).not.toContain('connection terminated');
    expect(console.error).toHaveBeenCalled();
  });

  it('does not consult the promoted row in local (non-github) mode', async () => {
    // Local mode streams from disk / S3; there is no release tag to reconcile,
    // so the extra query would be pure overhead on every download.
    vi.mocked(getBinarySource).mockReturnValue('local');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await downloadRoutes.request('/download/linux/amd64');

    expect(getPromotedComponentVersion).not.toHaveBeenCalled();
  });

  it('503s when the promoted row carries a malformed release tag', async () => {
    // agent_versions.version has no format constraint, so a promoted row can
    // carry a tag the URL builder refuses. That is the same "cannot determine
    // a release" condition as a lookup fault and must not escape as a bare 500.
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(getPromotedComponentVersion).mockResolvedValue('../../evil');
    vi.mocked(getGithubAgentUrl).mockImplementation(() => {
      throw new Error('Refusing to build a download URL for malformed release tag');
    });

    const res = await downloadRoutes.request('/download/linux/amd64');

    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('30');
  });

  it('does not use the promoted component row for manifest-verified pkg delivery', async () => {
    fetchVerifiedMacosPkgMock.mockResolvedValue({
      buffer: Buffer.from('pkg'),
      artifact: {
        assetName: 'breeze-agent-darwin-arm64.pkg', sha256: 'a'.repeat(64), size: 3,
        release: 'v1.2.3', repository: 'lanternops/breeze',
        platformTrust: 'macos-developer-id-notarization-required', intendedUse: null,
        edition: 'self-host', signingIdentity: 'Developer ID Installer: LanternOps LLC (D8W6N2JYMA)',
        signingTeamId: 'D8W6N2JYMA',
      },
    });

    const res = await downloadRoutes.request('/download/darwin/arm64/pkg');

    expect(res.status).toBe(200);
    expect(getPromotedComponentVersion).not.toHaveBeenCalled();
  });

  it('rejects invalid os/arch before querying for a promoted row', async () => {
    const badOs = await downloadRoutes.request('/download/solaris/amd64');
    expect(badOs.status).toBe(400);
    const badArch = await downloadRoutes.request('/download/linux/sparc');
    expect(badArch.status).toBe(400);
    expect(getPromotedComponentVersion).not.toHaveBeenCalled();
  });
});

describe('component downloads honour an explicit ?version= pin (issue #5159)', () => {
  const ENV_VERSION = '0.108.0';
  const PROMOTED_VERSION = '0.108.0'; // the globally promoted agent_versions row
  const PINNED_VERSION = '0.110.0'; // an org agentVersionPins pilot, isLatest=false

  const urlFor =
    (component: string) =>
    (os: string, arch: string, version?: string) =>
      `https://github.test/releases/download/v${version ?? ENV_VERSION}/breeze-${component}-${os}-${arch}`;

  beforeEach(() => {
    vi.mocked(getBinarySource).mockReturnValue('github');
    vi.mocked(getGithubReleaseVersion).mockReturnValue(ENV_VERSION);
    vi.mocked(getGithubAgentUrl).mockImplementation(urlFor('agent'));
    vi.mocked(getGithubBackupUrl).mockImplementation(urlFor('backup'));
    vi.mocked(getGithubWatchdogUrl).mockImplementation(urlFor('watchdog'));
    vi.mocked(getPromotedComponentVersion).mockResolvedValue(PROMOTED_VERSION);
    vi.mocked(getRegisteredComponentVersion).mockResolvedValue(PINNED_VERSION);
  });

  afterEach(() => {
    vi.mocked(getBinarySource).mockReturnValue('local');
    vi.mocked(getGithubReleaseVersion).mockReset();
    vi.mocked(getGithubReleaseVersion).mockReturnValue('latest');
    vi.mocked(getPromotedComponentVersion).mockReset();
    vi.mocked(getPromotedComponentVersion).mockResolvedValue(null);
    vi.mocked(getRegisteredComponentVersion).mockReset();
    vi.mocked(getRegisteredComponentVersion).mockResolvedValue(null);
  });

  it('redirects to the PINNED release, not the promoted one', async () => {
    // The reporter's exact state: heartbeat targets the pinned 0.110.0 (allowed
    // without isLatest per #2124) while agent_versions still promotes 0.108.0.
    const res = await downloadRoutes.request(
      `/download/windows/amd64?version=${PINNED_VERSION}`,
    );

    expect(res.status).toBe(302);
    expect(getRegisteredComponentVersion).toHaveBeenCalledWith(
      'agent',
      'windows',
      'amd64',
      PINNED_VERSION,
    );
    expect(getPromotedComponentVersion).not.toHaveBeenCalled();
    expect(res.headers.get('location')).toBe(
      `https://github.test/releases/download/v${PINNED_VERSION}/breeze-agent-windows-amd64`,
    );
    // The bug: 0.110.0 checksum, 0.108.0 bytes, forever "Updating".
    expect(res.headers.get('location')).not.toContain(PROMOTED_VERSION);
  });

  it.each([
    ['watchdog', '/download/watchdog/linux/amd64', 'linux', 'amd64', 'breeze-watchdog-linux-amd64'],
    ['backup', '/download/backup/linux/amd64', 'linux', 'amd64', 'breeze-backup-linux-amd64'],
    ['user-helper', '/download/user-helper/windows/amd64', 'windows', 'amd64', 'breeze-user-helper-windows-amd64'],
  ])(
    'pins the %s route to the requested version, resolved for ITS OWN component',
    async (component, path, os, arch, asset) => {
      // The component argument matters and the mock is arg-blind, so assert
      // the call itself: a route that passed a hardcoded 'agent' (or its
      // neighbour's component) would resolve the wrong row in production and
      // still produce a correct-looking Location here.
      vi.mocked(getRegisteredComponentVersion).mockClear();
      vi.mocked(getGithubUserHelperUrl).mockImplementation(urlFor('user-helper'));

      const res = await downloadRoutes.request(`${path}?version=${PINNED_VERSION}`);

      expect(res.status).toBe(302);
      expect(getRegisteredComponentVersion).toHaveBeenCalledWith(
        component,
        os,
        arch,
        PINNED_VERSION,
      );
      expect(res.headers.get('location')).toBe(
        `https://github.test/releases/download/v${PINNED_VERSION}/${asset}`,
      );
    },
  );

  it('404s an unregistered version instead of substituting the promoted one', async () => {
    // These routes are public and unauthenticated: an arbitrary caller-supplied
    // tag must never reach the release-URL builder, and silently serving the
    // promoted build instead is the very substitution this fix removes.
    vi.mocked(getRegisteredComponentVersion).mockResolvedValue(null);
    vi.mocked(getGithubAgentUrl).mockClear();

    const res = await downloadRoutes.request('/download/linux/amd64?version=9.9.9');

    expect(res.status).toBe(404);
    expect(getGithubAgentUrl).not.toHaveBeenCalled();
    const body = await res.text();
    expect(body).not.toContain('9.9.9');
  });

  it('503s when the pinned-version lookup faults', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(getRegisteredComponentVersion).mockRejectedValue(
      new Error('connection terminated'),
    );

    const res = await downloadRoutes.request(
      `/download/linux/amd64?version=${PINNED_VERSION}`,
    );

    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('30');
  });

  it('falls back to the promoted row when no ?version= is given', async () => {
    const res = await downloadRoutes.request('/download/linux/amd64');

    expect(res.status).toBe(302);
    expect(getRegisteredComponentVersion).not.toHaveBeenCalled();
    expect(getPromotedComponentVersion).toHaveBeenCalledWith('agent', 'linux', 'amd64');
  });

  it('409s in local mode when the requested version is not the build on disk', async () => {
    // Local mode has exactly one build per (component, os, arch); serving it
    // for a different requested version is the same silent substitution.
    vi.mocked(getBinarySource).mockReturnValue('local');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const res = await downloadRoutes.request(
      `/download/linux/amd64?version=${PINNED_VERSION}`,
    );

    expect(res.status).toBe(409);
    // No object storage, so there is nowhere a kept copy could live: the
    // guard answers without a registry lookup.
    expect(getRegisteredComponentVersion).not.toHaveBeenCalled();
  });

  describe('local mode with object storage keeps every synced release (#12843)', () => {
    const DEPLOYED = '0.130.0';
    const PROMOTED = '0.129.0';

    beforeEach(() => {
      vi.mocked(getBinarySource).mockReturnValue('local');
      vi.mocked(getGithubReleaseVersion).mockReturnValue(DEPLOYED);
      vi.mocked(isS3Configured).mockReturnValue(true);
      vi.mocked(getRegisteredComponentVersion).mockResolvedValue(PROMOTED);
      vi.mocked(getPresignedUrl).mockReset();
      vi.mocked(getObjectStream).mockReset();
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
      vi.mocked(isS3Configured).mockReturnValue(false);
      vi.mocked(getPresignedUrl).mockReset();
      vi.mocked(getObjectStream).mockReset();
    });

    it('redirects to the versioned object for the registered requested version', async () => {
      vi.mocked(getPresignedUrl).mockImplementation(async (key: string) => `https://bucket.test/${key}`);

      const res = await downloadRoutes.request(`/download/windows/amd64?version=${PROMOTED}`);

      expect(res.status).toBe(302);
      expect(getRegisteredComponentVersion).toHaveBeenCalledWith('agent', 'windows', 'amd64', PROMOTED);
      expect(getPresignedUrl).toHaveBeenCalledTimes(1);
      expect(getPresignedUrl).toHaveBeenCalledWith(`agent/versions/${PROMOTED}/breeze-agent-windows-amd64.exe`);
      expect(res.headers.get('location')).toBe(
        `https://bucket.test/agent/versions/${PROMOTED}/breeze-agent-windows-amd64.exe`,
      );
    });

    it('streams the versioned object for a stream-delivery component', async () => {
      const bytes = Buffer.from('watchdog 0.129.0');
      vi.mocked(getObjectStream).mockResolvedValue({ body: Readable.from(bytes), contentLength: bytes.length });

      const res = await downloadRoutes.request(`/download/watchdog/linux/amd64?version=${PROMOTED}`);

      expect(res.status).toBe(200);
      expect(getObjectStream).toHaveBeenCalledWith(`agent/versions/${PROMOTED}/breeze-watchdog-linux-amd64`, expect.any(AbortSignal));
      expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
    });

    it('409s when no copy of the requested version was kept, and never falls back to the disk build', async () => {
      vi.mocked(getPresignedUrl).mockRejectedValue(Object.assign(new Error('missing'), { name: 'NotFound' }));
      // A disk build exists for the DEPLOYED version; serving it here would be
      // the #5159 substitution.
      const dir = mkdtempSync(join(tmpdir(), 'breeze-12843-disk-'));
      const savedDir = process.env.AGENT_BINARY_DIR;
      process.env.AGENT_BINARY_DIR = dir;
      writeFileSync(join(dir, 'breeze-agent-windows-amd64.exe'), 'deployed build');
      try {
        const res = await downloadRoutes.request(`/download/windows/amd64?version=${PROMOTED}`);
        expect(res.status).toBe(409);
        expect(getPresignedUrl).toHaveBeenCalledTimes(1);
      } finally {
        if (savedDir === undefined) delete process.env.AGENT_BINARY_DIR;
        else process.env.AGENT_BINARY_DIR = savedDir;
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('409s a stream-delivery component whose kept copy is missing', async () => {
      vi.mocked(getObjectStream).mockResolvedValue({ body: null, contentLength: null });

      const res = await downloadRoutes.request(`/download/watchdog/linux/amd64?version=${PROMOTED}`);

      expect(res.status).toBe(409);
      expect(getObjectStream).toHaveBeenCalledWith(`agent/versions/${PROMOTED}/breeze-watchdog-linux-amd64`, expect.any(AbortSignal));
    });

    it('500s a stream-delivery kept copy on an object-storage fault', async () => {
      vi.mocked(getObjectStream).mockRejectedValue(new Error('socket hang up'));

      const res = await downloadRoutes.request(`/download/watchdog/linux/amd64?version=${PROMOTED}`);

      expect(res.status).toBe(500);
    });

    it('409s an unregistered version without touching object storage', async () => {
      vi.mocked(getRegisteredComponentVersion).mockResolvedValue(null);

      const res = await downloadRoutes.request('/download/windows/amd64?version=9.9.9');

      expect(res.status).toBe(409);
      expect(getPresignedUrl).not.toHaveBeenCalled();
      expect(getObjectStream).not.toHaveBeenCalled();
    });

    it('409s a registered version string that is not a release version, without building a key', async () => {
      // agent_versions.version has no format constraint; a row value must
      // never become an object key unchecked.
      vi.mocked(getRegisteredComponentVersion).mockResolvedValue('../agent');

      const res = await downloadRoutes.request('/download/windows/amd64?version=..%2Fagent');

      expect(res.status).toBe(409);
      expect(getPresignedUrl).not.toHaveBeenCalled();
    });

    it('503s when the registry lookup faults', async () => {
      vi.mocked(getRegisteredComponentVersion).mockRejectedValue(new Error('connection terminated'));

      const res = await downloadRoutes.request(`/download/windows/amd64?version=${PROMOTED}`);

      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('30');
      expect(getPresignedUrl).not.toHaveBeenCalled();
    });

    it('500s on an object-storage transport fault instead of masking it as 409', async () => {
      vi.mocked(getPresignedUrl).mockRejectedValue(
        Object.assign(new Error('credentials expired'), { name: 'CredentialsProviderError' }),
      );

      const res = await downloadRoutes.request(`/download/windows/amd64?version=${PROMOTED}`);

      expect(res.status).toBe(500);
    });

    it('serves the deployed build through the unversioned key when the pin matches it', async () => {
      vi.mocked(getPresignedUrl).mockImplementation(async (key: string) => `https://bucket.test/${key}`);

      const res = await downloadRoutes.request(`/download/windows/amd64?version=${DEPLOYED}`);

      expect(res.status).toBe(302);
      expect(getRegisteredComponentVersion).not.toHaveBeenCalledWith('agent', 'windows', 'amd64', DEPLOYED);
      expect(getPresignedUrl).toHaveBeenCalledWith('agent/breeze-agent-windows-amd64.exe');
    });

    // A NUL byte made Postgres reject the registry lookup, so a public,
    // unauthenticated caller turned a refusal into a 503 + error log + Sentry
    // capture. A requested version that is not a release version can never
    // name a kept copy, so it is refused before any database read.
    it.each([
      ['a NUL byte', '0.131.0%00'],
      ['a NUL byte mid-string', '0.13%001.0'],
      ['a control character', '0.131.0%01'],
      ['an escape sequence', '0.131.0%1B%5B31m'],
      ['DEL', '0.131.0%7F'],
      ['a non-release version', '0.131'],
      ['a path', '..%2F..%2Fetc%2Fpasswd'],
    ])('409s %s without a registry lookup or an error log', async (_label, query) => {
      vi.mocked(getRegisteredComponentVersion).mockClear();
      const error = vi.mocked(console.error);
      error.mockClear();

      const res = await downloadRoutes.request(`/download/windows/amd64?version=${query}`);

      expect(res.status).toBe(409);
      expect(getRegisteredComponentVersion).not.toHaveBeenCalled();
      expect(getPresignedUrl).not.toHaveBeenCalled();
      expect(getObjectStream).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    });
  });

  describe('github mode refuses a malformed ?version= before the registry lookup', () => {
    it.each([
      ['a NUL byte', '0.131.0%00'],
      ['a control character', '0.131.0%01'],
      ['DEL', '0.131.0%7F'],
      ['a path', '..%2F..%2Fetc%2Fpasswd'],
      ['a space inside', '0.131.0%20x'],
    ])('404s %s without a registry lookup or an error log', async (_label, query) => {
      vi.mocked(getRegisteredComponentVersion).mockClear();
      vi.mocked(getGithubAgentUrl).mockClear();
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      const res = await downloadRoutes.request(`/download/windows/amd64?version=${query}`);

      expect(res.status).toBe(404);
      expect(getRegisteredComponentVersion).not.toHaveBeenCalled();
      expect(getGithubAgentUrl).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    });
  });

  it('warns instead of silently serving when local mode cannot tell which build it holds', async () => {
    // Neither BINARY_VERSION nor BREEZE_VERSION set. Refusing would break a
    // deployment whose disk build IS the requested one, so we serve — but the
    // operator must be able to trace a later checksum failure back to here
    // rather than to an unrelated cause.
    vi.mocked(getBinarySource).mockReturnValue('local');
    vi.mocked(getGithubReleaseVersion).mockReturnValue('latest');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const res = await downloadRoutes.request(
      `/download/linux/amd64?version=${PINNED_VERSION}`,
    );

    // Not a 409: the guard could not be evaluated, so it must not fire.
    expect(res.status).toBe(404);
    expect(
      warn.mock.calls.some(
        ([msg]) =>
          typeof msg === 'string' && msg.includes('without being able to verify it'),
      ),
    ).toBe(true);
  });

  it('serves normally in local mode when the requested version matches the build', async () => {
    vi.mocked(getBinarySource).mockReturnValue('local');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    // No binary staged in this test env, so a 404 (not a 409) proves the
    // version guard let the request through to the normal disk path.
    const res = await downloadRoutes.request(
      `/download/linux/amd64?version=${ENV_VERSION}`,
    );

    expect(res.status).toBe(404);
  });
});

describe('S3 transport failures surface as 500, not a masked 404 (issue #1802)', () => {
  const originalAgentDir = process.env.AGENT_BINARY_DIR;
  const originalHelperDir = process.env.HELPER_BINARY_DIR;

  beforeEach(() => {
    // Point at non-existent dirs so any disk fallback would 404 — proving the
    // 500 comes from the S3 guard, not from a disk hit.
    process.env.AGENT_BINARY_DIR = '/tmp/breeze-nonexistent-agent-binaries';
    process.env.HELPER_BINARY_DIR = '/tmp/breeze-nonexistent-helper-binaries';
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(getBinarySource).mockReturnValue('local');
    vi.mocked(isS3Configured).mockReturnValue(true);
    vi.mocked(getPresignedUrl).mockRejectedValue(
      Object.assign(new Error('credentials expired'), { name: 'CredentialsProviderError' }),
    );
  });

  afterEach(() => {
    if (originalAgentDir === undefined) delete process.env.AGENT_BINARY_DIR;
    else process.env.AGENT_BINARY_DIR = originalAgentDir;
    if (originalHelperDir === undefined) delete process.env.HELPER_BINARY_DIR;
    else process.env.HELPER_BINARY_DIR = originalHelperDir;
    vi.restoreAllMocks();
    vi.mocked(getBinarySource).mockReset();
    vi.mocked(isS3Configured).mockReset();
    vi.mocked(getPresignedUrl).mockReset();
  });

  it.each([
    // watchdog streams from object storage instead of presigning (#7576) —
    // its transport-fault/NotFound cases live in the #7576 describe below.
    ['agent', '/download/linux/amd64', '[agent-download]'],
    ['user-helper', '/download/user-helper/windows/amd64', '[user-helper-download]'],
    ['backup', '/download/backup/linux/amd64', '[backup-download]'],
  ])('returns 500 for the %s route on a non-NotFound S3 error', async (_name, path, logTag) => {
    const res = await downloadRoutes.request(path);
    const body = await res.text();

    expect(res.status).toBe(500);
    expect(body).not.toContain('not available');
    expect(body).not.toContain('/tmp');
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining(`${logTag} S3 presign failed`),
      expect.anything(),
    );
  });

  it.each([
    ['agent', '/download/linux/amd64', '[agent-download]', 'NotFound'],
    ['user-helper', '/download/user-helper/windows/amd64', '[user-helper-download]', 'NotFound'],
    ['backup', '/download/backup/linux/amd64', '[backup-download]', 'NotFound'],
  ])(
    'still falls back to disk and 404s for the %s route when the S3 object genuinely does not exist',
    async (_name, path, logTag, errName) => {
      vi.mocked(getPresignedUrl).mockRejectedValue(
        Object.assign(new Error('missing'), { name: errName }),
      );
      const res = await downloadRoutes.request(path);

      expect(res.status).toBe(404);
      // The genuine miss must be a warn-level fall-through, never the 500 error path.
      expect(console.error).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining(`${logTag} S3 object missing`),
        expect.anything(),
      );
    },
  );

  it('treats an S3 error with no identifiable name as a transport fault (500), not a missing object', async () => {
    // The whole fix hinges on the conservative default: anything we cannot
    // positively classify as NotFound/NoSuchKey must surface as a 500, never be
    // swallowed by the disk fallback. A future refactor that defaulted unknown
    // errors to "not found" would silently reintroduce the #1802 masking bug —
    // this pins the boundary. A bare Error has name 'Error' (not NotFound).
    vi.mocked(getPresignedUrl).mockRejectedValue(new Error('opaque failure'));
    const res = await downloadRoutes.request('/download/linux/amd64');

    expect(res.status).toBe(500);
    expect(console.error).toHaveBeenCalled();
  });
});

describe('watchdog object-storage copies are served on the control-plane origin, never via a presigned redirect (#7576)', () => {
  // A hosted agent's first-install watchdog bootstrap (`service install`)
  // follows redirects only to GitHub release hosts and its own control plane.
  // A 302 to a presigned object-storage URL is refused as "release redirect to
  // untrusted origin", so the watchdog was never installed. The bytes must come
  // back on the route's own origin; integrity is still bound by the signed
  // release manifest the agent checks after the download.
  const originalAgentDir = process.env.AGENT_BINARY_DIR;
  const WATCHDOG_BYTES = Buffer.from('MZ-fake-watchdog-bytes-for-7576');
  const PRESIGNED = 'https://storage.example.test/bucket/key?X-Amz-Signature=abc';

  beforeEach(() => {
    process.env.AGENT_BINARY_DIR = '/tmp/breeze-nonexistent-agent-binaries-7576';
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(getBinarySource).mockReturnValue('local');
    vi.mocked(isS3Configured).mockReturnValue(true);
    vi.mocked(getPresignedUrl).mockResolvedValue(PRESIGNED);
  });

  afterEach(() => {
    if (originalAgentDir === undefined) delete process.env.AGENT_BINARY_DIR;
    else process.env.AGENT_BINARY_DIR = originalAgentDir;
    vi.restoreAllMocks();
    vi.mocked(getBinarySource).mockReset();
    vi.mocked(isS3Configured).mockReset();
    vi.mocked(getPresignedUrl).mockReset();
    vi.mocked(getObjectStream).mockReset();
  });

  it('streams the watchdog object on this origin with its exact bytes and length', async () => {
    vi.mocked(getObjectStream).mockResolvedValue({
      body: Readable.from([WATCHDOG_BYTES]),
      contentLength: WATCHDOG_BYTES.length,
    });

    const res = await downloadRoutes.request('/download/watchdog/windows/amd64');

    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
    expect(res.headers.get('content-length')).toBe(String(WATCHDOG_BYTES.length));
    expect(res.headers.get('content-disposition')).toContain('breeze-watchdog-windows-amd64.exe');
    expect(Buffer.from(await res.arrayBuffer()).equals(WATCHDOG_BYTES)).toBe(true);
    // The same key the presign path used: the agent store's prefix (#7515).
    expect(getObjectStream).toHaveBeenCalledWith('agent/breeze-watchdog-windows-amd64.exe', expect.any(AbortSignal));
    expect(getPresignedUrl).not.toHaveBeenCalled();
  });

  it('omits Content-Length rather than guessing when object storage does not report one', async () => {
    vi.mocked(getObjectStream).mockResolvedValue({
      body: Readable.from([WATCHDOG_BYTES]),
      contentLength: null,
    });

    const res = await downloadRoutes.request('/download/watchdog/linux/amd64');

    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBeNull();
    expect(Buffer.from(await res.arrayBuffer()).equals(WATCHDOG_BYTES)).toBe(true);
  });

  it('falls back to disk (404 here) when the object is genuinely absent', async () => {
    vi.mocked(getObjectStream).mockResolvedValue({ body: null, contentLength: null });

    const res = await downloadRoutes.request('/download/watchdog/linux/amd64');

    expect(res.status).toBe(404);
    expect(console.error).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('[watchdog-download] S3 object missing'),
    );
    expect(getPresignedUrl).not.toHaveBeenCalled();
  });

  it('returns 500 on an object-storage transport fault instead of masking it as a disk 404', async () => {
    vi.mocked(getObjectStream).mockRejectedValue(
      Object.assign(new Error('credentials expired'), { name: 'CredentialsProviderError' }),
    );

    const res = await downloadRoutes.request('/download/watchdog/linux/amd64');
    const body = await res.text();

    expect(res.status).toBe(500);
    expect(body).not.toContain('not available');
    expect(body).not.toContain('/tmp');
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('[watchdog-download] S3 fetch failed'),
      expect.anything(),
    );
    expect(getPresignedUrl).not.toHaveBeenCalled();
  });

  function failingBody(err: Error): Readable {
    let sent = false;
    return new Readable({
      read() {
        if (!sent) {
          sent = true;
          this.push(WATCHDOG_BYTES);
          return;
        }
        this.destroy(err);
      },
    });
  }

  it('logs an object-storage fault that breaks the stream mid-body', async () => {
    vi.mocked(getObjectStream).mockResolvedValue({
      body: failingBody(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' })),
      contentLength: WATCHDOG_BYTES.length * 2,
    });

    const res = await downloadRoutes.request('/download/watchdog/linux/amd64');
    expect(res.status).toBe(200);
    await expect(res.arrayBuffer()).rejects.toThrow();

    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('[watchdog-download] S3 stream error'),
      expect.anything(),
    );
  });

  it('does not report a client hang-up (AbortError) as an object-storage fault', async () => {
    vi.mocked(getObjectStream).mockResolvedValue({
      body: failingBody(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })),
      contentLength: WATCHDOG_BYTES.length * 2,
    });

    const res = await downloadRoutes.request('/download/watchdog/linux/amd64');
    await res.arrayBuffer().catch(() => undefined);

    expect(console.error).not.toHaveBeenCalled();
  });

  it.each([
    ['agent', '/download/linux/amd64'],
    ['user-helper', '/download/user-helper/windows/amd64'],
    ['backup', '/download/backup/linux/amd64'],
  ])('leaves the %s route on the presigned redirect (bandwidth offload unchanged)', async (_name, path) => {
    const res = await downloadRoutes.request(path);

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(PRESIGNED);
    expect(getObjectStream).not.toHaveBeenCalled();
  });
});

describe('public agent .pkg downloads — per-arch serving', () => {
  const originalAgentDir = process.env.AGENT_BINARY_DIR;
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'breeze-pkg-'));
    process.env.AGENT_BINARY_DIR = tmp;
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(getBinarySource).mockReturnValue('local');
    vi.mocked(isS3Configured).mockReturnValue(false);
    fetchVerifiedMacosPkgMock.mockImplementation(async (arch: 'amd64' | 'arm64') => {
      const buffer = Buffer.from(`${arch.toUpperCase()}-PKG-BODY`);
      return {
        buffer,
        artifact: {
          assetName: `breeze-agent-darwin-${arch}.pkg`,
          sha256: 'a'.repeat(64),
          size: buffer.length,
          release: 'v1.2.3',
          repository: 'lanternops/breeze',
          platformTrust: 'macos-developer-id-notarization-required',
          intendedUse: null,
          edition: 'self-host',
          signingIdentity: 'Developer ID Installer: LanternOps LLC (D8W6N2JYMA)',
          signingTeamId: 'D8W6N2JYMA',
        },
      };
    });
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    if (originalAgentDir === undefined) delete process.env.AGENT_BINARY_DIR;
    else process.env.AGENT_BINARY_DIR = originalAgentDir;
    vi.restoreAllMocks();
    vi.mocked(getBinarySource).mockReset();
    vi.mocked(isS3Configured).mockReset();
    vi.mocked(getPresignedUrl).mockReset();
    fetchVerifiedMacosPkgMock.mockReset();
  });

  it('serves amd64 and arm64 as DISTINCT packages (the Bad CPU type regression guard)', async () => {
    const amd = await downloadRoutes.request('/download/darwin/amd64/pkg');
    const arm = await downloadRoutes.request('/download/darwin/arm64/pkg');

    expect(amd.status).toBe(200);
    expect(arm.status).toBe(200);
    expect(amd.headers.get('content-disposition')).toContain('breeze-agent-darwin-amd64.pkg');
    expect(arm.headers.get('content-disposition')).toContain('breeze-agent-darwin-arm64.pkg');

    const amdBody = await amd.text();
    const armBody = await arm.text();
    expect(amdBody).toBe('AMD64-PKG-BODY');
    expect(armBody).toBe('ARM64-PKG-BODY');
    expect(amdBody).not.toBe(armBody);
  });

  it('proxies verified bytes instead of redirecting in GitHub mode', async () => {
    vi.mocked(getBinarySource).mockReturnValue('github');

    const res = await downloadRoutes.request('/download/darwin/amd64/pkg');

    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
    expect(res.headers.get('x-breeze-artifact-sha256')).toBe('a'.repeat(64));
    expect(res.headers.get('x-breeze-macos-team-id')).toBe('D8W6N2JYMA');
    expect(await res.text()).toBe('AMD64-PKG-BODY');
  });

  it('never issues a presigned S3 redirect for a privileged package', async () => {
    vi.mocked(isS3Configured).mockReturnValue(true);

    const res = await downloadRoutes.request('/download/darwin/arm64/pkg');

    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
    expect(getPresignedUrl).not.toHaveBeenCalled();
  });

  it('fails closed with a sanitized response when release verification fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    fetchVerifiedMacosPkgMock.mockRejectedValue(new Error('digest mismatch at /private/path'));

    const res = await downloadRoutes.request('/download/darwin/amd64/pkg');
    const body = await res.text();

    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('30');
    expect(body).not.toContain('digest mismatch');
    expect(body).not.toContain('/private/path');
  });

  // This route is exempt from the global limiter (the whole
  // /api/v1/agents/ prefix is skipped) and had no route-level limiter of
  // its own — an anonymous caller could pull the cached (up to
  // MAX_MACOS_INSTALLER_BYTES) package as fast as the network allowed.
  it('rate-limits the public .pkg download per client IP', async () => {
    rateLimiterMock.mockResolvedValueOnce({ allowed: false, remaining: 0, resetAt: new Date() });

    const res = await downloadRoutes.request('/download/darwin/amd64/pkg');

    expect(res.status).toBe(429);
    expect(fetchVerifiedMacosPkgMock).not.toHaveBeenCalled();
    expect(rateLimiterMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('public-pkg-download:'),
      expect.any(Number),
      expect.any(Number),
    );
  });

  it('fails closed (503) when Redis is unavailable for the rate limiter', async () => {
    const { getRedis } = await import('../../services');
    vi.mocked(getRedis).mockReturnValueOnce(null);

    const res = await downloadRoutes.request('/download/darwin/amd64/pkg');

    expect(res.status).toBe(503);
    expect(fetchVerifiedMacosPkgMock).not.toHaveBeenCalled();
  });

  // Serving `new Uint8Array(buffer)` copies the whole (shared, cached)
  // artifact into a fresh buffer per response. Streaming the same
  // underlying bytes must still deliver byte-identical content to the
  // client — this pins that the switch to Readable.from(buffer) didn't
  // change what's on the wire.
  it('streams the cached artifact rather than duplicating it, with identical bytes on the wire', async () => {
    const res = await downloadRoutes.request('/download/darwin/amd64/pkg');
    expect(res.status).toBe(200);
    expect(res.body).not.toBeNull();
    const body = await res.text();
    expect(body).toBe('AMD64-PKG-BODY');
    expect(res.headers.get('content-length')).toBe(String(Buffer.byteLength('AMD64-PKG-BODY')));
  });
});

describe('public Helper installer downloads — manifest-verified serving', () => {
  // Filenames the test-wide binarySource mock (top of file) assigns
  // HELPER_FILENAMES — deliberately NOT the real production names, so
  // assertions here match what the route actually looks up in this suite.
  const MOCK_HELPER_FILENAMES: Record<string, string> = {
    linux: 'breeze-desktop-helper-linux-amd64',
    darwin: 'breeze-desktop-helper-darwin',
    windows: 'breeze-desktop-helper-windows.exe',
  };

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    fetchVerifiedHelperInstallerMock.mockClear();
    fetchVerifiedHelperInstallerMock.mockImplementation(async (os: string) => {
      const buffer = Buffer.from(`${os.toUpperCase()}-HELPER-BODY`);
      return {
        buffer,
        artifact: {
          assetName: MOCK_HELPER_FILENAMES[os],
          sha256: 'b'.repeat(64),
          size: buffer.length,
          release: 'v1.2.3',
          repository: 'lanternops/breeze',
          platformTrust: null,
          intendedUse: null,
          edition: 'self-host',
          signingIdentity: null,
          signingTeamId: null,
        },
      };
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fetchVerifiedHelperInstallerMock.mockReset();
  });

  it('rejects invalid OS/arch before ever calling the verified fetch', async () => {
    const badOs = await downloadRoutes.request('/download/helper/solaris/amd64');
    expect(badOs.status).toBe(400);
    const badArch = await downloadRoutes.request('/download/helper/linux/sparc');
    expect(badArch.status).toBe(400);
    expect(fetchVerifiedHelperInstallerMock).not.toHaveBeenCalled();
  });

  it('serves manifest-verified bytes with the artifact headers, not a redirect', async () => {
    const res = await downloadRoutes.request('/download/helper/darwin/amd64');

    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
    expect(res.headers.get('content-disposition')).toContain(MOCK_HELPER_FILENAMES.darwin);
    expect(res.headers.get('x-breeze-artifact-sha256')).toBe('b'.repeat(64));
    expect(await res.text()).toBe('DARWIN-HELPER-BODY');
    expect(fetchVerifiedHelperInstallerMock).toHaveBeenCalledWith('darwin');
  });

  it('serves the OS-appropriate installer for windows and linux too', async () => {
    const win = await downloadRoutes.request('/download/helper/windows/amd64');
    expect(win.status).toBe(200);
    expect(win.headers.get('content-disposition')).toContain(MOCK_HELPER_FILENAMES.windows);

    const linux = await downloadRoutes.request('/download/helper/linux/amd64');
    expect(linux.status).toBe(200);
    expect(linux.headers.get('content-disposition')).toContain(MOCK_HELPER_FILENAMES.linux);
  });

  it('fails closed (503) with a sanitized body when manifest verification fails — the core regression guard', async () => {
    // The route verifies the hash/manifest at serve time: any verification
    // failure refuses to serve rather than falling back to unverified bytes.
    fetchVerifiedHelperInstallerMock.mockRejectedValue(new Error('digest mismatch at /private/path'));

    const res = await downloadRoutes.request('/download/helper/darwin/amd64');
    const body = await res.text();

    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('30');
    expect(body).not.toContain('digest mismatch');
    expect(body).not.toContain('/private/path');
  });

  it('never falls back to a GitHub redirect or S3 presign for the helper installer', async () => {
    vi.mocked(getBinarySource).mockReturnValue('github');
    vi.mocked(isS3Configured).mockReturnValue(true);

    const res = await downloadRoutes.request('/download/helper/darwin/amd64');

    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
    expect(getPresignedUrl).not.toHaveBeenCalled();

    vi.mocked(getBinarySource).mockReturnValue('local');
    vi.mocked(isS3Configured).mockReturnValue(false);
  });
});

describe('GET /install.sh — generated installer script', () => {
  async function fetchScript(): Promise<string> {
    const res = await downloadRoutes.request('/install.sh');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    return res.text();
  }

  it('requires authenticated transport for non-loopback macOS package downloads', async () => {
    const script = await fetchScript();
    expect(script).toContain('macOS privileged installer downloads require HTTPS');
    expect(script).toContain('http://127.0.0.1:*');
  });

  it('does not derive the production server URL from the request host', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalBreezeServer = process.env.BREEZE_SERVER;
    const originalPublicApiUrl = process.env.PUBLIC_API_URL;
    const originalApiUrl = process.env.API_URL;
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.BREEZE_SERVER;
      delete process.env.PUBLIC_API_URL;
      delete process.env.API_URL;

      const res = await downloadRoutes.request('https://attacker.example/install.sh');
      const body = await res.text();

      expect(res.status).toBe(503);
      expect(body).not.toContain('attacker.example');
      expect(body).not.toContain('https://attacker.example');
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
      if (originalBreezeServer === undefined) delete process.env.BREEZE_SERVER;
      else process.env.BREEZE_SERVER = originalBreezeServer;
      if (originalPublicApiUrl === undefined) delete process.env.PUBLIC_API_URL;
      else process.env.PUBLIC_API_URL = originalPublicApiUrl;
      if (originalApiUrl === undefined) delete process.env.API_URL;
      else process.env.API_URL = originalApiUrl;
    }
  });

  it('is valid bash (bash -n syntax check)', async () => {
    const script = await fetchScript();
    const tmp = mkdtempSync(join(tmpdir(), 'breeze-install-sh-'));
    const file = join(tmp, 'install.sh');
    try {
      writeFileSync(file, script);
      // Throws (failing the test) on any syntax error.
      execFileSync('bash', ['-n', file]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('restores the SELinux context on the installed Linux binary (issue #1389)', async () => {
    const script = await fetchScript();
    // Without this, the binary keeps the mktemp user_tmp_t label after the mv
    // and systemd fails to exec it (203/EXEC) on SELinux-enforcing hosts. The
    // restorecon must be guarded so it is a no-op on non-SELinux systems.
    expect(script).toContain('command -v restorecon');
    expect(script).toMatch(/restorecon -v "\$INSTALL_DIR\/\$BINARY_NAME"/);
  });

  it('fetches and installs breeze-backup as a non-fatal post-agent-install step', async () => {
    const script = await fetchScript();
    // Metadata + download URLs target component=backup and the dedicated
    // /download/backup/:os/:arch route.
    expect(script).toContain(
      'BACKUP_VERSION_METADATA_URL="${BREEZE_SERVER}/api/v1/agent-versions/latest?platform=${OS}&arch=${ARCH}&component=backup"',
    );
    expect(script).toContain(
      'BACKUP_DOWNLOAD_URL="${BREEZE_SERVER}/api/v1/agents/download/backup/${OS}/${ARCH}"',
    );
    // The whole step is wrapped as the test of an `if`, so a failure inside
    // (fatal calls exit) only aborts the subshell — the surrounding `if`
    // catches it and prints a warning instead of aborting the install.
    expect(script).toMatch(/if \(\s*\n\s*BACKUP_METADATA_FILE=/);
    expect(script).toContain(
      'warn "breeze-backup helper could not be installed; backups will not run until it is present"',
    );
    // Staged beside the target and renamed over it (#13359).
    expect(script).toContain('BACKUP_STAGED="$(mktemp "$INSTALL_DIR/.breeze-backup.XXXXXX")"');
    expect(script).toContain('chmod 755 "$BACKUP_STAGED"');
    expect(script).toContain('mv -f "$BACKUP_STAGED" "$INSTALL_DIR/breeze-backup"');
    expect(script).toMatch(/restorecon -v "\$INSTALL_DIR\/breeze-backup"/);
    // Must appear after the agent binary is confirmed installed.
    const agentInstalledIdx = script.indexOf('success "Installed $INSTALL_DIR/$BINARY_NAME"');
    const backupStepIdx = script.indexOf('Install breeze-backup (non-fatal)');
    expect(agentInstalledIdx).toBeGreaterThan(-1);
    expect(backupStepIdx).toBeGreaterThan(agentInstalledIdx);
  });

  it('never appends the deprecated --site-id to the enroll command (#8474)', async () => {
    const script = await fetchScript();
    // Positive anchor: both the darwin and linux enroll blocks still exist.
    expect(script.match(/ENROLL_ARGS=\(enroll --server "\$BREEZE_SERVER"\)/g)).toHaveLength(2);
    // The arg parser keeps a `--site-id)` case (accept and ignore); no other
    // `--site-id` may remain on any ENROLL_ARGS or enroll line.
    expect(script).not.toMatch(/ENROLL_ARGS[^\n]*--site-id/);
    expect(script).not.toMatch(/enroll[^\n]*--site-id/);
  });

  it('accepts a --token argument for enrollment-key based enrollment', async () => {
    const script = await fetchScript();
    // Argument parser handles --token; the script's own $BREEZE_ENROLL_TOKEN
    // variable then carries it (the flow the Add Device UI uses).
    expect(script).toContain('--token)');
    expect(script.match(/ENROLL_ARGS=\(enroll --server "\$BREEZE_SERVER"\)/g)).toHaveLength(2);
    // The token and secret must never be appended to ENROLL_ARGS (argv) — see
    // the next assertion — and the enroll invocation that consumes them via
    // environment variables must appear in BOTH the darwin and linux
    // branches — a single match means one platform lost enrollment.
    expect(script).not.toContain('ENROLL_ARGS+=("$BREEZE_ENROLL_TOKEN")');
    expect(script).not.toContain('--enrollment-secret "$BREEZE_ENROLLMENT_SECRET"');
    expect(
      script.match(
        /BREEZE_AGENT_ENROLLMENT_KEY="\$BREEZE_ENROLL_TOKEN" BREEZE_AGENT_ENROLLMENT_SECRET="\$BREEZE_ENROLLMENT_SECRET"/g,
      ),
    ).toHaveLength(2);
  });

  it('never places the enrollment token or secret in the enroll command argv', async () => {
    const script = await fetchScript();
    // The token/secret must reach breeze-agent only via environment
    // variables scoped to the enroll invocation, never as CLI arguments —
    // another local account can read a process's argv but not its
    // environment.
    expect(script).not.toMatch(/ENROLL_ARGS\+=\(\s*"\$BREEZE_ENROLL_TOKEN"/);
    expect(script).not.toMatch(/ENROLL_ARGS\+=\(--enrollment-secret/);
  });

  it('requires the enrollment token, treating --enrollment-secret as a supplement', async () => {
    const script = await fetchScript();
    // The token is mandatory end-to-end (agent `enroll` takes it as a required
    // positional arg; the server resolves the org/site from it). The validation
    // must gate on the token alone, NOT on "token OR secret" — a secret-only
    // invocation used to pass here and then die at the last step with cobra's
    // "accepts 1 arg(s), received 0".
    expect(script).toContain('An enrollment token is required. Pass --token TOKEN');
    // The old token-OR-secret acceptance must be gone.
    expect(script).not.toContain('-z "$BREEZE_ENROLL_TOKEN" && -z "$BREEZE_ENROLLMENT_SECRET"');
    expect(script).not.toContain('An enrollment credential is required');
    expect(script).not.toContain('BREEZE_ENROLLMENT_SECRET is required');
  });

  it('pre-flights connectivity via the /api version-metadata endpoint, not apex /health', async () => {
    const script = await fetchScript();
    // Probes an /api/* path the install actually depends on. A reverse proxy
    // that forwards /api/* but not bare /health must not false-abort the
    // install (#1470), so the pre-flight must NOT hit /health.
    expect(script).toContain('"$VERSION_METADATA_URL"');
    expect(script).toContain('agent-versions/latest');
    // The probe must not target apex /health (the #1470 regression).
    expect(script).not.toContain('"$BREEZE_SERVER/health"');
    expect(script).toContain('Cannot reach the Breeze');
  });

  it('diagnoses TLS failures distinctly from generic unreachability', async () => {
    const script = await fetchScript();
    // curl exit 60 (cert verify) / 35 (handshake) are the signature of both
    // self-signed-cert misconfigurations and TLS-intercepting middleboxes —
    // "check DNS/firewall" would be the wrong advice for either.
    expect(script).toContain('TLS problem connecting to');
  });

  it('flags intercepted responses (captive portal / wrong responder) distinctly', async () => {
    const script = await fetchScript();
    // A 200 whose body is HTML almost always means an intercepting device
    // answered (captive portal, router, web filter) — the guest-VLAN field
    // report behind this feature. The message must say so instead of letting
    // `installer` fail cryptically.
    expect(script).toContain('captive portal');
  });

  it('documents --token usage in the script header', async () => {
    const script = await fetchScript();
    expect(script).toContain('--token YOUR_ENROLLMENT_TOKEN');
  });
});

describe('GET /install.ps1 — generated Windows installer', () => {
  it('uses the request origin in development when no server URL is configured', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalBreezeServer = process.env.BREEZE_SERVER;
    const originalPublicApiUrl = process.env.PUBLIC_API_URL;
    const originalApiUrl = process.env.API_URL;
    process.env.NODE_ENV = 'development';
    delete process.env.BREEZE_SERVER;
    delete process.env.PUBLIC_API_URL;
    delete process.env.API_URL;

    try {
      const res = await downloadRoutes.request('http://lan-host:3001/install.ps1');
      const script = await res.text();

      expect(res.status).toBe(200);
      expect(script).toContain("$serverUrl = 'http://lan-host:3001'");
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
      if (originalBreezeServer === undefined) delete process.env.BREEZE_SERVER;
      else process.env.BREEZE_SERVER = originalBreezeServer;
      if (originalPublicApiUrl === undefined) delete process.env.PUBLIC_API_URL;
      else process.env.PUBLIC_API_URL = originalPublicApiUrl;
      if (originalApiUrl === undefined) delete process.env.API_URL;
      else process.env.API_URL = originalApiUrl;
    }
  });

  it('serves a credential-free function from the configured HTTP or HTTPS server URL', async () => {
    const originalBreezeServer = process.env.BREEZE_SERVER;
    const originalPublicApiUrl = process.env.PUBLIC_API_URL;
    const originalApiUrl = process.env.API_URL;
    process.env.BREEZE_SERVER = 'https://internal.example.net';
    process.env.PUBLIC_API_URL = 'http://rmm.example.com:3001///';
    delete process.env.API_URL;

    try {
      const res = await downloadRoutes.request('/install.ps1');
      const bytes = await res.arrayBuffer();
      const script = new TextDecoder().decode(bytes);

      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(res.headers.get('cache-control')).toBe('no-store, no-transform');
      expect(script).toMatch(/^function Install-BreezeAgent\s*\{/);
      expect(script).toContain('param(');
      expect(script).toContain('[string]$Token');
      expect(script).toContain('[string]$EnrollmentSecret');
      expect(script).toContain("$serverUrl = 'http://rmm.example.com:3001'");
      expect(script).toContain('$serverUrl/api/v1/agent-versions/latest?platform=windows&arch=amd64&component=agent');
      expect(script).toContain('$serverUrl/api/v1/agents/download/windows/amd64');
      expect(script).not.toContain('enroll_abc123');
      expect(script).not.toContain('Install-BreezeAgent -Token');
      expect(script).not.toMatch(/ServerCertificateValidationCallback|SkipCertificateCheck/);
      expect(script).not.toContain('github.com');
      expect(script).not.toMatch(/\bservice\s+start\b/i);
      expect(script).not.toMatch(/-OutFile\s+['"]?breeze-agent\.exe\b|\$pwd/i);
      expect(script).toContain('breeze-install-$guid');
      expect(script).not.toMatch(/New-Item[^\r\n]*-Force/i);

      const knownDriveQualifiedPrefixes = new Set([
        'env', 'global', 'script', 'local', 'private', 'function', 'variable', 'alias',
        'cert', 'hklm', 'hkcu', 'hkcr', 'hkey_local_machine', 'hkey_current_user', 'wsman',
      ]);
      const offenders: string[] = [];
      for (const doubleQuoted of script.match(/"(?:[^"\\]|\\.)*"/g) ?? []) {
        for (const match of doubleQuoted.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*):/g)) {
          if (!knownDriveQualifiedPrefixes.has(match[1]?.toLowerCase() ?? '')) offenders.push(`${match[0]} in ${doubleQuoted}`);
        }
      }
      expect(offenders).toEqual([]);
    } finally {
      if (originalBreezeServer === undefined) delete process.env.BREEZE_SERVER;
      else process.env.BREEZE_SERVER = originalBreezeServer;
      if (originalPublicApiUrl === undefined) delete process.env.PUBLIC_API_URL;
      else process.env.PUBLIC_API_URL = originalPublicApiUrl;
      if (originalApiUrl === undefined) delete process.env.API_URL;
      else process.env.API_URL = originalApiUrl;
    }
  });

  it('doubles every PowerShell single-quote variant in the embedded server URL', () => {
    for (const quote of ["'", '\u2018', '\u2019', '\u201a', '\u201b']) {
      expect(generateWindowsInstallScript(`https://rmm.example/${quote}x`))
        .toContain(`$serverUrl = 'https://rmm.example/${quote}${quote}x'`);
    }
  });

  it('keeps the Windows install safeguards and their failure messages in the generated function', async () => {
    const originalPublicApiUrl = process.env.PUBLIC_API_URL;
    process.env.PUBLIC_API_URL = 'https://rmm.example.com';

    try {
      const res = await downloadRoutes.request('/install.ps1');
      const script = await res.text();

      expect(res.status).toBe(200);
      expect(script).toContain('$osv.Major -lt 10');
      expect(script).toContain('Windows 10 or Windows Server 2016 or later is required');
      expect(script.indexOf('$osv.Major -lt 10')).toBeLessThan(script.indexOf('Invoke-RestMethod'));
      expect(script).toContain('[Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12');
      expect(script).toContain('New-Item -ItemType Directory');
      expect(script).toContain('[guid]::NewGuid()');
      expect(script).toContain('/inheritance:r');
      expect(script).toContain('S-1-5-18');
      expect(script).toContain('icacls $d');
      expect(script).toContain('if ($LASTEXITCODE -ne 0)');
      expect(script).toContain('0x4D');
      expect(script).toContain('0x5A');
      expect(script).toContain('Get-AuthenticodeSignature');
      expect(script).toContain("$sig.Status -ne 'NotSigned' -and $sig.Status -ne 'Valid'");
      expect(script).toContain("$expectedSha -notmatch '^[A-Fa-f0-9]{64}$'");
      expect(script).toContain('[string]::IsNullOrWhiteSpace($version)');
      expect(script).toContain('Get-FileHash -Algorithm SHA256');
      expect(script).toContain('[uri]::EscapeDataString($version)');
      // Order, not just presence: each safeguard must run before the step it guards.
      const at = (code: string) => {
        const index = script.indexOf(code);
        expect(index, code).toBeGreaterThanOrEqual(0);
        return index;
      };
      const download = at('Save-BreezeDownload -Uri $downloadUrl -OutFile $exe');
      const runAgent = at('& $exe @enrollArgs');
      expect(at('New-Item -ItemType Directory -Path $d')).toBeLessThan(at('icacls $d'));
      expect(at('icacls $d')).toBeLessThan(download);
      expect(download).toBeLessThan(at('        throw\n    }'));
      expect(at('        throw\n    }')).toBeLessThan(at('[IO.File]::ReadAllBytes($exe)'));
      expect(at('$b[0] -ne 0x4D -or $b[1] -ne 0x5A')).toBeLessThan(runAgent);
      expect(at('Get-AuthenticodeSignature $exe')).toBeLessThan(runAgent);
      expect(script.indexOf('Get-FileHash')).toBeLessThan(script.indexOf('& $exe @enrollArgs'));
      expect(script.indexOf('& $exe @enrollArgs')).toBeLessThan(script.indexOf('& $exe service install'));
      expect(script.match(/if \(\$LASTEXITCODE\) \{\s+throw/g)).toHaveLength(2);
      // #8868: the metadata fetch failure keeps the underlying exception
      // (e.g. a TLS handshake answered by a web filter) and names the likely cause.
      expect(script).toContain(
        'Breeze: could not fetch release integrity metadata from $serverUrl ($($_.Exception.GetBaseException().Message)) - a captive portal or web filter may be intercepting this network; refusing to install without a trusted checksum',
      );
      expect(script).toContain('Breeze: release metadata did not include a valid SHA-256 checksum - refusing to install');
      expect(script).toContain('Breeze: release metadata did not include a version - refusing to install without a pinned download');
      expect(script).toContain('Breeze: downloaded file is not a Windows executable - a captive portal or web filter may be intercepting this network');
      expect(script).toContain('Breeze: downloaded agent binary checksum does not match the server\'s release metadata - refusing to install');
      expect(script).toContain('remote certificate is invalid|establish trust relationship for the SSL/TLS');
      expect(script).toContain('Breeze: this machine rejected the TLS certificate of $serverUrl');
      expect(script).toContain('Cert:\\LocalMachine\\Root');
      expect(script).toContain('matches the server name and has not expired');
      expect(script).toContain('throw\n    }');
      expect(script).toContain('Breeze: enrollment failed (exit code $LASTEXITCODE)');
      expect(script).toContain('Breeze: service install failed (exit code $LASTEXITCODE)');
      expect(script).not.toMatch(/\[string\]\$Server\b/);
      expect(script).not.toContain('$env:BREEZE_ENROLL_TOKEN');
    } finally {
      if (originalPublicApiUrl === undefined) delete process.env.PUBLIC_API_URL;
      else process.env.PUBLIC_API_URL = originalPublicApiUrl;
    }
  });

  it('uses its own public-download bucket and does not cache rate-limit errors', async () => {
    const originalPublicApiUrl = process.env.PUBLIC_API_URL;
    process.env.PUBLIC_API_URL = 'https://rmm.example.com';

    try {
      const unix = await downloadRoutes.request('/install.sh');
      const windows = await downloadRoutes.request('/install.ps1');
      const bucketKeys = rateLimiterMock.mock.calls.map((call) => call[1]);

      expect(unix.status).toBe(200);
      expect(windows.status).toBe(200);
      expect(bucketKeys[0]).toContain('install-script-download');
      expect(bucketKeys[1]).toContain('windows-install-script-download');
      expect(bucketKeys[0]).not.toBe(bucketKeys[1]);

      rateLimiterMock.mockImplementationOnce(async () => ({ allowed: false, remaining: 0, resetAt: new Date() }));
      const limited = await downloadRoutes.request('/install.ps1');
      expect(limited.status).toBe(429);
      expect(limited.headers.get('cache-control')).toBe('no-store');
    } finally {
      if (originalPublicApiUrl === undefined) delete process.env.PUBLIC_API_URL;
      else process.env.PUBLIC_API_URL = originalPublicApiUrl;
    }
  });

  it('does not cache configuration errors or derive a production URL from the request host', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalBreezeServer = process.env.BREEZE_SERVER;
    const originalPublicApiUrl = process.env.PUBLIC_API_URL;
    const originalApiUrl = process.env.API_URL;

    try {
      process.env.NODE_ENV = 'production';
      delete process.env.BREEZE_SERVER;
      delete process.env.PUBLIC_API_URL;
      delete process.env.API_URL;

      const res = await downloadRoutes.request('https://attacker.example/install.ps1');
      const body = await res.text();

      expect(res.status).toBe(503);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(body).not.toContain('attacker.example');
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
      if (originalBreezeServer === undefined) delete process.env.BREEZE_SERVER;
      else process.env.BREEZE_SERVER = originalBreezeServer;
      if (originalPublicApiUrl === undefined) delete process.env.PUBLIC_API_URL;
      else process.env.PUBLIC_API_URL = originalPublicApiUrl;
      if (originalApiUrl === undefined) delete process.env.API_URL;
      else process.env.API_URL = originalApiUrl;
    }
  });
});

describe('install.sh — Linux data dir, breeze group and agent version floor (#9566)', () => {
  async function fetchScript(): Promise<string> {
    const res = await downloadRoutes.request('/install.sh');
    return res.text();
  }

  it('creates /var/lib/breeze and the breeze group before enrolling', async () => {
    const script = await fetchScript();
    const mkdirAt = script.indexOf('mkdir -p /var/lib/breeze');
    const groupAt = script.indexOf('groupadd --system breeze');
    const enrollAt = script.indexOf('# ----- Enroll agent -----');
    expect(mkdirAt).toBeGreaterThan(-1);
    expect(groupAt).toBeGreaterThan(-1);
    expect(enrollAt).toBeGreaterThan(mkdirAt);
    expect(enrollAt).toBeGreaterThan(groupAt);
    expect(script).toContain('command -v groupadd');
  });

  it('explains version skew instead of leaving the bare cobra arity error', async () => {
    const script = await fetchScript();
    expect(script).toContain('MIN_AGENT_VERSION="0.118.0"');
    expect(script).toContain("older than this server's install flow");
    expect(script).toContain('Set BREEZE_VERSION on the server');
    // The check must run before the existing install is replaced.
    expect(script.indexOf('MIN_AGENT_VERSION="0.118.0"')).toBeLessThan(
      script.indexOf('# ----- Install binary -----'),
    );
  });

  describe('version floor, executed', () => {
    let tmp: string;
    beforeEach(() => {
      tmp = mkdtempSync(join(tmpdir(), 'breeze-minver-'));
    });
    afterEach(() => {
      rmSync(tmp, { recursive: true, force: true });
    });

    async function runFloor(versionOutput: string | null): Promise<{ code: number; output: string }> {
      const script = await fetchScript();
      const start = script.indexOf('MIN_AGENT_VERSION="0.118.0"');
      const end = script.indexOf('# ----- Stage the new binary beside the target');
      const block = script.slice(start, end);
      const bin = join(tmp, 'agent');
      writeFileSync(
        bin,
        versionOutput === null ? '#!/bin/sh\nexit 1\n' : `#!/bin/sh\necho '${versionOutput}'\n`,
        { mode: 0o755 },
      );
      const harness = join(tmp, 'harness.sh');
      writeFileSync(harness, `set -euo pipefail\nfatal() { echo "FATAL: $*"; exit 1; }\nTMPFILE='${bin}'\n${block}\necho PASSED\n`);
      return new Promise((resolve) => {
        execFile('bash', [harness], (err, stdout, stderr) => {
          resolve({ code: err && typeof err.code === 'number' ? err.code : err ? 1 : 0, output: `${stdout}${stderr}` });
        });
      });
    }

    it('fails clearly for an agent older than the floor', async () => {
      const r = await runFloor('Breeze Agent v0.117.9');
      expect(r.code).toBe(1);
      expect(r.output).toContain('FATAL');
      expect(r.output).toContain('v0.117.9');
      expect(r.output).toContain('BREEZE_VERSION');
    });

    it.each(['Breeze Agent v0.118.0', 'Breeze Agent v0.124.0', 'Breeze Agent v1.0.0', 'Breeze Agent v0.200.1', 'Breeze Agent v10.2.3'])(
      'lets %s through',
      async (out) => {
        const r = await runFloor(out);
        expect(r.code).toBe(0);
        expect(r.output).toContain('PASSED');
      },
    );

    it('lets unparseable or unexecutable versions through (conservative)', async () => {
      expect((await runFloor('Breeze Agent vdev')).output).toContain('PASSED');
      expect((await runFloor(null)).output).toContain('PASSED');
    });
  });
});

describe('install.sh — macOS enrolls with the binary the .pkg actually installed (#8778)', () => {
  // The .pkg (agent/installer/macos/install-location.sh) installs to
  // /Library/Breeze/bin when the agent is already there or /usr/local/bin is
  // unsafe for a root daemon, else to /usr/local/bin. install.sh used to
  // enroll with a hard-coded /usr/local/bin/breeze-agent. The resolver is run
  // here against temp directories standing in for the two real ones.
  let tmp: string;
  let legacy: string;
  let trusted: string;
  let fn: string;

  beforeEach(async () => {
    const res = await downloadRoutes.request('/install.sh');
    const script = await res.text();
    const m = script.match(/^resolve_macos_agent_bin\(\) \{[\s\S]*?^\}$/m);
    expect(m, 'install.sh defines resolve_macos_agent_bin').not.toBeNull();
    fn = m![0];
    tmp = mkdtempSync(join(tmpdir(), 'breeze-mac-bin-'));
    legacy = join(tmp, 'usr-local-bin');
    trusted = join(tmp, 'Library-Breeze-bin');
    mkdirSync(legacy);
    mkdirSync(trusted);
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function resolve(): { code: number; out: string } {
    const harness = `${fn}\nINSTALL_DIR='${legacy}'\nMACOS_TRUSTED_BIN_DIR='${trusted}'\nBINARY_NAME=breeze-agent\nresolve_macos_agent_bin`;
    try {
      return { code: 0, out: execFileSync('bash', ['-c', harness]).toString().trim() };
    } catch (e) {
      return { code: (e as { status?: number }).status ?? 1, out: '' };
    }
  }
  const agent = (dir: string) => writeFileSync(join(dir, 'breeze-agent'), '#!/bin/sh\n', { mode: 0o755 });

  it('uses /Library/Breeze/bin when the .pkg installed there (the reported case)', () => {
    agent(trusted);
    expect(resolve()).toEqual({ code: 0, out: join(trusted, 'breeze-agent') });
  });

  it('uses /usr/local/bin when the .pkg installed there', () => {
    agent(legacy);
    expect(resolve()).toEqual({ code: 0, out: join(legacy, 'breeze-agent') });
  });

  it('prefers /Library/Breeze/bin over a leftover pre-relocation /usr/local/bin copy', () => {
    agent(legacy);
    agent(trusted);
    expect(resolve()).toEqual({ code: 0, out: join(trusted, 'breeze-agent') });
  });

  it('fails when neither location has an executable agent', () => {
    expect(resolve().code).not.toBe(0);
  });

  it('enrolls through the resolved path, not a hard-coded /usr/local/bin', async () => {
    const res = await downloadRoutes.request('/install.sh');
    const script = await res.text();
    const mac = script.slice(script.indexOf('installer -pkg'), script.indexOf('Agent enrolled successfully'));
    expect(mac).toContain('MACOS_AGENT_BIN="$(resolve_macos_agent_bin)"');
    expect(mac).toContain('"$MACOS_AGENT_BIN" "${ENROLL_ARGS[@]}"');
    expect(mac).not.toContain('"$INSTALL_DIR/$BINARY_NAME" "${ENROLL_ARGS[@]}"');
  });
});

describe('GET /uninstall.sh — generated uninstaller script', () => {
  async function fetchScript(): Promise<string> {
    const res = await downloadRoutes.request('/uninstall.sh');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    expect(res.headers.get('content-disposition')).toBeNull();
    return res.text();
  }

  it('is valid bash (bash -n syntax check)', async () => {
    const script = await fetchScript();
    const tmp = mkdtempSync(join(tmpdir(), 'breeze-uninstall-sh-'));
    const file = join(tmp, 'uninstall.sh');
    try {
      writeFileSync(file, script);
      execFileSync('bash', ['-n', file]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('detects macOS and Linux instead of relying on separate scripts', async () => {
    const script = await fetchScript();
    expect(script).toContain('Darwin*) uninstall_macos');
    expect(script).toContain('Linux*) uninstall_linux');
    expect(script).toContain('breeze_bootout system/com.breeze.agent');
    expect(script).toContain('systemctl stop breeze-agent');
  });

  it('removes breeze-backup alongside the agent and watchdog binaries on both platforms', async () => {
    const script = await fetchScript();
    expect(script).toContain('BACKUP_BINARY="/usr/local/bin/breeze-backup"');

    const macosBlock = script.slice(
      script.indexOf('uninstall_macos()'),
      script.indexOf('uninstall_linux()'),
    );
    expect(macosBlock).toContain('breeze_remove_auxiliary || return 1');
    expect(script).toContain('/usr/local/bin/breeze-backup');

    const linuxStart = script.indexOf('uninstall_linux()');
    const linuxBlock = script.slice(
      linuxStart,
      script.indexOf('require_root', linuxStart),
    );
    expect(linuxBlock).toContain('rm -f "$BACKUP_BINARY"');
  });

  it('executes macOS package cleanup with intercepted endpoint commands', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'breeze-uninstall-exec-'));
    const calls = join(tmp, 'calls');
    try {
      for (const name of ['id', 'uname', 'launchctl', 'pkgutil', 'rm', 'rmdir', 'ps']) {
        let body = '#!/bin/sh\nprintf "%s %s\\n" "${0##*/}" "$*" >> "$FIXTURE_CALLS"\n';
        if (name === 'id') body += 'echo 0\n';
        if (name === 'uname') body += 'echo Darwin\n';
        if (name === 'ps') body += "printf '101 501 loginwindow\\n102 502 loginwindow\\n101 501 loginwindow\\n'\n";
        if (name === 'pkgutil') body += '[ "$1" != --pkgs ] || echo com.breeze.agent\n';
        writeFileSync(join(tmp, name), body, { mode: 0o755 });
      }
      const script = join(tmp, 'uninstall.sh');
      writeFileSync(script, await fetchScript());
      execFileSync('/bin/bash', [script], { env: { ...process.env, PATH: `${tmp}:/usr/bin:/bin`, FIXTURE_CALLS: calls } });
      const commands = readFileSync(calls, 'utf8');
      const ordered = [
        'launchctl bootout system/com.breeze.watchdog',
        'launchctl bootout gui/501/com.breeze.desktop-helper-user',
        'launchctl bootout gui/502/com.breeze.desktop-helper-user',
        'launchctl bootout pid/101/com.breeze.desktop-helper-loginwindow',
        'launchctl bootout pid/102/com.breeze.desktop-helper-loginwindow',
        'launchctl bootout system/com.breeze.agent',
        'pkgutil --forget com.breeze.agent',
      ];
      let previous = -1;
      for (const call of ordered) {
        expect(commands.indexOf(call)).toBeGreaterThan(previous);
        previous = commands.indexOf(call);
      }
      for (const binary of ['breeze-agent', 'breeze-watchdog', 'breeze-backup', 'breeze-desktop-helper']) {
        expect(commands).toContain(`/usr/local/bin/${binary}`);
        // #7831: both install locations, whichever one was live.
        expect(commands).toContain(`/Library/Breeze/bin/${binary}`);
      }
      // #7831: the empty trusted-dir tree goes, and a launchd disable left by
      // self_uninstall is cleared so a reinstall's bootstrap does not hit EIO 5.
      expect(commands).toContain('rmdir /Library/Breeze/pkg-staging /Library/Breeze/bin /Library/Breeze');
      expect(commands).toContain('launchctl enable system/com.breeze.agent');
      expect(commands).not.toContain('rm -rf');
      expect(commands).not.toContain('com.breeze.agent-user');
      expect(commands).not.toContain('com.breeze.helper');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('matches the checked-in web and agent script copies', async () => {
    const script = await fetchScript();
    const webScript = readFileSync(
      join(import.meta.dirname, '../../../../web/public/scripts/uninstall.sh'),
      'utf8',
    );
    const agentScript = readFileSync(
      join(import.meta.dirname, '../../../../../agent/scripts/install/uninstall.sh'),
      'utf8',
    );

    expect(script).toBe(webScript);
    expect(agentScript).toBe(webScript);
  });
});

describe('install.sh functional pre-flight behavior', () => {
  // Runs the real generated script with bash. An `id` PATH shim (always
  // prints 0, emulating `id -u` under root) makes the script's root check
  // pass so execution reaches the connectivity pre-flight. If the root check
  // ever stops using `id`, these tests fail on the root-check fatal — update
  // the shim to match.
  let tmp: string;
  let scriptFile: string;
  let shimDir: string;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'breeze-install-fn-'));
    scriptFile = join(tmp, 'install.sh');
    shimDir = join(tmp, 'bin');
    const res = await downloadRoutes.request('/install.sh');
    writeFileSync(scriptFile, await res.text());
    mkdirSync(shimDir);
    writeFileSync(join(shimDir, 'id'), '#!/bin/sh\necho 0\n', { mode: 0o755 });
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function runScript(
    args: string[],
  ): Promise<{ code: number; killed: boolean; output: string }> {
    return new Promise((resolve) => {
      execFile(
        'bash',
        [scriptFile, ...args],
        {
          env: {
            ...process.env,
            PATH: `${shimDir}:${process.env.PATH}`,
            // curl must hit 127.0.0.1 directly — a developer/CI proxy would
            // turn "connection refused" into a proxy response.
            no_proxy: '*',
            NO_PROXY: '*',
          },
          timeout: 30_000,
        },
        (err, stdout, stderr) => {
          const code = err && typeof err.code === 'number' ? err.code : err ? 1 : 0;
          // A timeout kill also lands here with code mapped to 1 — expose it
          // so "fails fast" tests can't pass on a script that printed the
          // right message but then hung.
          const killed = Boolean(err && (err.killed || err.signal));
          resolve({ code, killed, output: `${stdout}${stderr}` });
        },
      );
    });
  }

  it('fails fast with a clear message when the server is unreachable', async () => {
    // Port 1 on localhost → immediate connection refused.
    const { code, killed, output } = await runScript([
      '--server',
      'http://127.0.0.1:1',
      '--token',
      'tok',
    ]);
    expect(killed).toBe(false);
    expect(code).not.toBe(0);
    expect(output).toContain('Cannot reach the Breeze server');
    expect(output).toContain('no response');
  });

  it('flags a captive portal that answers 200 with a non-Breeze body', async () => {
    // The guest-VLAN field report: an intercepting device returns 200 HTML,
    // which previously sailed past `curl -f` and died inside `installer`.
    const portal = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>Guest network portal</body></html>');
    });
    await new Promise<void>((resolve) => portal.listen(0, '127.0.0.1', resolve));
    const { port } = portal.address() as AddressInfo;
    try {
      const { code, killed, output } = await runScript([
        '--server',
        `http://127.0.0.1:${port}`,
        '--token',
        'tok',
      ]);
      expect(killed).toBe(false);
      expect(code, output).not.toBe(0);
      expect(output).toContain('captive portal');
      expect(output).not.toContain('Downloading');
    } finally {
      portal.close();
    }
  });

  it('attributes an intercepted binary download to the network after a clean pre-flight', async () => {
    // A path-selective middlebox that allowlists the metadata endpoint (so the
    // pre-flight passes) but serves HTML where the binary/pkg should be. The
    // tampered download must still be rejected after the pre-flight — not
    // installed, and not blamed on Gatekeeper.
    const filter = createServer((req, res) => {
      if (req.url?.startsWith('/api/v1/agent-versions/latest')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: '1.2.3', downloadUrl: '/dl', checksum: 'a'.repeat(64) }));
      } else {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body>Filtered</body></html>');
      }
    });
    await new Promise<void>((resolve) => filter.listen(0, '127.0.0.1', resolve));
    const { port } = filter.address() as AddressInfo;
    try {
      const { code, killed, output } = await runScript([
        '--server',
        `http://127.0.0.1:${port}`,
        '--token',
        'tok',
      ]);
      expect(killed).toBe(false);
      expect(code).not.toBe(0);
      expect(output).toContain('Breeze server is reachable');
      // Past the clean pre-flight the tampered download is rejected: linux by the
      // checksum mismatch, macOS by the .pkg xar-magic interception guard.
      expect(output).toMatch(/Checksum verification failed|intercepting|authenticated installer metadata/);
      expect(output).not.toContain('Gatekeeper');
    } finally {
      filter.close();
    }
  });

  it('never invokes installer when an otherwise accepted pkg has the wrong Team ID', async () => {
    const pkg = Buffer.from('xar!synthetic-pkg');
    const digest = createHash('sha256').update(pkg).digest('hex');
    const marker = join(tmp, 'installer-ran');
    writeFileSync(join(shimDir, 'uname'), '#!/bin/sh\n[ "$1" = "-s" ] && echo Darwin || echo arm64\n', { mode: 0o755 });
    writeFileSync(join(shimDir, 'pkgutil'), '#!/bin/sh\necho "    1. Developer ID Installer: Other Publisher (AAAAAAAAAA)"\n', { mode: 0o755 });
    writeFileSync(join(shimDir, 'spctl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(shimDir, 'installer'), `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });

    const server = createServer((req, res) => {
      if (req.url?.startsWith('/api/v1/agent-versions/latest')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: '1.2.3', checksum: 'a'.repeat(64) }));
        return;
      }
      if (req.url?.includes('/download/darwin/arm64/pkg')) {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'X-Breeze-Artifact-SHA256': digest,
          'X-Breeze-MacOS-Team-ID': 'D8W6N2JYMA',
          'X-Breeze-MacOS-Signing-Identity-Base64': Buffer.from(
            'Developer ID Installer: LanternOps LLC (D8W6N2JYMA)',
          ).toString('base64'),
        });
        res.end(pkg);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const { code, output } = await runScript([
        '--server', `http://127.0.0.1:${port}`, '--token', 'tok',
      ]);
      expect(code, output).not.toBe(0);
      expect(output).toContain('publisher identity does not match');
      expect(() => readFileSync(marker)).toThrow();
    } finally {
      server.close();
    }
  });

  it.each(['trusted', 'legacy'] as const)(
    'a macOS install ends with the permissions to grant, naming the programs where they are (%s dir)',
    async (where) => {
      const pkg = Buffer.from('xar!synthetic-pkg');
      const publisher = 'Developer ID Installer: LanternOps LLC (D8W6N2JYMA)';
      const legacyDir = join(tmp, 'usr-local-bin');
      const trustedDir = join(tmp, 'Library-Breeze-bin');
      mkdirSync(legacyDir);
      mkdirSync(trustedDir);
      const agentBin = join(where === 'trusted' ? trustedDir : legacyDir, 'breeze-agent');
      const opened = join(tmp, 'something-opened');
      const shim = (name: string, body: string) =>
        writeFileSync(join(shimDir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      shim('uname', '[ "$1" = "-s" ] && echo Darwin || echo arm64');
      shim('pkgutil', `echo "    1. ${publisher}"`);
      shim('spctl', 'exit 0');
      shim('launchctl', 'exit 0');
      shim('open', `touch "${opened}"`);
      shim('osascript', `touch "${opened}"`);
      shim('installer', `printf '#!/bin/sh\\nexit 0\\n' > "${agentBin}" && chmod 755 "${agentBin}"`);
      const original = readFileSync(scriptFile, 'utf8');
      expect(original).toContain('INSTALL_DIR="/usr/local/bin"');
      expect(original).toContain('MACOS_TRUSTED_BIN_DIR="/Library/Breeze/bin"');
      writeFileSync(
        scriptFile,
        original
          .replace('INSTALL_DIR="/usr/local/bin"', `INSTALL_DIR="${legacyDir}"`)
          .replace('MACOS_TRUSTED_BIN_DIR="/Library/Breeze/bin"', `MACOS_TRUSTED_BIN_DIR="${trustedDir}"`),
      );

      const server = createServer((req, res) => {
        if (req.url?.startsWith('/api/v1/agent-versions/latest')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ version: '1.2.3', checksum: 'a'.repeat(64) }));
          return;
        }
        if (req.url?.includes('/download/darwin/arm64/pkg')) {
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'X-Breeze-Artifact-SHA256': createHash('sha256').update(pkg).digest('hex'),
            'X-Breeze-MacOS-Team-ID': 'D8W6N2JYMA',
            'X-Breeze-MacOS-Signing-Identity-Base64': Buffer.from(publisher).toString('base64'),
          });
          res.end(pkg);
          return;
        }
        res.writeHead(404).end();
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      try {
        const { code, killed, output } = await runScript(['--server', `http://127.0.0.1:${port}`, '--token', 'tok']);
        expect(killed).toBe(false);
        expect(code, output).toBe(0);
        const ending = output.slice(output.indexOf('Breeze agent installation complete!'));
        expect(ending).toMatch(/Full Disk Access: +breeze-desktop-helper, breeze-agent/);
        expect(ending).toMatch(/Screen Recording: +breeze-desktop-helper$/m);
        expect(ending).toMatch(/Accessibility: +breeze-desktop-helper$/m);
        expect(ending).toContain('System Settings > Privacy & Security');
        expect(ending).toContain(`${join(legacyDir, 'breeze-desktop-helper')}\n`);
        expect(ending).toContain(`${agentBin}\n`);
        expect(ending.trimEnd()).toMatch(/https:\/\/docs\.breezermm\.com\/agents\/macos-permissions\/$/);
        expect(existsSync(opened)).toBe(false);
      } finally {
        server.close();
      }
    },
  );

  it('rejects a missing enrollment token with guidance', async () => {
    const { code, output } = await runScript(['--server', 'http://127.0.0.1:1']);
    expect(code).not.toBe(0);
    expect(output).toContain('An enrollment token is required. Pass --token TOKEN');
  });

  it('rejects a secret-only invocation at validation (issue #1274), before installing anything', async () => {
    // The bug: --enrollment-secret without --token passed the script's own
    // credential check, installed the agent, and then died at the very last
    // step with cobra's "accepts 1 arg(s), received 0" — because the agent's
    // `enroll` requires the enrollment key as a positional arg and the server
    // resolves the org/site from it. The fix makes the script fail fast at the
    // first step (validation), never reaching the connectivity pre-flight or
    // download.
    const { code, output } = await runScript([
      '--server',
      'http://127.0.0.1:1',
      '--enrollment-secret',
      'sec',
    ]);
    expect(code).not.toBe(0);
    expect(output).toContain('An enrollment token is required. Pass --token TOKEN');
    // Must die at validation, NOT proceed to connectivity/download.
    expect(output).not.toContain('Checking connectivity');
    expect(output).not.toContain('Cannot reach the Breeze server');
  });

  it('accepts --token plus --enrollment-secret together past credential validation', async () => {
    const { code, output } = await runScript([
      '--server',
      'http://127.0.0.1:1',
      '--token',
      'tok',
      '--enrollment-secret',
      'sec',
    ]);
    // The supplementary secret is allowed alongside the required token; the run
    // proceeds to the connectivity pre-flight and dies there (nothing listening).
    expect(code).not.toBe(0);
    expect(output).not.toContain('An enrollment token is required');
    expect(output).toContain('Cannot reach the Breeze server');
  });

  it('proceeds past the pre-flight when the agent-versions endpoint returns real metadata', async () => {
    // Guards against a pre-flight that ALWAYS fails — which would still pass the
    // failure-oriented tests above while bricking every real install. The probe
    // must accept a genuine /api/v1/agent-versions/latest response and continue.
    const breeze = createServer((req, res) => {
      if (req.url?.startsWith('/api/v1/agent-versions/latest')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: '1.2.3', downloadUrl: '/dl', checksum: 'a'.repeat(64) }));
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
      }
    });
    await new Promise<void>((resolve) => breeze.listen(0, '127.0.0.1', resolve));
    const { port } = breeze.address() as AddressInfo;
    try {
      const { code, output } = await runScript(['--server', `http://127.0.0.1:${port}`, '--token', 'tok']);
      expect(output).toContain('Breeze server is reachable');
      expect(output).not.toContain('Cannot reach the Breeze');
      expect(output).not.toContain('captive portal');
      // It then fails at the download step (the fake server 404s the binary) —
      // beyond the pre-flight under test, but proof it got there.
      expect(code).not.toBe(0);
      expect(output).toContain('Failed to');
    } finally {
      breeze.close();
    }
  });

  it('passes the pre-flight when /health 404s but /api/* is served (the #1470 reverse proxy)', async () => {
    // The exact #1470 deployment: a reverse proxy forwards /api/* to the API but
    // returns the web app's 404 page for apex /health. The pre-flight must not
    // depend on /health — it must pass on the metadata endpoint alone.
    const proxy = createServer((req, res) => {
      if (req.url?.startsWith('/api/v1/agent-versions/latest')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: '1.2.3', downloadUrl: '/dl', checksum: 'a'.repeat(64) }));
      } else if (req.url === '/health') {
        // The bug's trigger: the web app answers apex /health with its 404 page.
        res.writeHead(404, { 'Content-Type': 'text/html' });
        res.end('<html><body>404</body></html>');
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
      }
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const { port } = proxy.address() as AddressInfo;
    try {
      const { code, output } = await runScript(['--server', `http://127.0.0.1:${port}`, '--token', 'tok']);
      expect(output).toContain('Breeze server is reachable');
      expect(output).not.toContain('Cannot reach the Breeze');
      // Proof it got past the pre-flight: it fails later at the binary download.
      expect(code).not.toBe(0);
      expect(output).toContain('Failed to');
    } finally {
      proxy.close();
    }
  });

  it('reports an HTTP error from the metadata endpoint distinctly from no-response', async () => {
    // A proxy that forwards /api/* to a backend that errors (or a path that 5xxs)
    // must produce the API-specific message — not the "no response" network one.
    const errsrv = createServer((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'boom' }));
    });
    await new Promise<void>((resolve) => errsrv.listen(0, '127.0.0.1', resolve));
    const { port } = errsrv.address() as AddressInfo;
    try {
      const { code, output } = await runScript(['--server', `http://127.0.0.1:${port}`, '--token', 'tok']);
      expect(code).not.toBe(0);
      expect(output).toContain('Cannot reach the Breeze API');
      expect(output).toContain('(HTTP 500)');
      expect(output).not.toContain('no response');
    } finally {
      errsrv.close();
    }
  });

  it('rejects a non-Breeze 200 responder that lacks the version field', async () => {
    // A proxy/auth-gateway answering the probe with 200 + non-HTML JSON that
    // isn't Breeze metadata must not be reported as "reachable" (the negative
    // not-HTML guard alone would pass it; the positive version check catches it).
    const wrong = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'blocked' }));
    });
    await new Promise<void>((resolve) => wrong.listen(0, '127.0.0.1', resolve));
    const { port } = wrong.address() as AddressInfo;
    try {
      const { code, output } = await runScript(['--server', `http://127.0.0.1:${port}`, '--token', 'tok']);
      expect(code).not.toBe(0);
      expect(output).not.toContain('Breeze server is reachable');
      expect(output).toContain('unexpected response');
    } finally {
      wrong.close();
    }
  });
});

// #4072 auto edition migration — the raw MSI route must serve the staged file
// VERBATIM (stable sha256; the migration script pins it) and must not leak the
// binary directory in its public 404.
describe('raw agent MSI download', () => {
  const originalAgentDir = process.env.AGENT_BINARY_DIR;

  afterEach(() => {
    if (originalAgentDir === undefined) delete process.env.AGENT_BINARY_DIR;
    else process.env.AGENT_BINARY_DIR = originalAgentDir;
    vi.restoreAllMocks();
  });

  it('serves the staged MSI bytes verbatim', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'breeze-msi-test-'));
    try {
      const content = Buffer.from('fake-msi-bytes-for-sha-stability');
      writeFileSync(join(dir, 'breeze-agent.msi'), content);
      process.env.AGENT_BINARY_DIR = dir;

      const res = await downloadRoutes.request('/download/windows/amd64/msi');
      expect(res.status).toBe(200);
      expect(res.headers.get('content-disposition')).toBe('attachment; filename="breeze-agent.msi"');
      expect(Buffer.from(await res.arrayBuffer()).equals(content)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('404s without disclosing AGENT_BINARY_DIR when the MSI is not staged', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    process.env.AGENT_BINARY_DIR = '/tmp/breeze-secret-agent-binaries';

    const res = await downloadRoutes.request('/download/windows/amd64/msi');
    const body = await res.text();

    expect(res.status).toBe(404);
    expect(body).not.toContain('/tmp/breeze-secret-agent-binaries');
    expect(body).not.toContain('AGENT_BINARY_DIR');
  });
});

describe('per-IP rate limiting on the remaining unauthenticated agent/helper download routes', () => {
  beforeEach(() => {
    rateLimiterMock.mockReset();
    rateLimiterMock.mockImplementation(async () => ({ allowed: true, remaining: 19, resetAt: new Date() }));
  });

  it('rate-limits the agent component download per client IP', async () => {
    rateLimiterMock.mockResolvedValueOnce({ allowed: false, remaining: 0, resetAt: new Date() });

    const res = await downloadRoutes.request('/download/linux/amd64');

    expect(res.status).toBe(429);
    expect(rateLimiterMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('public-agent-download:'),
      expect.any(Number),
      expect.any(Number),
    );
  });

  it('rate-limits the watchdog component download per client IP', async () => {
    rateLimiterMock.mockResolvedValueOnce({ allowed: false, remaining: 0, resetAt: new Date() });

    const res = await downloadRoutes.request('/download/watchdog/linux/amd64');

    expect(res.status).toBe(429);
  });

  it('rate-limits the helper installer download per client IP, before any verified fetch', async () => {
    rateLimiterMock.mockResolvedValueOnce({ allowed: false, remaining: 0, resetAt: new Date() });
    fetchVerifiedHelperInstallerMock.mockClear();

    const res = await downloadRoutes.request('/download/helper/darwin/amd64');

    expect(res.status).toBe(429);
    expect(fetchVerifiedHelperInstallerMock).not.toHaveBeenCalled();
    expect(rateLimiterMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('public-agent-download:helper-download:'),
      expect.any(Number),
      expect.any(Number),
    );
  });

  it('rate-limits the raw MSI download per client IP', async () => {
    rateLimiterMock.mockResolvedValueOnce({ allowed: false, remaining: 0, resetAt: new Date() });

    const res = await downloadRoutes.request('/download/windows/amd64/msi');

    expect(res.status).toBe(429);
  });

  it('rate-limits install.sh per client IP', async () => {
    rateLimiterMock.mockResolvedValueOnce({ allowed: false, remaining: 0, resetAt: new Date() });

    const res = await downloadRoutes.request('/install.sh');

    expect(res.status).toBe(429);
  });

  it('rate-limits uninstall.sh per client IP', async () => {
    rateLimiterMock.mockResolvedValueOnce({ allowed: false, remaining: 0, resetAt: new Date() });

    const res = await downloadRoutes.request('/uninstall.sh');

    expect(res.status).toBe(429);
  });

  it('fails closed (503) when Redis is unavailable for the component download limiter', async () => {
    const { getRedis } = await import('../../services');
    vi.mocked(getRedis).mockReturnValueOnce(null);

    const res = await downloadRoutes.request('/download/linux/amd64');

    expect(res.status).toBe(503);
  });
});

// Server-only images: the local binaries volume holds the PAIRED binaries
// release, so the local-mode "is this the build on disk?" guard must compare a
// requested version against the pairing (via the real getBinariesVersion), not
// the server's own BREEZE_VERSION.
describe('local-mode version guard follows the binaries pairing', () => {
  const originalEnv = process.env;

  beforeEach(async () => {
    process.env = { ...originalEnv };
    delete process.env.BINARY_VERSION;
    process.env.BREEZE_VERSION = '0.118.2';
    process.env.BREEZE_BINARIES_VERSION = '0.118.0';
    const actual = await vi.importActual<typeof import('../../services/binarySource')>(
      '../../services/binarySource',
    );
    vi.mocked(getBinarySource).mockReturnValue('local');
    vi.mocked(getGithubReleaseVersion).mockImplementation(actual.getBinariesVersion);
    vi.mocked(getRegisteredComponentVersion).mockResolvedValue('0.118.0');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.mocked(getGithubReleaseVersion).mockReset();
    vi.mocked(getGithubReleaseVersion).mockReturnValue('latest');
    vi.mocked(getRegisteredComponentVersion).mockReset();
    vi.mocked(getRegisteredComponentVersion).mockResolvedValue(null);
    vi.restoreAllMocks();
  });

  it('serves a request for the paired version (not a 409)', async () => {
    const res = await downloadRoutes.request('/download/linux/amd64?version=0.118.0');
    // No binary staged in this test env: 404 proves the guard let it through.
    expect(res.status).toBe(404);
  });

  it("refuses a request for the server's own version, which has no binaries", async () => {
    const res = await downloadRoutes.request('/download/linux/amd64?version=0.118.2');
    expect(res.status).toBe(409);
  });
});

describe('install scripts wait and retry when a download route answers 503 (busy)', () => {
  // The binary download routes refuse with 503 + Retry-After while the server
  // is already serving its maximum number of downloads at once. The scripts
  // retry that answer only, a fixed number of times, honouring Retry-After up
  // to a short maximum, then fail with a message that says what happened.
  async function installSh(): Promise<string> {
    return (await downloadRoutes.request('/install.sh')).text();
  }

  describe('install.sh fetch_with_busy_retry, executed', () => {
    it('waits the Retry-After the server asks for and succeeds once the server has room', async () => {
      const fn = extractShellFunction(await installSh(), 'fetch_with_busy_retry');
      const r = runShellBusyRetry(fn, [
        { status: 503, retryAfter: '7' },
        { status: 503, retryAfter: '7' },
        { status: 200 },
      ]);
      expect(r).toMatchObject({ result: '200', calls: 3, sleeps: [7, 7] });
      expect(r.stderr).toContain('busy');
    });

    it('stops after 5 attempts and caps each wait at 30 seconds', async () => {
      const fn = extractShellFunction(await installSh(), 'fetch_with_busy_retry');
      const r = runShellBusyRetry(fn, Array.from({ length: 8 }, () => ({ status: 503, retryAfter: '999' })));
      expect(r).toMatchObject({ result: '503', calls: 5, sleeps: [30, 30, 30, 30] });
    });

    it('waits 10 seconds when the 503 carries no Retry-After', async () => {
      const fn = extractShellFunction(await installSh(), 'fetch_with_busy_retry');
      expect(runShellBusyRetry(fn, [{ status: 503 }, { status: 200 }])).toMatchObject({
        result: '200', calls: 2, sleeps: [10],
      });
    });

    it.each([404, 500, 429])('does not retry HTTP %i', async (status) => {
      const fn = extractShellFunction(await installSh(), 'fetch_with_busy_retry');
      expect(runShellBusyRetry(fn, [{ status, retryAfter: '5' }, { status: 200 }])).toMatchObject({
        result: String(status), calls: 1, sleeps: [],
      });
    });
  });

  it('install.sh fetches the macOS package, the agent and breeze-backup through it, and names a final 503', async () => {
    const script = await installSh();
    expect(script).toContain('HTTP_CODE="$(fetch_with_busy_retry "$PKG_URL" "$TMPPKG" "$PKG_HEADERS")" || true');
    expect(script).toContain('HTTP_CODE="$(fetch_with_busy_retry "$DOWNLOAD_URL" "$TMPFILE")" || true');
    expect(script).toContain('BACKUP_HTTP_CODE="$(fetch_with_busy_retry "$BACKUP_DOWNLOAD_URL" "$BACKUP_TMPFILE")" || true');
    expect(script).not.toMatch(/curl -fsSL[^\n]*-o "\$(TMPPKG|TMPFILE|BACKUP_TMPFILE)"/);
    expect(script.match(/stayed busy serving other downloads \(HTTP 503\)/g)?.length).toBe(3);
    expect(() => execFileSync('bash', ['-n'], { input: script })).not.toThrow();
  });

  // Each case starts its own pwsh, which loads modules and compiles the stub
  // classes. About 0.2 s warm; the first case has passed 5 s on a loaded CI
  // runner (#14003).
  describe.skipIf(!hasPwsh)('install.ps1 Save-BreezeDownload, executed', { timeout: 30_000 }, () => {
    const fn = () => extractPowerShellFunction(generateWindowsInstallScript('https://rmm.example.com'), 'Save-BreezeDownload');

    it.each(['pwsh7', 'ps51'] as const)('waits the Retry-After and succeeds once the server has room (%s error shape)', (shape) => {
      const r = runPowerShellBusyRetry(fn(), [
        { status: 503, retryAfter: '7' },
        { status: 503, retryAfter: '7' },
        { status: 200 },
      ], shape);
      expect(r).toMatchObject({ result: 'ok', calls: 3, sleeps: [7, 7] });
    });

    it('stops after 5 attempts, caps each wait at 30 seconds and says the server stayed busy', () => {
      const r = runPowerShellBusyRetry(fn(), Array.from({ length: 8 }, () => ({ status: 503, retryAfter: '999' })), 'pwsh7');
      expect(r.calls).toBe(5);
      expect(r.sleeps).toEqual([30, 30, 30, 30]);
      expect(r.result).toContain('stayed busy serving other downloads (HTTP 503) after 5 attempts');
    });

    it('waits 10 seconds when the 503 carries no Retry-After', () => {
      expect(runPowerShellBusyRetry(fn(), [{ status: 503 }, { status: 200 }], 'ps51')).toMatchObject({
        result: 'ok', calls: 2, sleeps: [10],
      });
    });

    it('rethrows any other failure untouched, without retrying', () => {
      const r = runPowerShellBusyRetry(fn(), [{ status: 404 }, { status: 200 }], 'pwsh7');
      expect(r.calls).toBe(1);
      expect(r.sleeps).toEqual([]);
      expect(r.result).toContain('404');
    });
  });

  it('install.ps1 downloads the agent through Save-BreezeDownload and still starts with the function the copy-paste command checks for', () => {
    const script = generateWindowsInstallScript('https://rmm.example.com');
    expect(script).toMatch(/^function Install-BreezeAgent[ \t]*\{/);
    expect(script).toContain('Save-BreezeDownload -Uri $downloadUrl -OutFile $exe');
    expect(script).not.toContain('Invoke-WebRequest -Uri $downloadUrl');
  });
});
