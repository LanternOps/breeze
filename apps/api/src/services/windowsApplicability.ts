/**
 * Is a Windows device affected by a CVE of Windows itself (#2291)?
 *
 * Pure: product names and builds in, a verdict out. The facts come from the
 * monthly MSRC documents (windowsOsFacts.ts); the device side is what the agent
 * reports in `devices.os_version`, `os_build` ("<build>.<UBR>") and
 * `architecture`.
 */

export type WindowsFamily = 'client' | 'server';
export type WindowsArch = 'x64' | 'arm64' | 'x86';

export interface WindowsProductKey {
  family: WindowsFamily;
  buildMajor: number;
  arch: WindowsArch;
}

/**
 * `cumulative`: the normal monthly update. Every later build contains it.
 * `standalone`: a fix with its own build beside the normal one (hotpatch,
 * security only). Only exactly that build is known to have it.
 */
export type WindowsUpdateKind = 'cumulative' | 'standalone';

export interface WindowsBuildFact {
  osLine: string;
  /** `10.0.<build>.<UBR>` as MSRC writes it. */
  fixedVersion: string;
  updateKind: WindowsUpdateKind;
}

export interface DeviceWindowsFacts {
  osType: string;
  osVersion: string | null;
  osBuild: string | null;
  architecture: string | null;
}

export type WindowsApplicability =
  | { state: 'affected' | 'fixed' | 'not_applicable' }
  | { state: 'unknown'; reason: 'no_build' | 'unparsed_build' | 'unparsed_product' | 'between_builds' };

/**
 * `os_line` of a fact. Client and server are kept apart because they share build
 * numbers (Windows 11 24H2 and Server 2025 are both 26100) with different
 * revision ranges.
 */
export function windowsOsLine(key: WindowsProductKey): string {
  return `${key.family}-${key.buildMajor}-${key.arch}`;
}

const CLIENT_PRODUCT = /^Windows 1[01](?: version \w+)? for (32-bit|x64-based|ARM64-based) Systems$/i;
// "Windows Server 2022, 23H2 Edition (Server Core installation)". Server Core has
// the builds of the full installation, so both names give the same line.
const SERVER_PRODUCT = /^Windows Server(?: \d{4}|, version \w+)(?:, \w+ Edition)?(?: \(Server Core installation\))?$/i;

const PRODUCT_ARCH: Record<string, WindowsArch> = {
  '32-bit': 'x86',
  'x64-based': 'x64',
  'arm64-based': 'arm64',
};

/** `10.0.26100.10248` -> build 26100, revision 10248. Windows 10 / Server 2016 and later only. */
export function parseWindowsFixedVersion(value: string): { buildMajor: number; ubr: number } | null {
  const match = /^10\.0\.(\d{5})\.(\d+)$/.exec(value.trim());
  return match ? { buildMajor: Number(match[1]), ubr: Number(match[2]) } : null;
}

/**
 * The Windows line of an MSRC product name and its fixed build, or null when the
 * product is not Windows itself (an ADK, HLK or Store extension "on Windows 11")
 * or is older than Windows 10. The build number comes from the fixed build and
 * not from a table of version names, so a new Windows version needs no change here.
 */
export function parseMsrcWindowsProduct(productName: string, fixedVersion: string): WindowsProductKey | null {
  const fixed = parseWindowsFixedVersion(fixedVersion);
  if (!fixed) return null;
  const name = productName.trim();
  const client = CLIENT_PRODUCT.exec(name);
  if (client) {
    return { family: 'client', buildMajor: fixed.buildMajor, arch: PRODUCT_ARCH[client[1]!.toLowerCase()]! };
  }
  return SERVER_PRODUCT.test(name) ? { family: 'server', buildMajor: fixed.buildMajor, arch: 'x64' } : null;
}

// The start of a Windows 10 or later name; not an ADK or HLK "for Windows 11".
const WINDOWS_NAME = /^Windows (?:\d|Server\b)/i;
/** Builds of Windows 8.1, Server 2012 R2 and older: known, and left out on purpose. */
const OLDER_WINDOWS_BUILD = /^6\.\d\./;

/**
 * Looks like Windows itself, but `parseMsrcWindowsProduct` cannot read the name
 * or the build: a spelling that MSRC did not use before.
 */
export function isUnreadWindowsProduct(productName: string, fixedVersion: string): boolean {
  return WINDOWS_NAME.test(productName.trim())
    && !OLDER_WINDOWS_BUILD.test(fixedVersion.trim())
    && parseMsrcWindowsProduct(productName, fixedVersion) === null;
}

/**
 * MSRC's `SubType`, without spaces and case: the documents of 2023 to 2025 write
 * the hotpatch as "SecurityHotpatchUpdate", "Security HotPatch Update" and
 * "AzureHotpatch" too. `ignored`: the build is the version of the servicing
 * stack, not of Windows. `unknown`: a value that is not in this list yet.
 */
export function windowsUpdateKind(subType: string | null): WindowsUpdateKind | 'ignored' | 'unknown' {
  switch (subType?.toLowerCase().replace(/[^a-z]/g, '')) {
    case 'securityupdate':
    case 'monthlyrollup':
      return 'cumulative';
    case 'securityhotpatchupdate':
    case 'azurehotpatch':
    case 'securityonly':
    case 'standalonesecurityupdate':
      return 'standalone';
    case 'servicingstackupdate':
      return 'ignored';
    default:
      return 'unknown';
  }
}

const DEVICE_ARCH: Record<string, WindowsArch> = {
  amd64: 'x64',
  x86_64: 'x64',
  x64: 'x64',
  arm64: 'arm64',
  aarch64: 'arm64',
  '386': 'x86',
  i386: 'x86',
  i686: 'x86',
  x86: 'x86',
};

type DeviceBuild =
  | { key: WindowsProductKey; ubr: number }
  | { reason: 'no_build' | 'unparsed_build' | 'unparsed_product' };

export function deviceWindowsBuild(device: DeviceWindowsFacts): DeviceBuild {
  const build = device.osBuild?.trim();
  if (!build) return { reason: 'no_build' };
  // Without the revision ("26100") the installed update is not known.
  const match = /^(?:10\.0\.)?(\d{5})\.(\d+)$/.exec(build);
  if (!match) return { reason: 'unparsed_build' };

  const arch = DEVICE_ARCH[device.architecture?.trim().toLowerCase() ?? ''];
  const version = device.osVersion ?? '';
  const family: WindowsFamily | null = /\bserver\b/i.test(version)
    ? 'server'
    : /\bwindows\s+1[01]\b/i.test(version) ? 'client' : null;
  if (!arch || !family) return { reason: 'unparsed_product' };
  return { key: { family, buildMajor: Number(match[1]), arch }, ubr: Number(match[2]) };
}

/**
 * Decides one device against ALL facts of ONE CVE together. MSRC often lists two
 * builds for the same product, the normal update and the hotpatch; judged one at
 * a time, the normal one would report a device that the hotpatch has fixed.
 *
 * - at or above the newest cumulative build: fixed
 * - exactly on any listed build: fixed
 * - below every listed build: affected
 * - anything between, or above a standalone build that has no cumulative one: unknown
 *
 * `unknown` is not evidence in either direction: a caller must neither open nor
 * close a finding for it. `not_applicable` means that MSRC lists no fix of this
 * CVE for the device's Windows line.
 */
export function windowsApplicability(
  device: DeviceWindowsFacts,
  factsOfOneCve: readonly WindowsBuildFact[],
): WindowsApplicability {
  if (device.osType !== 'windows') return { state: 'not_applicable' };
  const installed = deviceWindowsBuild(device);
  if ('reason' in installed) return { state: 'unknown', reason: installed.reason };

  const line = windowsOsLine(installed.key);
  const applicable = factsOfOneCve.filter((fact) => fact.osLine === line);
  if (applicable.length === 0) return { state: 'not_applicable' };

  const builds: Array<{ ubr: number; kind: WindowsUpdateKind }> = [];
  for (const fact of applicable) {
    const fixed = parseWindowsFixedVersion(fact.fixedVersion);
    if (!fixed || fixed.buildMajor !== installed.key.buildMajor) return { state: 'unknown', reason: 'unparsed_build' };
    builds.push({ ubr: fixed.ubr, kind: fact.updateKind });
  }

  const cumulative = builds.filter((b) => b.kind === 'cumulative').map((b) => b.ubr);
  if (cumulative.length > 0 && installed.ubr >= Math.max(...cumulative)) return { state: 'fixed' };
  if (builds.some((b) => b.ubr === installed.ubr)) return { state: 'fixed' };
  if (installed.ubr < Math.min(...builds.map((b) => b.ubr))) return { state: 'affected' };
  return { state: 'unknown', reason: 'between_builds' };
}
