import { describe, expect, it } from 'vitest';

import {
  deviceWindowsBuild,
  parseMsrcWindowsProduct,
  windowsApplicability,
  windowsOsLine,
  windowsUpdateKind,
  type WindowsBuildFact,
} from './windowsApplicability';

// Names and builds as MSRC wrote them in 2024-Jun to 2026-Dec.
describe('parseMsrcWindowsProduct', () => {
  it.each([
    ['Windows 10 for x64-based Systems', '10.0.10240.20680', 'client-10240-x64'],
    ['Windows 10 Version 1809 for 32-bit Systems', '10.0.17763.7678', 'client-17763-x86'],
    ['Windows 11 version 21H2 for ARM64-based Systems', '10.0.22000.3019', 'client-22000-arm64'],
    ['Windows 11 Version 24H2 for x64-based Systems', '10.0.26100.10248', 'client-26100-x64'],
    ['Windows Server 2016', '10.0.14393.9782', 'server-14393-x64'],
    ['Windows Server 2022', '10.0.20348.2527', 'server-20348-x64'],
    ['Windows Server 2022 (Server Core installation)', '10.0.20348.2527', 'server-20348-x64'],
    ['Windows Server 2022, 23H2 Edition (Server Core installation)', '10.0.25398.950', 'server-25398-x64'],
    ['Windows Server 2025', '10.0.26100.34029', 'server-26100-x64'],
  ])('%s %s -> %s', (name, build, line) => {
    const key = parseMsrcWindowsProduct(name, build);
    expect(key && windowsOsLine(key)).toBe(line);
  });

  it.each([
    ['Windows 11 HLK 24H2', '10.0.26100.1742'],
    ['Windows ADK for Windows 11, version 24H2', '10.0.26100.2454'],
    ['Windows Driver Kit (WDK)', '10.0.26100.1'],
    ['Windows SDK', '10.0.26100.1'],
    ['HEVC Video Extensions from Device Manufacturer on Windows Server 2025', '10.0.26100.1'],
    ['Microsoft .NET Framework 4.8.1 on Windows Server 2022', '10.0.20348.1'],
    ['Windows Admin Center', '10.0.26100.1'],
    // Before Windows 10 the revision does not tell which updates are installed.
    ['Windows Server 2012 R2', '6.3.9600.23000'],
    ['Windows Server 2012 R2', '1.001'],
    ['Windows 11 Version 24H2 for x64-based Systems', '26100.10248'],
  ])('%s %s is not a Windows line', (name, build) => {
    expect(parseMsrcWindowsProduct(name, build)).toBeNull();
  });
});

describe('windowsUpdateKind', () => {
  it.each([
    ['Security Update', 'cumulative'],
    ['Security Hotpatch Update', 'standalone'],
    ['Security Only', 'standalone'],
    // Other spellings in the documents of 2023 to 2025.
    ['SecurityHotpatchUpdate', 'standalone'],
    ['Security HotPatch Update', 'standalone'],
    ['AzureHotpatch', 'standalone'],
    ['Standalone Security Update', 'standalone'],
    // Its build is the version of the servicing stack, not of Windows.
    ['Servicing Stack Update', 'ignored'],
    ['ServicingStackUpdate', 'ignored'],
    ['Something new', 'unknown'],
    [null, 'unknown'],
  ])('%s -> %s', (subType, kind) => {
    expect(windowsUpdateKind(subType)).toBe(kind);
  });
});

const device = (osBuild: string | null, over: Partial<Parameters<typeof deviceWindowsBuild>[0]> = {}) => ({
  osType: 'windows', osVersion: 'Microsoft Windows 11 Pro 24H2', osBuild, architecture: 'amd64', ...over,
});

describe('deviceWindowsBuild', () => {
  it.each([
    ['Microsoft Windows 11 Pro 24H2', 'amd64', 'client-26100-x64'],
    ['Microsoft Windows 10 Enterprise LTSC 2021 21H2', '386', 'client-26100-x86'],
    ['Microsoft Windows 11 Pro 24H2', 'arm64', 'client-26100-arm64'],
    ['Microsoft Windows Server 2025 Standard 24H2', 'x86_64', 'server-26100-x64'],
  ])('%s on %s -> %s', (osVersion, architecture, line) => {
    const build = deviceWindowsBuild(device('26100.4061', { osVersion, architecture }));
    expect('key' in build && windowsOsLine(build.key)).toBe(line);
  });

  it.each([
    [device(null), 'no_build'],
    [device('  '), 'no_build'],
    [device('26100'), 'unparsed_build'],
    [device('9600.22000'), 'unparsed_build'],
    [device('26100.1', { osVersion: null }), 'unparsed_product'],
    [device('26100.1', { architecture: 'mips' }), 'unparsed_product'],
  ])('%j -> %s', (input, reason) => {
    expect(deviceWindowsBuild(input)).toEqual({ reason });
    expect(windowsApplicability(input, [])).toEqual({ state: 'unknown', reason });
  });
});

describe('windowsApplicability', () => {
  const fact = (ubr: number, updateKind: WindowsBuildFact['updateKind'] = 'cumulative', osLine = 'client-26100-x64'): WindowsBuildFact =>
    ({ osLine, fixedVersion: `10.0.26100.${ubr}`, updateKind });
  const state = (ubr: number, facts: WindowsBuildFact[]) => windowsApplicability(device(`26100.${ubr}`), facts);

  it('one build: below is affected, equal and above are fixed', () => {
    expect(state(10247, [fact(10248)])).toEqual({ state: 'affected' });
    expect(state(10248, [fact(10248)])).toEqual({ state: 'fixed' });
    expect(state(10300, [fact(10248)])).toEqual({ state: 'fixed' });
  });

  // December 2026, Windows 11 24H2: 10248 is the normal update, 10185 the hotpatch.
  describe('normal update and hotpatch together', () => {
    const pair = [fact(10248), fact(10185, 'standalone')];

    it.each([
      [10184, { state: 'affected' }],
      [10185, { state: 'fixed' }],
      [10200, { state: 'unknown', reason: 'between_builds' }],
      [10248, { state: 'fixed' }],
      [10249, { state: 'fixed' }],
    ])('revision %i -> %j, in any order of the facts', (ubr, expected) => {
      expect(state(ubr, pair)).toEqual(expected);
      expect(state(ubr, [...pair].reverse())).toEqual(expected);
    });

    it('last month\'s hotpatch is still affected', () => {
      expect(state(9911, pair)).toEqual({ state: 'affected' });
    });
  });

  it('two normal builds: only the newer one covers everything above it', () => {
    const facts = [fact(10229), fact(10248)];
    expect(state(10228, facts)).toEqual({ state: 'affected' });
    expect(state(10229, facts)).toEqual({ state: 'fixed' });
    expect(state(10240, facts)).toEqual({ state: 'unknown', reason: 'between_builds' });
    expect(state(10248, facts)).toEqual({ state: 'fixed' });
  });

  it('only a hotpatch: a higher build does not prove the fix', () => {
    const facts = [fact(9911, 'standalone')];
    expect(state(9910, facts)).toEqual({ state: 'affected' });
    expect(state(9911, facts)).toEqual({ state: 'fixed' });
    expect(state(9974, facts)).toEqual({ state: 'unknown', reason: 'between_builds' });
  });

  it('never compares a client with the server facts of the same build number', () => {
    const facts = [fact(34029, 'cumulative', 'server-26100-x64'), fact(10248)];
    expect(state(10248, facts)).toEqual({ state: 'fixed' });
    const server = device('26100.33000', { osVersion: 'Microsoft Windows Server 2025 Standard 24H2' });
    expect(windowsApplicability(server, facts)).toEqual({ state: 'affected' });
  });

  it('is not applicable without a fix for the device\'s line, or on another platform', () => {
    expect(state(1, [fact(10248, 'cumulative', 'client-26100-arm64')])).toEqual({ state: 'not_applicable' });
    expect(windowsApplicability(device('26100.1', { osType: 'macos' }), [fact(10248)])).toEqual({ state: 'not_applicable' });
  });

  it('a stored build that cannot be read proves nothing', () => {
    const broken: WindowsBuildFact = { osLine: 'client-26100-x64', fixedVersion: 'see note', updateKind: 'cumulative' };
    expect(state(1, [broken, fact(10248)])).toEqual({ state: 'unknown', reason: 'unparsed_build' });
  });
});
