import type { Context } from 'hono';
import { ZipArchive } from 'archiver';
import type { Readable } from 'node:stream';
import { createReadStream, type Stats } from 'node:fs';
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
  isSameVerifiedReleaseArtifact,
  peekVerifiedGithubReleaseArtifact,
  probeSafeReleaseArtifact,
  readHashedArtifactBytes,
  releaseArtifactDownloadDeadlineMs,
  ReleaseManifestAssetLookupError,
  verifyHashedReleaseArtifact,
  verifyReleaseArtifactManifestAsset,
  type VerifiedReleaseArtifact,
} from './releaseArtifactManifest';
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

const MAX_MACOS_INSTALLER_BYTES = 128 * 1024 * 1024;
const MACOS_PLATFORM_TRUST = 'macos-developer-id-notarization-required';
const VERIFIED_MACOS_PKG_CACHE_MS = 5 * 60 * 1000;

export function __resetVerifiedMacosPkgCache(): void {
  macosPkgCaches.amd64.reset();
  macosPkgCaches.arm64.reset();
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

/**
 * What a locally staged asset looked like on disk just before it was read.
 * Lets a background refresh skip re-reading (and re-hashing) a file nobody
 * touched: any write, rename or restage changes at least one of these.
 */
interface DiskFileIdentity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

function diskFileIdentity(st: Stats): DiskFileIdentity {
  return { dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
}

function sameDiskFile(a: DiskFileIdentity, b: DiskFileIdentity): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}

/**
 * A verified copy of one installer asset plus where its bytes came from, so a
 * background refresh can tell whether the release identity it was verified
 * against is still the current one (#13938).
 */
interface VerifiedCopy extends VerifiedMacosPackage {
  origin:
    | { source: 'github'; assetUrl: string }
    // disk is null when the bytes came from S3.
    | { source: 'local'; diskPath: string; disk: DiskFileIdentity | null };
}

type GithubArtifactArgs = Parameters<typeof fetchVerifiedGithubReleaseArtifact>[0];

/** How to fetch one installer asset from the configured binary source. */
type InstallerAssetSpec =
  | { source: 'github'; github: GithubArtifactArgs }
  | { source: 'local'; local: LocalArtifactArgs };

async function fetchVerifiedCopy(spec: InstallerAssetSpec): Promise<VerifiedCopy> {
  if (spec.source === 'github') {
    const result = await fetchVerifiedGithubReleaseArtifact(spec.github);
    assertGithubFetchableEdition({ assetName: spec.github.assetName, edition: result.verified.edition });
    return {
      buffer: result.buffer,
      artifact: result.verified,
      origin: { source: 'github', assetUrl: spec.github.assetUrl },
    };
  }
  const result = await fetchVerifiedLocalArtifact(spec.local);
  return {
    buffer: result.buffer,
    artifact: result.verified,
    origin: { source: 'local', diskPath: spec.local.diskPath, disk: result.disk },
  };
}

/**
 * Whether `copy` is still what a fresh fetch of `spec` would verify and serve,
 * decided WITHOUT touching the asset's bytes (#13938). The signed manifest
 * pair (a few KB) is fetched or read again and passes the same signature,
 * entry, edition, platform-trust and publisher checks as a full fetch; the
 * copy stays current only when the resulting verified record is identical in
 * every field to the one the copy's bytes were verified against, and the
 * bytes would come from the same place (same URL, or the same unchanged file
 * on disk). Throws when the check itself cannot be completed. With S3
 * configured nothing is checked cheaply: every refresh re-reads, as on main.
 */
async function isVerifiedCopyCurrent(copy: VerifiedCopy, spec: InstallerAssetSpec): Promise<Recheck> {
  if (spec.source === 'github') {
    const { assetUrl: _assetUrl, maxAssetBytes: _maxAssetBytes, ...peekArgs } = spec.github;
    const peeked = await peekVerifiedGithubReleaseArtifact(peekArgs);
    assertGithubFetchableEdition({ assetName: spec.github.assetName, edition: peeked.edition });
    const same =
      copy.origin.source === 'github' &&
      copy.origin.assetUrl === spec.github.assetUrl &&
      isSameVerifiedReleaseArtifact(peeked, copy.artifact);
    return same ? { same } : { same, observed: peeked };
  }
  // With S3 configured, main re-read the object (S3 first, then disk) on
  // every refresh, and so does this: no cheap check covers which source
  // would serve, or a key the reader has since marked stale.
  if (usesS3(spec.local)) return { same: false, observed: null };
  const { selected, disk } = await withDeadline(
    LOCAL_METADATA_DEADLINE_MS,
    `Release artifact ${spec.local.assetName} re-check exceeded its deadline`,
    async () => ({
      selected: (await resolveLocalArtifact(spec.local)).selected,
      disk: diskFileIdentity(await stat(spec.local.diskPath)),
    }),
  );
  const same =
    copy.origin.source === 'local' &&
    copy.origin.disk !== null &&
    copy.origin.diskPath === spec.local.diskPath &&
    isSameVerifiedReleaseArtifact(selected, copy.artifact) &&
    // A disk file is cheap to identify, so a changed file is re-read and
    // re-verified at once even under an unchanged manifest.
    sameDiskFile(disk, copy.origin.disk);
  return same ? { same } : { same, observed: selected };
}

/**
 * What a re-check saw. Not the same: `observed` is the signed record a
 * refetch must produce (null when nothing cheap was read: the S3 source).
 */
type Recheck = { same: true } | { same: false; observed: VerifiedReleaseArtifact | null };

/**
 * Runs `work` with an AbortSignal and rejects with `message` once `ms` pass,
 * even if `work` is stuck in a call that ignores the signal (a hung disk or
 * mount): a stalled read cannot hold a refresh open indefinitely.
 */
async function withDeadline<T>(ms: number, message: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(message);
      controller.abort(err);
      reject(err);
    }, ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([work(controller.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}

// Reading a signed manifest pair (a few KB) from disk.
const LOCAL_METADATA_DEADLINE_MS = 30_000;

/**
 * One installer asset's verified copy, shared by requests and a background
 * warmer (#13938). Requests take the cached copy while it is unexpired and
 * otherwise start a fetch that concurrent requests share. The warmer keeps
 * the copy warm by re-checking the signed release identity, not the bytes.
 *
 * Each cache keeps its own behaviour from main when a tick does not confirm
 * the copy (`keepServingUntilReplaced`):
 * - MSI (#7199), false: main's tick was a full fetch published as the entry,
 *   so a changed identity is fetched the same way (requests wait for the new
 *   bytes) and any failed re-check evicts, as main's failed fetch did.
 * - macOS pkg (#8333), true: main re-checked and fetched in the background
 *   while the verified pkg kept serving, and kept it to its TTL when that
 *   failed. Only a signed manifest that no longer resolves the asset (an
 *   authenticated removal) evicts it at once.
 *
 * Ordering and freshness. Every change to the entry bumps `generation`; a
 * tick writes only if it is unchanged since the tick began, so an older
 * observation never overwrites, extends or reinstates after a newer fetch or
 * eviction. An extension or swap expires one TTL after the re-check STARTED.
 * A refetch must produce the signed record the re-check observed. A request
 * whose fetch has been superseded or evicted by the time it completes is
 * handed the current entry instead of those bytes.
 */
class VerifiedCopyCache {
  private entry: { expiresAt: number; value: Promise<VerifiedCopy> } | null = null;
  private generation = 0;
  private warmInFlight: Promise<void> | null = null;
  /** The copy most recently published to the entry; never awaited. */
  private lastCopy: VerifiedCopy | null = null;

  constructor(
    private readonly opts: {
      ttlMs: number;
      spec: () => InstallerAssetSpec;
      keepServingUntilReplaced: boolean;
      onWarmFailure: (err: unknown) => void;
    },
  ) {}

  /** Request path: the unexpired copy, or a fetch shared with concurrent callers. */
  get(): Promise<VerifiedCopy> {
    const entry = this.entry;
    const value = entry && entry.expiresAt > Date.now() ? entry.value : this.refresh(null);
    return value.then((copy) => (this.entry?.value === value ? copy : this.get()));
  }

  /** Starts a fetch and publishes it at once as the entry. */
  private refresh(observed: VerifiedReleaseArtifact | null): Promise<VerifiedCopy> {
    const value: Promise<VerifiedCopy> = this.fetch(observed).then(
      (copy) => {
        if (this.entry?.value === value) this.lastCopy = copy;
        return copy;
      },
      (err) => {
        // Only clear our own entry: a newer one may already have replaced it.
        if (this.entry?.value === value) this.set(null);
        throw err;
      },
    );
    this.set({ expiresAt: Date.now() + this.opts.ttlMs, value });
    return value;
  }

  private async fetch(observed: VerifiedReleaseArtifact | null): Promise<VerifiedCopy> {
    let fresh = await fetchVerifiedCopy(this.opts.spec());
    if (observed && !isSameVerifiedReleaseArtifact(fresh.artifact, observed)) {
      throw new Error(
        `Release artifact ${observed.assetName} refetch returned a different signed record than the re-check observed`,
      );
    }
    // Same digest as the copy already in hand: keep that buffer, as main did,
    // so slow readers of the old copy do not hold a second one alive. Only a
    // copy already produced is reused; a fetch never waits on another.
    const prior = this.lastCopy;
    if (prior && prior.artifact.sha256 === fresh.artifact.sha256 && prior.buffer.length === fresh.buffer.length) {
      fresh = { ...fresh, buffer: prior.buffer };
    }
    return fresh;
  }

  /**
   * One background tick. Never stacked: while a tick is still running (a
   * slow origin, bounded by the fetch and read deadlines), later ticks are
   * skipped rather than started beside it.
   */
  warm(): void {
    if (this.warmInFlight) return;
    const tick = this.tick()
      .catch((err) => this.opts.onWarmFailure(err))
      .finally(() => {
        if (this.warmInFlight === tick) this.warmInFlight = null;
      });
    this.warmInFlight = tick;
  }

  /** Test hook: resolves once the tick in flight (if any) has finished. */
  async settle(): Promise<void> {
    await this.warmInFlight;
  }

  reset(): void {
    this.set(null);
    this.warmInFlight = null;
  }

  private set(entry: { expiresAt: number; value: Promise<VerifiedCopy> } | null): void {
    this.entry = entry;
    this.generation += 1;
    if (!entry) this.lastCopy = null;
  }

  private async tick(): Promise<void> {
    const entry = this.entry;
    if (!entry || entry.expiresAt <= Date.now()) {
      // No await before this call: the warmer's first tick must publish its
      // fetch synchronously so a request arriving right after boot shares it.
      await this.refresh(null);
      return;
    }
    const generation = this.generation;
    const current = await entry.value.catch(() => null);
    if (this.generation !== generation) return; // superseded, or its own failure evicted it
    if (!current) {
      await this.refresh(null);
      return;
    }
    const observedAt = Date.now();
    const keep = this.opts.keepServingUntilReplaced;
    try {
      const recheck = await isVerifiedCopyCurrent(current, this.opts.spec());
      if (this.generation !== generation) return;
      if (!recheck.same && !keep) {
        await this.refresh(recheck.observed);
        return;
      }
      const fresh = recheck.same ? current : await this.fetch(recheck.observed);
      const expiresAt = observedAt + this.opts.ttlMs;
      if (this.generation !== generation || expiresAt <= Date.now()) return;
      this.set({ expiresAt, value: recheck.same ? entry.value : Promise.resolve(fresh) });
      this.lastCopy = fresh;
    } catch (err) {
      const authenticatedRemoval = err instanceof ReleaseManifestAssetLookupError;
      if ((!keep || authenticatedRemoval) && this.generation === generation) this.set(null);
      throw err;
    }
  }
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

interface LocalArtifactArgs {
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
}

function usesS3(args: LocalArtifactArgs): boolean {
  return Boolean(args.s3Key) && isS3Configured();
}

/**
 * Loads and verifies the signed manifest pair for a locally staged asset and
 * returns its verified entry, without reading the asset's bytes.
 */
async function resolveLocalArtifact(args: LocalArtifactArgs): Promise<{
  manifestBytes: Buffer;
  signatureBytes: Buffer;
  expectedEdition: string;
  selected: VerifiedReleaseArtifact;
}> {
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
  return { manifestBytes, signatureBytes, expectedEdition, selected };
}

async function fetchVerifiedLocalArtifact(args: LocalArtifactArgs): Promise<{
  buffer: Buffer;
  verified: VerifiedReleaseArtifact;
  /** The file's identity just before it was read; null when read from S3. */
  disk: DiskFileIdentity | null;
}> {
  const { manifestBytes, signatureBytes, expectedEdition, selected } = await withDeadline(
    LOCAL_METADATA_DEADLINE_MS,
    `Release artifact ${args.assetName} manifest read exceeded its deadline`,
    () => resolveLocalArtifact(args),
  );

  // Both sources are streamed through the digest chunk by chunk (#13938),
  // under one total deadline sized from the signed size exactly as the GitHub
  // download's is, so a stalled read cannot hold a refresh (and its buffer)
  // open indefinitely.
  const { asset, disk } = await withDeadline(
    releaseArtifactDownloadDeadlineMs(selected.size),
    `Release artifact ${args.assetName} read exceeded its deadline`,
    async (signal) => {
      if (args.s3Key && isS3Configured()) {
        const remote = await getObjectStream(args.s3Key, signal);
        const body = remote.body;
        if (body) {
          if (remote.contentLength !== null && remote.contentLength !== selected.size) {
            body.destroy();
            throw new Error(
              `Release artifact ${args.assetName} content length does not match its signed size`,
            );
          }
          if (signal.aborted) body.destroy();
          else signal.addEventListener('abort', () => body.destroy(), { once: true });
          return { asset: await readHashedArtifactBytes(body, selected.size, args.assetName), disk: null };
        }
      }
      const diskStat = await stat(args.diskPath);
      if (diskStat.size !== selected.size || diskStat.size > MAX_MACOS_INSTALLER_BYTES) {
        throw new Error(`Release artifact ${args.assetName} disk size does not match its signed size`);
      }
      const stream = createReadStream(args.diskPath, { signal });
      return {
        asset: await readHashedArtifactBytes(stream, selected.size, args.assetName),
        disk: diskFileIdentity(diskStat),
      };
    },
  );

  const verified = await verifyHashedReleaseArtifact({
    assetName: args.assetName,
    asset,
    manifestBytes,
    signatureBytes,
    expectedPlatformTrust: args.expectedPlatformTrust,
    expectedEdition,
    requireMacosPublisher: args.requireMacosPublisher,
  });
  return { buffer: asset.buffer, verified, disk };
}

// The macOS pkg cache (#8333, #13938): VerifiedCopyCache per architecture.
const macosAmd64PkgCache = new VerifiedCopyCache(macosPkgCacheOptions('amd64'));
const macosArm64PkgCache = new VerifiedCopyCache(macosPkgCacheOptions('arm64'));
const macosPkgCaches = { amd64: macosAmd64PkgCache, arm64: macosArm64PkgCache };

function macosPkgCacheOptions(arch: 'amd64' | 'arm64') {
  return {
    ttlMs: VERIFIED_MACOS_PKG_CACHE_MS,
    spec: () => macosPkgSpec(arch),
    keepServingUntilReplaced: true,
    onWarmFailure: (err: unknown) => {
      console.warn(
        `[installer-builder] background macOS ${arch} pkg cache warm failed (next request falls back to its own fetch):`,
        describeWarmFailure(err),
      );
    },
  };
}

// Lazy warmer: armed by the first macOS installer-link pre-flight on this
// replica, so deployments with no Mac fleet never pay for it. The first
// request still fetches on its own; every later one is a cache hit.
const MACOS_PKG_WARM_SAFETY_MARGIN_MS = 30_000;

/** A background warm failure's message plus its cause (e.g. the socket error). */
function describeWarmFailure(err: unknown): unknown {
  if (!(err instanceof Error)) return err;
  const cause = err.cause instanceof Error ? err.cause.message : err.cause;
  return cause === undefined ? err.message : `${err.message} (cause: ${String(cause)})`;
}
let macosPkgWarmTimer: ReturnType<typeof setInterval> | null = null;

function warmMacosPkgCache(): void {
  macosPkgCaches.amd64.warm();
  macosPkgCaches.arm64.warm();
}

function armMacosPkgWarmer(): void {
  if (macosPkgWarmTimer) return;
  const intervalMs = Math.max(1_000, VERIFIED_MACOS_PKG_CACHE_MS - MACOS_PKG_WARM_SAFETY_MARGIN_MS);
  macosPkgWarmTimer = setInterval(warmMacosPkgCache, intervalMs);
  macosPkgWarmTimer.unref?.();
}

/** Test hook: resolves once both architectures' warmer ticks in flight (if any) have finished. */
export async function __settleMacosPkgWarm(): Promise<void> {
  await Promise.all([macosAmd64PkgCache.settle(), macosArm64PkgCache.settle()]);
}

export async function fetchVerifiedMacosPkg(
  arch: 'amd64' | 'arm64',
): Promise<VerifiedMacosPackage> {
  return macosPkgCaches[arch].get();
}

function macosPkgSpec(arch: 'amd64' | 'arm64'): InstallerAssetSpec {
  const assetName = `breeze-agent-darwin-${arch}.pkg`;
  if (getBinarySource() === 'github') {
    return {
      source: 'github',
      github: {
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
      },
    };
  }
  const binaryDir = binaryStoreDir('agent');
  return {
    source: 'local',
    local: {
      assetName,
      diskPath: join(binaryDir, assetName),
      s3Key: binaryS3Key('agent', assetName),
      expectedPlatformTrust: MACOS_PLATFORM_TRUST,
      requireMacosPublisher: true,
    },
  };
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
}

export async function fetchVerifiedHelperInstaller(os: string): Promise<VerifiedMacosPackage> {
  const cached = verifiedHelperInstallerCache.get(os);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const value = fetchVerifiedHelperInstallerUncached(os)
    .then((fresh) => keepCachedBufferIfUnchanged(cached?.value, fresh))
    .catch((err) => {
      verifiedHelperInstallerCache.delete(os);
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
const regularMsiCache = new VerifiedCopyCache({
  ttlMs: REGULAR_MSI_CACHE_MS,
  spec: () => regularMsiSpec(),
  keepServingUntilReplaced: false,
  onWarmFailure: (err) => {
    console.error(
      '[installer-builder] background MSI cache warm failed (next request falls back to its own fetch):',
      describeWarmFailure(err),
    );
  },
});

export function __resetRegularMsiCache(): void {
  regularMsiCache.reset();
}

export async function fetchRegularMsi(): Promise<Buffer> {
  return (await regularMsiCache.get()).buffer;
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
// e.g. the warmer hasn't completed its first refresh, or the last refresh
// failed) — it shrinks how often that fallback is exercised under normal
// operation, from "every REGULAR_MSI_CACHE_MS window, whichever request
// lands first pays the cost" to "essentially never, unless the warmer
// itself is failing."
//
// A tick that finds the signed release identity unchanged does not touch the
// MSI's bytes (#13938): the bytes of a verified release asset cannot change
// while its signed manifest entry does not, so re-downloading and re-hashing
// them on every tick bought nothing. Bytes are fetched only on a cold cache,
// after a failed fetch, or when the identity changed; see VerifiedCopyCache
// for the ordering and freshness rules.
const REGULAR_MSI_WARM_SAFETY_MARGIN_MS = 30_000;
let regularMsiWarmTimer: ReturnType<typeof setInterval> | null = null;

function warmRegularMsiCache(): void {
  regularMsiCache.warm();
}

/** Test hook: resolves once the warmer tick in flight (if any) has finished. */
export async function __settleRegularMsiWarm(): Promise<void> {
  await regularMsiCache.settle();
}

/**
 * Starts the background MSI cache warmer. Idempotent — safe to call more
 * than once (e.g. from a boot sequence that could theoretically run twice);
 * only the first call schedules a timer. Fires an immediate warm on start
 * so the cache is populated before the first request arrives, then
 * re-checks on an interval shorter than the cache TTL so a live entry is
 * confirmed (and its expiry extended) before it would go stale.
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
//
// No expectedPlatformTrust on either source: the public self-host release
// ships this MSI unsigned (platformTrust "none") by default, while a hosted
// build or a BYO-re-signed repo ships it Authenticode-signed. Both are
// legitimate for their edition; the edition-aware accept/reject decision
// lives in assertDistributableReleaseAsset (releaseAssetTrust.ts), which
// runs on every manifest-verified asset.
function regularMsiSpec(): InstallerAssetSpec {
  if (getBinarySource() === 'github') {
    // fetchVerifiedGithubReleaseArtifact throws when no manifest key is
    // configured; verifyGithubReleaseArtifactBuffer (used here before #7976)
    // soft-passed outside production and served the MSI unverified.
    return {
      source: 'github',
      github: {
        assetName: REGULAR_MSI_ASSET_NAME,
        assetUrl: getGithubRegularMsiUrl(),
        manifestUrl: getGithubReleaseArtifactManifestUrl(),
        signatureUrl: getGithubReleaseArtifactManifestSignatureUrl(),
        expectedRepository: getGithubReleaseRepository(),
        expectedRelease: getGithubExpectedReleaseTag(),
        maxAssetBytes: MAX_REGULAR_MSI_BYTES,
        // One bound across the manifest, signature and MSI fetches: callers run
        // this under a held DB transaction (see the cache comment above).
        signal: AbortSignal.timeout(REGULAR_MSI_FETCH_TIMEOUT_MS),
      },
    };
  }
  // Local source: the signed manifest pair staged at the binaries volume root
  // is the trust anchor, with edition pinned to BINARY_EDITION — the same
  // contract as the locally staged macOS pkg. Read from disk only, as before.
  return {
    source: 'local',
    local: {
      assetName: REGULAR_MSI_ASSET_NAME,
      diskPath: join(binaryStoreDir('agent'), REGULAR_MSI_ASSET_NAME),
      expectedPlatformTrust: '',
      requireMacosPublisher: false,
    },
  };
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
