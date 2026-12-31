import type { Context } from 'hono';
import { ZipArchive } from 'archiver';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import {
  getBinarySource,
  getGithubAgentPkgUrl,
  getGithubExpectedReleaseTag,
  getGithubHelperUrl,
  getGithubInstallerAppUrl,
  getGithubRegularMsiUrl,
  getGithubReleaseArtifactManifestSignatureUrl,
  getGithubReleaseArtifactManifestUrl,
  getGithubReleaseRepository,
  HELPER_FILENAMES,
} from './binarySource';
import {
  fetchVerifiedGithubReleaseArtifact,
  peekVerifiedGithubReleaseArtifact,
  probeSafeReleaseArtifact,
  readHashedArtifactBytes,
  verifyHashedReleaseArtifact,
  type HashedArtifactBytes,
  verifyReleaseArtifactManifestAsset,
  type VerifiedReleaseArtifact,
} from './releaseArtifactManifest';
import { FetchBackoff } from './fetchBackoff';
import { assertGithubFetchableEdition } from './releaseAssetTrust';
import { getBinaryEdition } from './binaryEdition';
import {
  InstallerFilenameHostError,
  isEncodedWindowsFilenameApiHost,
} from './installerFilenameHost';
import { getObjectStream, isS3Configured } from './s3Storage';
import { binaryS3Key, binaryStoreDir, RELEASE_MANIFEST_PAIR_DOCS_URL } from './binaryStores';
import { SH_BUSY_GAVE_UP_MESSAGE, SH_FETCH_WITH_BUSY_RETRY } from './installScriptBusyRetry';

// --- Enrollment key validation ---

const ENROLLMENT_KEY_PATTERN = /^[a-f0-9]{64}$/;

function assertValidEnrollmentKey(key: string): void {
  if (!ENROLLMENT_KEY_PATTERN.test(key)) {
    throw new Error('Invalid enrollment key: must be 64 lowercase hex chars');
  }
}

// --- Windows zip bundle builder ---

function generateWindowsInstallScript(enrollmentKey: string): string {
  return `@echo off
setlocal EnableDelayedExpansion

REM This installer runs msiexec, which requires elevation. Run unelevated it
REM silently fails, the agent binary never lands in %ProgramFiles%\\Breeze, and
REM the enroll step below then errors with a confusing "path not found" -- yet
REM the script used to still print "installed successfully" (#1832). Fail fast
REM with a clear message instead.
net session >nul 2>&1
if errorlevel 1 (
    echo Error: this installer must be run as Administrator.
    echo Right-click install.bat and choose "Run as administrator", or run it from an elevated command prompt.
    exit /b 1
)

set "SCRIPT_DIR=%~dp0"
set "ENROLLMENT_JSON=%SCRIPT_DIR%enrollment.json"
set "MSI_PATH=%SCRIPT_DIR%breeze-agent.msi"

if not exist "%ENROLLMENT_JSON%" (
    echo Error: enrollment.json not found
    exit /b 1
)

echo Installing Breeze Agent...
msiexec /i "%MSI_PATH%" /quiet /norestart
REM msiexec: 0 = success, 3010 = success but reboot pending; anything else failed.
set "MSI_RC=!errorlevel!"
if not "!MSI_RC!"=="0" if not "!MSI_RC!"=="3010" (
    echo Error: agent installation failed ^(msiexec exit code !MSI_RC!^).
    exit /b 1
)

REM Wait for install to complete
timeout /t 5 /nobreak >nul

REM Read enrollment config and enroll
for /f "usebackq tokens=1,* delims=:" %%a in (\`type "%ENROLLMENT_JSON%"\`) do (
    set "key=%%~a"
    set "val=%%~b"
    set "key=!key: =!"
    set "key=!key:"=!"
    set "val=!val: =!"
    set "val=!val:"=!"
    set "val=!val:,=!"
    if "!key!"=="serverUrl" set "SERVER_URL=!val!"
    if "!key!"=="enrollmentSecret" set "ENROLLMENT_SECRET=!val!"
)

set ENROLLMENT_KEY="${enrollmentKey}"
set ENROLL_CMD="%ProgramFiles%\\Breeze\\breeze-agent.exe" enroll "%ENROLLMENT_KEY%" --server "%SERVER_URL%"
if defined ENROLLMENT_SECRET if not "%ENROLLMENT_SECRET%"=="" (
    set ENROLL_CMD=%ENROLL_CMD% --enrollment-secret "%ENROLLMENT_SECRET%"
)

echo Enrolling agent...
%ENROLL_CMD%
set "ENROLL_RC=!errorlevel!"

REM Clean up credentials regardless of outcome (they must not be left behind).
del "%ENROLLMENT_JSON%" 2>nul

if not "!ENROLL_RC!"=="0" (
    echo Error: agent enrollment failed ^(exit code !ENROLL_RC!^).
    exit /b 1
)

echo Breeze agent installed and enrolled successfully.
`;
}

interface WindowsZipValues {
  serverUrl: string;
  enrollmentKey: string;
  enrollmentSecret: string;
  siteId: string;
}

export async function buildWindowsInstallerZip(
  msiBuffer: Buffer,
  values: WindowsZipValues
): Promise<Buffer> {
  assertValidEnrollmentKey(values.enrollmentKey);
  return new Promise((resolve, reject) => {
    const archive = new ZipArchive({ zlib: { level: 6 } });
    const chunks: Buffer[] = [];

    archive.on('data', (chunk: Buffer) => chunks.push(chunk));
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);

    archive.append(msiBuffer, { name: 'breeze-agent.msi' });

    const enrollmentJson = JSON.stringify(
      {
        serverUrl: values.serverUrl,
        enrollmentKey: values.enrollmentKey,
        enrollmentSecret: values.enrollmentSecret,
        siteId: values.siteId,
      },
      null,
      2
    );
    archive.append(enrollmentJson, { name: 'enrollment.json' });
    const installScript = generateWindowsInstallScript(values.enrollmentKey);
    archive.append(installScript, { name: 'install.bat' });

    archive.finalize().catch(reject);
  });
}

// --- macOS zip bundle builder ---

const MACOS_INSTALL_SCRIPT = `#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ENROLLMENT_JSON="$SCRIPT_DIR/enrollment.json"

if [ ! -f "$ENROLLMENT_JSON" ]; then
  echo "Error: enrollment.json not found in $SCRIPT_DIR"
  exit 1
fi

# Read enrollment config via plutil (ships with macOS, no Xcode CLT required).
# /usr/bin/python3 is only a stub on fresh Macs and triggers the "requires developer tools" popup.
SERVER_URL=$(plutil -extract serverUrl raw -o - "$ENROLLMENT_JSON")
ENROLLMENT_KEY=$(plutil -extract enrollmentKey raw -o - "$ENROLLMENT_JSON")
ENROLLMENT_SECRET=$(plutil -extract enrollmentSecret raw -o - "$ENROLLMENT_JSON" 2>/dev/null || echo "")
SITE_ID=$(plutil -extract siteId raw -o - "$ENROLLMENT_JSON" 2>/dev/null || echo "")
SERVER_URL="\${SERVER_URL%/}"

case "$SERVER_URL" in
  https://*|http://127.0.0.1:*|http://localhost:*) ;;
  *) echo "Error: macOS privileged installer downloads require HTTPS. Refusing insecure transport."; exit 1 ;;
esac

# Detect CPU architecture so Intel and Apple Silicon Macs each receive a
# compatible binary. A single-arch bundle cannot serve both, and shipping the
# wrong one causes "Bad CPU type in executable" on enroll (the bug this fixes).
case "$(uname -m)" in
  x86_64|amd64) ARCH="amd64" ;;
  arm64|aarch64) ARCH="arm64" ;;
  *) echo "Error: unsupported CPU architecture: $(uname -m)"; exit 1 ;;
esac

# Download the architecture-matched installer package from the server.
# Clean up BOTH the temp pkg and the credential file on any exit — every guard
# below can abort under \`set -e\`, and enrollment.json holds the enrollment
# secret, so it must never be left behind in the extracted download folder.
PKG_URL="\${SERVER_URL}/api/v1/agents/download/darwin/\${ARCH}/pkg"
TMPPKG_DIR="$(mktemp -d)"
trap 'rm -rf "$TMPPKG_DIR"; rm -f "$ENROLLMENT_JSON"' EXIT
TMPPKG="$TMPPKG_DIR/breeze-agent.pkg"
PKG_HEADERS="$TMPPKG_DIR/headers"

# A 503 means the server is already serving its maximum number of downloads at
# once; wait as asked and retry a few times.
${SH_FETCH_WITH_BUSY_RETRY}

echo "Downloading Breeze Agent installer (\${ARCH})..."
HTTP_CODE="$(fetch_with_busy_retry "$PKG_URL" "$TMPPKG" "$PKG_HEADERS")" || true
if [ "$HTTP_CODE" = "503" ]; then
  echo "Error: ${SH_BUSY_GAVE_UP_MESSAGE}"
  exit 1
fi
if [ "$HTTP_CODE" != "200" ]; then
  echo "Error: failed to download installer package (HTTP $HTTP_CODE) from $PKG_URL"
  exit 1
fi
if [ ! -s "$TMPPKG" ]; then
  echo "Error: downloaded installer package is empty (architecture \${ARCH} may be unavailable)"
  exit 1
fi

header_value() {
  grep -i "^$1:" "$PKG_HEADERS" | tail -1 | cut -d ':' -f 2- | sed -e 's/^[[:space:]]*//' -e 's/\r$//' || true
}
EXPECTED_SHA256="$(header_value X-Breeze-Artifact-SHA256)"
EXPECTED_TEAM_ID="$(header_value X-Breeze-MacOS-Team-ID)"
EXPECTED_SIGNING_IDENTITY_B64="$(header_value X-Breeze-MacOS-Signing-Identity-Base64)"
EXPECTED_SIGNING_IDENTITY="$(printf '%s' "$EXPECTED_SIGNING_IDENTITY_B64" | /usr/bin/base64 -D 2>/dev/null || true)"
if ! [[ "$EXPECTED_SHA256" =~ ^[a-f0-9]{64}$ ]] ||
   ! [[ "$EXPECTED_TEAM_ID" =~ ^[A-Z0-9]{10}$ ]] ||
   [ -z "$EXPECTED_SIGNING_IDENTITY" ]; then
  echo "Error: server did not provide authenticated installer metadata. Refusing to install."
  exit 1
fi
ACTUAL_SHA256="$(shasum -a 256 "$TMPPKG" | awk '{print $1}')"
if [ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]; then
  echo "Error: installer package checksum verification failed. Refusing to install."
  exit 1
fi

# Verify the package is Apple-notarized and Developer-ID signed BEFORE installing
# as root. The \`installer\` CLI does NOT enforce Gatekeeper/notarization on its
# own (stapling is only checked in the Finder double-click flow), so without this
# an MITM'd or tampered download would be installed with full root privileges.
SIGNATURE_DETAILS="$(pkgutil --check-signature "$TMPPKG" 2>&1)" || {
  echo "Error: installer package signature is invalid. Refusing to install."
  exit 1
}
ACTUAL_SIGNING_IDENTITY="$(printf '%s\n' "$SIGNATURE_DETAILS" | sed -n 's/^[[:space:]]*1\. //p' | head -1)"
if [ "$ACTUAL_SIGNING_IDENTITY" != "$EXPECTED_SIGNING_IDENTITY" ] ||
   [[ "$ACTUAL_SIGNING_IDENTITY" != *" ($EXPECTED_TEAM_ID)" ]]; then
  echo "Error: installer package publisher identity does not match the signed release policy. Refusing to install."
  exit 1
fi
if ! spctl --assess --type install "$TMPPKG" >/dev/null 2>&1; then
  echo "Error: installer package failed Gatekeeper notarization assessment. Refusing to install."
  exit 1
fi

# Install the PKG
echo "Installing Breeze Agent..."
sudo installer -pkg "$TMPPKG" -target /

# Build enrollment command
ENROLL_ARGS=("$ENROLLMENT_KEY" --server "$SERVER_URL")
[ -n "$ENROLLMENT_SECRET" ] && ENROLL_ARGS+=(--enrollment-secret "$ENROLLMENT_SECRET")

# The .pkg installs the agent to /Library/Breeze/bin or /usr/local/bin
# (agent/installer/macos/install-location.sh, #7211); enroll with the binary it
# actually installed (#8778). Mirrors choose_bin_dir there: an agent already in
# the trusted dir stays there, so it wins over a leftover /usr/local/bin copy.
MACOS_TRUSTED_BIN_DIR="/Library/Breeze/bin"
MACOS_LEGACY_BIN_DIR="/usr/local/bin"
resolve_macos_agent_bin() {
  local p
  for p in "$MACOS_TRUSTED_BIN_DIR/breeze-agent" "$MACOS_LEGACY_BIN_DIR/breeze-agent"; do
    if [[ -f "$p" && ! -L "$p" && -x "$p" ]]; then
      echo "$p"
      return 0
    fi
  done
  return 1
}
AGENT_BIN="$(resolve_macos_agent_bin)" || {
  echo "Error: the package installed, but no breeze-agent was found in /Library/Breeze/bin or /usr/local/bin."
  exit 1
}

echo "Enrolling agent..."
sudo "$AGENT_BIN" enroll "\${ENROLL_ARGS[@]}"

# Restart the service so it picks up the new enrollment config. Surface a failure
# rather than swallowing it — a silent kickstart failure leaves an enrolled
# device that never checks in, with the user told everything succeeded.
if ! sudo launchctl kickstart -k system/com.breeze.agent 2>/dev/null; then
  echo "Note: could not restart the agent service automatically; it will start on next login or reboot."
fi

# Credentials are removed by the EXIT trap above.
echo "Breeze agent installed and enrolled successfully."
`;

interface MacosZipValues {
  serverUrl: string;
  enrollmentKey: string;
  enrollmentSecret: string;
  siteId: string;
}

// The pkg is no longer bundled — install.sh downloads the architecture-matched
// package at install time, so one zip works on both Intel and Apple Silicon.
export async function buildMacosInstallerZip(
  values: MacosZipValues
): Promise<Buffer> {
  assertValidEnrollmentKey(values.enrollmentKey);
  return new Promise((resolve, reject) => {
    const archive = new ZipArchive({ zlib: { level: 6 } });
    const chunks: Buffer[] = [];

    archive.on('data', (chunk: Buffer) => chunks.push(chunk));
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);
    archive.on('warning', (err) => {
      if (err.code === 'ENOENT') {
        reject(new Error(`Zip archive warning (entry missing): ${err.message}`));
      } else {
        console.error('[installer] Archiver warning during macOS zip build:', err);
      }
    });

    const enrollmentJson = JSON.stringify(
      {
        serverUrl: values.serverUrl,
        enrollmentKey: values.enrollmentKey,
        enrollmentSecret: values.enrollmentSecret,
        siteId: values.siteId,
      },
      null,
      2
    );
    archive.append(enrollmentJson, { name: 'enrollment.json' });
    archive.append(MACOS_INSTALL_SCRIPT, { name: 'install.sh', mode: 0o755 });

    archive.finalize().catch(reject);
  });
}

// --- Binary fetch helpers (moved from enrollmentKeys.ts) ---

// The pause after a failed installer fetch, per file (#13959).
const fetchBackoffs = new Map<string, FetchBackoff>();

function backoffFor(key: string): FetchBackoff {
  let backoff = fetchBackoffs.get(key);
  if (!backoff) fetchBackoffs.set(key, (backoff = new FetchBackoff()));
  return backoff;
}

// GitHub source only: a local file or bucket fails fast, and an administrator
// who puts the missing file in place expects the next request to find it.
function recordFetchFailure(backoff: FetchBackoff, err: unknown): void {
  if (getBinarySource() === 'github') backoff.failed(err);
}

function clearFetchBackoffs(prefix: string): void {
  for (const key of fetchBackoffs.keys()) if (key.startsWith(prefix)) fetchBackoffs.delete(key);
}

const MAX_MACOS_INSTALLER_BYTES = 128 * 1024 * 1024;
const MACOS_PLATFORM_TRUST = 'macos-developer-id-notarization-required';
const VERIFIED_MACOS_PKG_CACHE_MS = 5 * 60 * 1000;
const verifiedMacosPkgCache = new Map<
  'amd64' | 'arm64',
  { expiresAt: number; value: Promise<VerifiedMacosPackage> }
>();

export function __resetVerifiedMacosPkgCache(): void {
  verifiedMacosPkgCache.clear();
  clearFetchBackoffs('pkg:');
}

/**
 * A refetch of an unchanged release keeps the buffer already cached. Public
 * downloads stream views of that buffer, so a fresh copy of identical bytes
 * would leave the old one alive for as long as its slowest reader: one more
 * full installer per refresh. Only a release whose signed digest changed
 * brings a new buffer.
 */
async function keepCachedBufferIfUnchanged(
  previous: Promise<VerifiedMacosPackage> | undefined,
  fresh: VerifiedMacosPackage,
): Promise<VerifiedMacosPackage> {
  const prior = previous ? await previous.catch(() => null) : null;
  if (
    prior &&
    prior.artifact.sha256 === fresh.artifact.sha256 &&
    prior.buffer.length === fresh.buffer.length
  ) {
    return { buffer: prior.buffer, artifact: fresh.artifact };
  }
  return fresh;
}

export interface VerifiedMacosPackage {
  buffer: Buffer;
  artifact: VerifiedReleaseArtifact;
}

interface LocalManifestPairPaths {
  manifestPath: string;
  signaturePath: string;
}

function manifestPairPathsIn(dir: string): LocalManifestPairPaths {
  return {
    manifestPath: join(dir, 'release-artifact-manifest.json'),
    signaturePath: join(dir, 'release-artifact-manifest.json.ed25519'),
  };
}

function localReleaseManifestPaths(binaryDir: string): LocalManifestPairPaths {
  return manifestPairPathsIn(dirname(resolve(binaryDir)));
}

// The Breeze Assist (Helper) installers are built only by the public release
// and are byte-identical for both editions: the public release manifest lists
// them with `edition: "self-host"`, and no hosted build ever re-signs or
// re-lists them. They are therefore verified against the public release's own
// manifest pair and edition, never against BINARY_EDITION.
const HELPER_INSTALLER_EDITION = 'self-host';

// Where the Helper's signed manifest pair may live, in lookup order:
//   1. HELPER_BINARY_DIR itself — the hosted binaries image stages the public
//      release's manifest pair here, because its volume ROOT carries the
//      hosted build's own manifest (agent family only, edition "hosted").
//   2. The parent of HELPER_BINARY_DIR — the documented self-host layout,
//      where the one staged manifest at the root is the public release's.
// A hosted deployment gets (1) only: its root manifest is the hosted build's,
// which does not vouch for the Helper, so falling back to it would at best
// fail as "absent" and at worst trust a hosted-signed entry for a
// public-release asset.
function helperInstallerManifestCandidates(helperBinaryDir: string): LocalManifestPairPaths[] {
  const own = manifestPairPathsIn(resolve(helperBinaryDir));
  if (getBinaryEdition() === 'hosted') return [own];
  return [own, localReleaseManifestPaths(helperBinaryDir)];
}

function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === 'ENOENT';
}

// Returns the first candidate whose manifest is present. A candidate whose
// manifest is present but whose signature is missing is a half-staged pair —
// refuse rather than skip past it to a lower-priority candidate.
async function loadLocalManifestPair(candidates: LocalManifestPairPaths[]): Promise<{
  manifestBytes: Buffer;
  signatureBytes: Buffer;
}> {
  for (const paths of candidates) {
    let manifestBytes: Buffer;
    try {
      manifestBytes = await readFile(paths.manifestPath);
    } catch (err) {
      if (isEnoent(err)) continue;
      throw err;
    }
    try {
      const signatureBytes = await readFile(paths.signaturePath);
      return { manifestBytes, signatureBytes };
    } catch (err) {
      if (isEnoent(err)) {
        throw new Error(
          `Signed release manifest pair is incomplete: the signature is not staged (${paths.signaturePath} is missing). ` +
            `See ${RELEASE_MANIFEST_PAIR_DOCS_URL}`,
        );
      }
      throw err;
    }
  }
  // Name every place that was looked in: the Helper checks its own directory
  // before the volume root, and the operator needs the path to stage into.
  throw new Error(
    `Signed release manifest pair is not staged for local installers: ` +
      `${candidates.map((paths) => paths.manifestPath).join(' or ')} is missing. ` +
      `Stage release-artifact-manifest.json and its .ed25519 signature for this release there; ` +
      `see ${RELEASE_MANIFEST_PAIR_DOCS_URL}`,
  );
}

async function fetchVerifiedLocalArtifact(args: {
  assetName: string;
  diskPath: string;
  s3Key?: string;
  expectedPlatformTrust: string;
  requireMacosPublisher: boolean;
  /**
   * Where to find the signed manifest pair, in lookup order. Defaults to the
   * parent of the asset's directory (the binaries volume root).
   */
  manifestPairCandidates?: LocalManifestPairPaths[];
  /** Required manifest edition. Defaults to BINARY_EDITION. */
  expectedEdition?: string;
}): Promise<{ buffer: Buffer; verified: VerifiedReleaseArtifact }> {
  // The signed manifest pair is staged next to the asset it verifies — derive
  // the lookup directory from the caller's own resolved `diskPath` rather
  // than re-reading AGENT_BINARY_DIR here. Every caller already builds
  // `diskPath` as `join(<their own binaryDir env var>, assetName)`; hardcoding
  // AGENT_BINARY_DIR broke self-hosters who point HELPER_BINARY_DIR somewhere
  // else, since the Helper's asset and manifest pair both live there.
  const binaryDir = dirname(args.diskPath);
  const { manifestBytes, signatureBytes } = await loadLocalManifestPair(
    args.manifestPairCandidates ?? [localReleaseManifestPaths(binaryDir)],
  );
  // Local-source trust contract (same as binarySync's local manifest
  // registration): the manifest's Ed25519 signature against the configured
  // RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS is the trust anchor, then the asset
  // entry, size/sha256, edition, platform trust and macOS publisher. The
  // repository/release pins apply to the GitHub source only — a hosted
  // install's binaries volume carries the hosted build's manifest, whose
  // repository is not the public GitHub repository, so pinning it here
  // refused every locally staged installer on hosted.
  const expectedEdition = args.expectedEdition ?? getBinaryEdition();
  const selected = await verifyReleaseArtifactManifestAsset({
    assetName: args.assetName,
    manifestBytes,
    signatureBytes,
    expectedPlatformTrust: args.expectedPlatformTrust,
    expectedEdition,
    requireMacosPublisher: args.requireMacosPublisher,
  });
  if (selected.size <= 0 || selected.size > MAX_MACOS_INSTALLER_BYTES) {
    throw new Error(`Release artifact ${args.assetName} is outside the allowed size range`);
  }

  // Both sources are hashed chunk by chunk as they are read (#13938).
  let asset: HashedArtifactBytes | null = null;
  if (args.s3Key && isS3Configured()) {
    const remote = await getObjectStream(args.s3Key);
    if (remote.body) {
      if (remote.contentLength !== null && remote.contentLength !== selected.size) {
        remote.body.destroy();
        throw new Error(
          `Release artifact ${args.assetName} content length does not match its signed size`,
        );
      }
      asset = await readHashedArtifactBytes(remote.body, selected.size, args.assetName);
    }
  }
  if (!asset) {
    const diskStat = await stat(args.diskPath);
    if (diskStat.size !== selected.size || diskStat.size > MAX_MACOS_INSTALLER_BYTES) {
      throw new Error(`Release artifact ${args.assetName} disk size does not match its signed size`);
    }
    asset = await readHashedArtifactBytes(createReadStream(args.diskPath), selected.size, args.assetName);
  }

  const verified = await verifyHashedReleaseArtifact({
    assetName: args.assetName,
    asset,
    manifestBytes,
    signatureBytes,
    expectedPlatformTrust: args.expectedPlatformTrust,
    expectedEdition,
    requireMacosPublisher: args.requireMacosPublisher,
  });
  return { buffer: asset.buffer, verified };
}

/**
 * Background refresh of one arch's verified pkg (#8333). On the GitHub source
 * it first fetches only the signed manifest pair (a few KB) and, when the
 * signed sha256/release match the entry already cached, just extends that
 * entry's expiry instead of re-downloading the (up to 128 MiB) pkg. Only a
 * changed digest, or no usable cached entry, pays for the body. A failed
 * refresh never evicts a still-good entry. Never called by a request.
 */
async function refreshVerifiedMacosPkg(arch: 'amd64' | 'arm64'): Promise<void> {
  const cached = verifiedMacosPkgCache.get(arch);
  if (cached && getBinarySource() === 'github') {
    const current = await cached.value.catch(() => null);
    if (current) {
      const assetName = `breeze-agent-darwin-${arch}.pkg`;
      const peeked = await peekVerifiedGithubReleaseArtifact({
        assetName,
        manifestUrl: getGithubReleaseArtifactManifestUrl(),
        signatureUrl: getGithubReleaseArtifactManifestSignatureUrl(),
        expectedRepository: getGithubReleaseRepository(),
        expectedRelease: getGithubExpectedReleaseTag(),
        expectedPlatformTrust: MACOS_PLATFORM_TRUST,
        expectedEdition: 'self-host',
        requireMacosPublisher: true,
      });
      if (
        peeked.sha256 === current.artifact.sha256 &&
        peeked.release === current.artifact.release
      ) {
        verifiedMacosPkgCache.set(arch, {
          expiresAt: Date.now() + VERIFIED_MACOS_PKG_CACHE_MS,
          value: cached.value,
        });
        return;
      }
    }
  }
  const value = await keepCachedBufferIfUnchanged(cached?.value, await fetchVerifiedMacosPkgUncached(arch));
  verifiedMacosPkgCache.set(arch, {
    expiresAt: Date.now() + VERIFIED_MACOS_PKG_CACHE_MS,
    value: Promise.resolve(value),
  });
  backoffFor(`pkg:${arch}`).succeeded();
}

// Lazy warmer: armed by the first macOS installer-link pre-flight on this
// replica, so deployments with no Mac fleet never pay for it. The first
// request still fetches on its own; every later one is a cache hit.
const MACOS_PKG_WARM_SAFETY_MARGIN_MS = 30_000;
let macosPkgWarmTimer: ReturnType<typeof setInterval> | null = null;

function warmMacosPkgCache(): void {
  for (const arch of ['amd64', 'arm64'] as const) {
    refreshVerifiedMacosPkg(arch).catch((err) => {
      console.warn(
        `[installer-builder] background macOS ${arch} pkg cache warm failed (requests fetch on their own after a short pause):`,
        err instanceof Error ? err.message : err,
      );
    });
  }
}

function armMacosPkgWarmer(): void {
  if (macosPkgWarmTimer) return;
  const intervalMs = Math.max(1_000, VERIFIED_MACOS_PKG_CACHE_MS - MACOS_PKG_WARM_SAFETY_MARGIN_MS);
  macosPkgWarmTimer = setInterval(warmMacosPkgCache, intervalMs);
  macosPkgWarmTimer.unref?.();
}

export async function fetchVerifiedMacosPkg(
  arch: 'amd64' | 'arm64',
): Promise<VerifiedMacosPackage> {
  const cached = verifiedMacosPkgCache.get(arch);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const backoff = backoffFor(`pkg:${arch}`);
  backoff.assertMayFetch();
  const value: Promise<VerifiedMacosPackage> = fetchVerifiedMacosPkgUncached(arch)
    .then((fresh) => {
      backoff.succeeded();
      return keepCachedBufferIfUnchanged(cached?.value, fresh);
    })
    .catch((err) => {
      // Only evict our own entry: the background warmer may have swapped in a
      // good one while this request's fetch was in flight (#8333).
      if (verifiedMacosPkgCache.get(arch)?.value === value) {
        verifiedMacosPkgCache.delete(arch);
        recordFetchFailure(backoff, err);
      }
      throw err;
    });
  verifiedMacosPkgCache.set(arch, {
    expiresAt: Date.now() + VERIFIED_MACOS_PKG_CACHE_MS,
    value,
  });
  return value;
}

async function fetchVerifiedMacosPkgUncached(
  arch: 'amd64' | 'arm64',
): Promise<VerifiedMacosPackage> {
  const assetName = `breeze-agent-darwin-${arch}.pkg`;
  if (getBinarySource() === 'github') {
    const result = await fetchVerifiedGithubReleaseArtifact({
      assetName,
      assetUrl: getGithubAgentPkgUrl('darwin', arch),
      manifestUrl: getGithubReleaseArtifactManifestUrl(),
      signatureUrl: getGithubReleaseArtifactManifestSignatureUrl(),
      expectedRepository: getGithubReleaseRepository(),
      expectedRelease: getGithubExpectedReleaseTag(),
      expectedPlatformTrust: MACOS_PLATFORM_TRUST,
      expectedEdition: 'self-host',
      requireMacosPublisher: true,
      maxAssetBytes: MAX_MACOS_INSTALLER_BYTES,
    });
    assertGithubFetchableEdition({ assetName, edition: result.verified.edition });
    return { buffer: result.buffer, artifact: result.verified };
  }

  const binaryDir = binaryStoreDir('agent');
  const result = await fetchVerifiedLocalArtifact({
    assetName,
    diskPath: join(binaryDir, assetName),
    s3Key: binaryS3Key('agent', assetName),
    expectedPlatformTrust: MACOS_PLATFORM_TRUST,
    requireMacosPublisher: true,
  });
  return { buffer: result.buffer, artifact: result.verified };
}

// Helper (Tauri desktop app) installer — mirrors fetchVerifiedMacosPkg's
// verified-fetch-plus-cache shape, extended to the Helper's three platforms.
// Unlike the agent/watchdog/backup/user-helper binaries, the Helper has no
// downstream integrity check of its own: no client-side updater/signature-pin
// mechanism, and install.sh never runs against it (it's a desktop-app
// installer a human downloads and runs directly). This is therefore the ONLY
// place its bytes are ever checked against the signed release manifest before
// being handed to a user — refuse to serve, rather than serve unverified, on
// any manifest/signature/hash mismatch.
const MAX_HELPER_INSTALLER_BYTES = 256 * 1024 * 1024;
const VERIFIED_HELPER_INSTALLER_CACHE_MS = 5 * 60 * 1000;
const verifiedHelperInstallerCache = new Map<
  string,
  { expiresAt: number; value: Promise<VerifiedMacosPackage> }
>();

export function __resetVerifiedHelperInstallerCache(): void {
  verifiedHelperInstallerCache.clear();
  clearFetchBackoffs('helper:');
}

export async function fetchVerifiedHelperInstaller(os: string): Promise<VerifiedMacosPackage> {
  const cached = verifiedHelperInstallerCache.get(os);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const backoff = backoffFor(`helper:${os}`);
  backoff.assertMayFetch();
  const value = fetchVerifiedHelperInstallerUncached(os)
    .then((fresh) => {
      backoff.succeeded();
      return keepCachedBufferIfUnchanged(cached?.value, fresh);
    })
    .catch((err) => {
      verifiedHelperInstallerCache.delete(os);
      recordFetchFailure(backoff, err);
      throw err;
    });
  verifiedHelperInstallerCache.set(os, {
    expiresAt: Date.now() + VERIFIED_HELPER_INSTALLER_CACHE_MS,
    value,
  });
  return value;
}

async function fetchVerifiedHelperInstallerUncached(os: string): Promise<VerifiedMacosPackage> {
  const assetName = HELPER_FILENAMES[os];
  if (!assetName) throw new Error(`Unknown helper OS: ${os}`);

  if (getBinarySource() === 'github') {
    const result = await fetchVerifiedGithubReleaseArtifact({
      assetName,
      assetUrl: getGithubHelperUrl(os),
      manifestUrl: getGithubReleaseArtifactManifestUrl(),
      signatureUrl: getGithubReleaseArtifactManifestSignatureUrl(),
      expectedRepository: getGithubReleaseRepository(),
      expectedRelease: getGithubExpectedReleaseTag(),
      expectedEdition: HELPER_INSTALLER_EDITION,
      maxAssetBytes: MAX_HELPER_INSTALLER_BYTES,
    });
    assertGithubFetchableEdition({ assetName, edition: result.verified.edition });
    return { buffer: result.buffer, artifact: result.verified };
  }

  const binaryDir = binaryStoreDir('helper');
  const result = await fetchVerifiedLocalArtifact({
    assetName,
    diskPath: join(binaryDir, assetName),
    s3Key: binaryS3Key('helper', assetName),
    expectedPlatformTrust: '',
    requireMacosPublisher: false,
    manifestPairCandidates: helperInstallerManifestCandidates(binaryDir),
    expectedEdition: HELPER_INSTALLER_EDITION,
  });
  return { buffer: result.buffer, artifact: result.verified };
}

// Callers (the authenticated /:id/installer/:platform route and the public
// /s/:code and /i/:shortCode routes) all run this fetch under a held ambient
// DB transaction — the request middleware pins one pooled connection
// idle-in-transaction for the whole handler regardless of what the handler
// itself awaits. A short TTL cache turns the common case (repeat downloads
// of the same release) into a near-instant cache hit that never touches the
// network while the connection is held, and the bounded fetch timeout below
// caps the exposure on a cold cache or a trickling/hung origin.
const REGULAR_MSI_FETCH_TIMEOUT_MS = 20_000;
const REGULAR_MSI_CACHE_MS = 5 * 60 * 1000;

/**
 * Everything a GitHub-sourced MSI was verified against: the signed record and
 * the request that selected it (source URL, manifest pair URLs, expected
 * repository, release pin). Compared field by field; any difference means the
 * body is downloaded and verified again.
 */
type RegularMsiIdentity = VerifiedReleaseArtifact & {
  assetUrl: string;
  manifestUrl: string;
  signatureUrl: string;
  expectedRepository: string;
  expectedRelease: string | null;
};

interface VerifiedRegularMsi {
  /**
   * Shared by every request for as long as the signed identity is unchanged,
   * which can be the life of the process. It must never be modified: callers
   * only read it (zip it into an installer, or send it as the response body).
   */
  buffer: Buffer;
  identity: RegularMsiIdentity;
}

interface RegularMsiCacheEntry {
  expiresAt: number;
  value: Promise<Buffer>;
  /**
   * Set when `value` resolves from the GitHub source while this entry is still
   * the published one. Null while pending, after a failure, and for the local
   * source, so only an already-resolved GitHub copy is ever reused.
   */
  verified: VerifiedRegularMsi | null;
}

let regularMsiCache: RegularMsiCacheEntry | null = null;

export function __resetRegularMsiCache(): void {
  regularMsiCache = null;
  clearFetchBackoffs('msi');
}

// Unconditionally starts a new refresh and (re)anchors the cache's expiry to
// now + REGULAR_MSI_CACHE_MS — used both by fetchRegularMsi() on a genuine
// cache miss and by the background warmer below, which must refresh on every
// tick (not just when the existing entry has actually expired) so the
// cache's expiry keeps rolling forward and never lapses between ticks.
//
// On the GitHub source a refresh always fetches and verifies the signed
// manifest pair, but skips the MSI body when the published entry it replaces
// had already resolved, is still live, and was verified against an identical
// identity (#13938). The candidate is taken synchronously here, from the
// entry being replaced; a pending predecessor is never awaited. Requests
// arriving during the refresh still join this refresh's promise.
function refreshRegularMsiCache(): Promise<Buffer> {
  const now = Date.now();
  const prior = regularMsiCache;
  let reusable =
    getBinarySource() === 'github' && prior && prior.expiresAt > now ? prior.verified : null;
  // Hands the candidate over once and drops this closure's reference to it,
  // so a mismatched old buffer is not kept alive while the replacement downloads.
  const takeReusable = (): VerifiedRegularMsi | null => {
    const candidate = reusable;
    reusable = null;
    return candidate;
  };
  const entry: RegularMsiCacheEntry = {
    expiresAt: now + REGULAR_MSI_CACHE_MS,
    value: fetchRegularMsiUncached(takeReusable).then(
      (result) => {
        // A refresh that finished after a newer one was published records
        // nothing: the newer entry stays what the next refresh compares against.
        if (regularMsiCache === entry && result.identity) {
          entry.verified = { buffer: result.buffer, identity: result.identity };
        }
        if (regularMsiCache === entry) backoffFor('msi').succeeded();
        return result.buffer;
      },
      (err) => {
        // Only clear our own entry: a slow failing refresh must not wipe a newer
        // entry a later refresh (e.g. the next warmer tick) has already stored.
        if (regularMsiCache === entry) {
          regularMsiCache = null;
          recordFetchFailure(backoffFor('msi'), err);
        }
        throw err;
      },
    ),
    verified: null,
  };
  regularMsiCache = entry;
  return entry.value;
}

export async function fetchRegularMsi(): Promise<Buffer> {
  if (regularMsiCache && regularMsiCache.expiresAt > Date.now()) {
    return regularMsiCache.value;
  }
  // Only requests wait out the pause; the warmer tries on every tick.
  backoffFor('msi').assertMayFetch();
  return refreshRegularMsiCache();
}

// Every caller of fetchRegularMsi() (the authenticated /:id/installer/:platform
// route and the public /s/:code and /i/:shortCode routes) runs it inside an
// ambient DB transaction that request middleware opens BEFORE the route
// handler itself runs — there is no point inside those handlers to do a
// single-flight fetch "before entering the transactional section", because
// the transaction is already open when the handler starts. Converting those
// routes to a self-managed DB context would risk the FOR SHARE / rotate
// linearizability contract in issueBootstrapTokenForKey, which is out of
// scope for a mitigation pass.
//
// So instead: keep the cache warm from OUTSIDE any request, in the
// background, so a request almost always lands on a cache hit rather than a
// cache miss. This does not remove the fallback network fetch inside the
// transaction (fetchRegularMsi still does that on a genuine cache miss —
// e.g. the warmer hasn't completed its first refresh, or the pause after a
// failed one is over, see FetchBackoff) — it shrinks how often that fallback is exercised under normal
// operation, from "every REGULAR_MSI_CACHE_MS window, whichever request
// lands first pays the cost" to "essentially never, unless the warmer
// itself is failing."
const REGULAR_MSI_WARM_SAFETY_MARGIN_MS = 30_000;
let regularMsiWarmTimer: ReturnType<typeof setInterval> | null = null;

function warmRegularMsiCache(): void {
  // Forces a refresh every tick (refreshRegularMsiCache, not
  // fetchRegularMsi) — a still-valid cache entry would otherwise short-
  // circuit this to a no-op, leaving the entry's expiry anchored to its
  // ORIGINAL fetch time. Since setInterval ticks at a fixed cadence from
  // start rather than from the cache's own last write, that would let the
  // entry actually expire between two ticks that each believed the other
  // had it covered.
  refreshRegularMsiCache().catch((err) => {
    console.error(
      '[installer-builder] background MSI cache warm failed (requests fetch on their own after a short pause):',
      err instanceof Error ? err.message : err,
    );
  });

}

/**
 * Starts the background MSI cache warmer. Idempotent — safe to call more
 * than once (e.g. from a boot sequence that could theoretically run twice);
 * only the first call schedules a timer. Fires an immediate warm on start
 * so the cache is populated before the first request arrives, then
 * refreshes on an interval shorter than the cache TTL so a live entry is
 * re-verified (and re-downloaded only when its signed identity changed)
 * before it would go stale.
 */
export function startRegularMsiCacheWarmer(): void {
  if (regularMsiWarmTimer) return;
  warmRegularMsiCache();
  const intervalMs = Math.max(1_000, REGULAR_MSI_CACHE_MS - REGULAR_MSI_WARM_SAFETY_MARGIN_MS);
  regularMsiWarmTimer = setInterval(warmRegularMsiCache, intervalMs);
  regularMsiWarmTimer.unref?.();
}

export function __stopRegularMsiCacheWarmer(): void {
  if (macosPkgWarmTimer) {
    clearInterval(macosPkgWarmTimer);
    macosPkgWarmTimer = null;
  }
  if (regularMsiWarmTimer) {
    clearInterval(regularMsiWarmTimer);
    regularMsiWarmTimer = null;
  }
}

const REGULAR_MSI_ASSET_NAME = 'breeze-agent.msi';
const MAX_REGULAR_MSI_BYTES = 128 * 1024 * 1024;

// Every source verifies the MSI against the Ed25519-signed release manifest
// and refuses to serve on any failure, including a missing manifest public key
// (#7976). The MSI is embedded into every Windows installer zip and served by
// the public /s/:code and /i/:shortCode routes, so a replaced file on the
// binaries volume, or an unverified GitHub download, must never be handed out.
async function fetchRegularMsiUncached(
  takeReusable: () => VerifiedRegularMsi | null,
): Promise<{ buffer: Buffer; identity: RegularMsiIdentity | null }> {
  // No expectedPlatformTrust on either source: the public self-host release
  // ships this MSI unsigned (platformTrust "none") by default, while a hosted
  // build or a BYO-re-signed repo ships it Authenticode-signed. Both are
  // legitimate for their edition; the edition-aware accept/reject decision
  // lives in assertDistributableReleaseAsset (releaseAssetTrust.ts), which
  // runs on every manifest-verified asset.
  if (getBinarySource() === 'github') {
    // fetchVerifiedGithubReleaseArtifact throws when no manifest key is
    // configured; verifyGithubReleaseArtifactBuffer (used here before #7976)
    // soft-passed outside production and served the MSI unverified.
    const request = {
      assetUrl: getGithubRegularMsiUrl(),
      manifestUrl: getGithubReleaseArtifactManifestUrl(),
      signatureUrl: getGithubReleaseArtifactManifestSignatureUrl(),
      expectedRepository: getGithubReleaseRepository(),
      expectedRelease: getGithubExpectedReleaseTag(),
    };
    const result = await fetchVerifiedGithubReleaseArtifact({
      assetName: REGULAR_MSI_ASSET_NAME,
      ...request,
      maxAssetBytes: MAX_REGULAR_MSI_BYTES,
      // One bound across the manifest, signature and MSI fetches: callers run
      // this under a held DB transaction (see the cache comment above).
      signal: AbortSignal.timeout(REGULAR_MSI_FETCH_TIMEOUT_MS),
      // Runs after the signed pair has verified and the record is selected.
      // An identical identity reuses the held copy (whose bytes were verified
      // against this same digest); anything else downloads against this same
      // verified pair. The held copy is shared and must not be modified.
      reuseVerifiedBody: (selected) => {
        const candidate = takeReusable();
        if (!candidate) return null;
        return sameRegularMsiIdentity(candidate.identity, { ...selected, ...request })
          ? candidate.buffer
          : null;
      },
    });
    assertGithubFetchableEdition({
      assetName: REGULAR_MSI_ASSET_NAME,
      edition: result.verified.edition,
    });
    return { buffer: result.buffer, identity: { ...result.verified, ...request } };
  }

  // Local source: the signed manifest pair staged at the binaries volume root
  // is the trust anchor, with edition pinned to BINARY_EDITION — the same
  // contract as the locally staged macOS pkg. Read from disk only, as before.
  const result = await fetchVerifiedLocalArtifact({
    assetName: REGULAR_MSI_ASSET_NAME,
    diskPath: join(binaryStoreDir('agent'), REGULAR_MSI_ASSET_NAME),
    expectedPlatformTrust: '',
    requireMacosPublisher: false,
  });
  // No identity: a locally staged file is reread and rehashed on every refresh.
  return { buffer: result.buffer, identity: null };
}

function sameRegularMsiIdentity(a: RegularMsiIdentity, b: RegularMsiIdentity): boolean {
  const fields = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof RegularMsiIdentity>;
  for (const field of fields) {
    if (a[field] !== b[field]) return false;
  }
  return true;
}

/**
 * Pre-flight reachability check for the macOS installer, run at link-creation
 * time so a broken installer fails fast for the admin instead of silently at
 * install time on the end user's Mac. The installer downloads the arch-matched
 * pkg at install time, so BOTH architectures are validated here (not just arm64
 * — an amd64-only outage must not pass a probe that Intel customers then hit).
 */
export async function assertMacosInstallerPkgsReachable(): Promise<void> {
  armMacosPkgWarmer();
  const arches = ['amd64', 'arm64'] as const;
  for (const arch of arches) {
    try {
      await fetchVerifiedMacosPkg(arch);
    } catch (err) {
      throw new Error(`macOS ${arch} installer package failed release verification`, {
        cause: err,
      });
    }
  }
}

/**
 * Fetches the notarized Breeze Installer.app.zip from the GitHub release.
 * Returns null if the asset is not available (e.g. first release after
 * Plan B merged but before the next tag is cut). Caller falls back to
 * the legacy install.sh zip in that case.
 */
export async function fetchMacosInstallerAppZip(): Promise<Buffer | null> {
  if (getBinarySource() === 'github') {
    const url = getGithubInstallerAppUrl();
    let result: Awaited<ReturnType<typeof fetchVerifiedGithubReleaseArtifact>>;
    try {
      result = await fetchVerifiedGithubReleaseArtifact({
        assetName: 'Breeze Installer.app.zip',
        assetUrl: url,
        manifestUrl: getGithubReleaseArtifactManifestUrl(),
        signatureUrl: getGithubReleaseArtifactManifestSignatureUrl(),
        expectedRepository: getGithubReleaseRepository(),
        expectedRelease: getGithubExpectedReleaseTag(),
        expectedPlatformTrust: 'macos-developer-id-notarization-required',
        expectedEdition: 'self-host',
        maxAssetBytes: MAX_MACOS_INSTALLER_BYTES,
      });
    } catch (err) {
      if (err instanceof Error && /status 404$/.test(err.message)) return null;
      throw err;
    }
    if (result.verified) {
      assertGithubFetchableEdition({
        assetName: 'Breeze Installer.app.zip',
        edition: result.verified.edition,
      });
    }
    return result.buffer;
  }
  const binaryDir = resolve(process.env.AGENT_BINARY_DIR || './agent/bin');
  const path = join(binaryDir, 'Breeze Installer.app.zip');
  try {
    await stat(path);
    const result = await fetchVerifiedLocalArtifact({
      assetName: 'Breeze Installer.app.zip',
      diskPath: path,
      expectedPlatformTrust: MACOS_PLATFORM_TRUST,
      requireMacosPublisher: false,
    });
    return result.buffer;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * HEAD probe for the installer app asset. Mirrors probeMacosPkg.
 * Returns true if reachable, false if 404, throws otherwise.
 */
export async function probeMacosInstallerApp(): Promise<boolean> {
  if (getBinarySource() === 'github') {
    const url = getGithubInstallerAppUrl();
    try {
      const resp = await probeSafeReleaseArtifact(url);
      if (resp.status === 404) return false;
      return resp.ok;
    } catch (err) {
      console.warn('[installer] probeMacosInstallerApp: GitHub HEAD failed, treating as unavailable', {
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }
  const binaryDir = resolve(process.env.AGENT_BINARY_DIR || './agent/bin');
  try {
    await stat(join(binaryDir, 'Breeze Installer.app.zip'));
    return true;
  } catch (err) {
    console.warn('[installer] probeMacosInstallerApp: filesystem stat failed, treating as unavailable', {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * Serves the static release MSI (unsigned in the public self-host release;
 * Authenticode-signed only when a BYO-signing repo re-signed it) with the
 * bootstrap token embedded in the download filename — the Windows analogue of the macOS renamed-app zip. The
 * MSI bytes are never modified, so any Authenticode signature stays intact and
 * every customer shares one file hash (SmartScreen reputation accrues).
 *
 * The token is wrapped in PARENTHESES, not square brackets. At install time the
 * download path travels through MSI's Formatted-field engine (OriginalDatabase
 * -> SetBootstrapData -> CustomActionData), and a "[...]" substring (brackets
 * are that engine's property-reference delimiter) gets stripped along the way,
 * silently dropping the token — agents then log "no bootstrap token present"
 * and never enroll (observed in #1956). Parens are not special in MSI Formatted
 * fields, so they survive. The agent parser (installer_filename.go) accepts
 * both forms; the macOS download carries the token in bootstrap.json instead.
 *
 * `apiHost` must already be in the encoded filename form produced by
 * windowsFilenameApiHost() — `host` or `host_PORT`, never `host:port`. A `:`
 * is illegal in Windows filenames: the browser rewrites it at save time, the
 * agent parser stops matching, and the install silently never enrolls
 * (#2341). Reject outright rather than serve an MSI that cannot enroll.
 * Callers pre-validate via windowsFilenameApiHost(), so this throw should be
 * unreachable; if it ever fires it surfaces through the app's generic
 * onError handler as a 500 (with Sentry capture), not the friendly 400 the
 * routes return for an invalid configured URL.
 */
export function serveWindowsBootstrapMsi(
  c: Context,
  args: { msi: Buffer; token: string; apiHost: string },
): Response {
  if (!isEncodedWindowsFilenameApiHost(args.apiHost)) {
    throw new InstallerFilenameHostError(
      `apiHost "${args.apiHost}" is not safe for a Windows installer filename`,
    );
  }
  const filename = `Breeze Agent (${args.token}@${args.apiHost}).msi`;
  c.header('Content-Type', 'application/octet-stream');
  c.header('Content-Disposition', `attachment; filename="${filename}"`);
  c.header('Content-Length', String(args.msi.length));
  c.header('Cache-Control', 'no-store');
  return c.body(args.msi as unknown as ArrayBuffer);
}
