import { applyLocale } from '@/lib/i18n';
import { describe, expect, it } from 'vitest';
import { formatOsBuild, formatOsLabel } from './formatOsLabel';

describe('formatOsBuild (#9610) — shared by header and Details', () => {
  it('prefers a reported build', () => {
    expect(formatOsBuild('windows', 'Microsoft Windows 11 Pro', '22631')).toBe('22631');
  });

  it('derives the build from a bare NT osVersion when osBuild is empty', () => {
    expect(formatOsBuild('windows', '10.0.22631.4317', null)).toBe('22631');
    expect(formatOsBuild('windows', '11.0.22631', '')).toBe('22631');
  });

  it('handles OS type case and whitespace-only builds', () => {
    expect(formatOsBuild('Windows', '10.0.22631', '  ')).toBe('22631');
    expect(formatOsBuild('windows', '10.0', null)).toBeNull();
  });

  it('returns null when nothing is derivable', () => {
    expect(formatOsBuild('windows', 'Microsoft Windows 11 Pro', null)).toBeNull();
    expect(formatOsBuild('macos', 'darwin 26.5.1', null)).toBeNull();
    expect(formatOsBuild(null, null, null)).toBeNull();
  });
});

describe('formatOsLabel (#9026)', () => {
  it('turns a bare Windows dotted version into "Windows 11 (build N)"', () => {
    expect(formatOsLabel('windows', '11.0.22631')).toBe('Windows 11 (build 22631)');
    expect(formatOsLabel('windows', '10.0.22631.4317')).toBe('Windows 11 (build 22631)');
    expect(formatOsLabel('windows', '10.0.19045')).toBe('Windows 10 (build 19045)');
    // Windows 11 kept NT 10.0; build 22000 is the first Windows 11 build.
    expect(formatOsLabel('windows', '10.0.21999')).toBe('Windows 10 (build 21999)');
    expect(formatOsLabel('windows', '10.0.22000')).toBe('Windows 11 (build 22000)');
  });

  it('is case-insensitive on the OS type and tolerates a missing type or version', () => {
    expect(formatOsLabel('Windows', 'Microsoft Windows 11 Pro', '22631')).toBe('Windows 11 Pro (build 22631)');
    expect(formatOsLabel('macos', '')).toBe('macOS');
    expect(formatOsLabel(undefined, undefined)).toBe('Unknown OS');
    expect(formatOsLabel(null, '14.1-RELEASE')).toBe('14.1-RELEASE');
  });

  it('keeps the edition the agent reports and appends the build from osBuild', () => {
    expect(formatOsLabel('windows', 'Microsoft Windows 11 Pro', '22631.4317')).toBe(
      'Windows 11 Pro (build 22631)',
    );
    expect(formatOsLabel('windows', 'Microsoft Windows Server 2022 Datacenter', '20348.2966')).toBe(
      'Windows Server 2022 Datacenter (build 20348)',
    );
    expect(formatOsLabel('windows', 'Microsoft Windows 11 Pro')).toBe('Windows 11 Pro');
  });

  it('labels macOS versions, including the darwin-prefixed agent form', () => {
    expect(formatOsLabel('macos', '15.1')).toBe('macOS 15.1');
    expect(formatOsLabel('macos', 'darwin 15.7.7')).toBe('macOS 15.7.7');
  });

  it('labels Linux as distro + version', () => {
    expect(formatOsLabel('linux', 'debian 12.12')).toBe('Debian 12.12');
    expect(formatOsLabel('linux', 'ubuntu 24.04')).toBe('Ubuntu 24.04');
    expect(formatOsLabel('linux', '')).toBe('Linux');
  });

  it('falls back to the raw string for an unknown OS type', () => {
    expect(formatOsLabel('freebsd', '14.1-RELEASE')).toBe('14.1-RELEASE');
    expect(formatOsLabel('', '')).toBe('Unknown OS');
  });
});

it('names an unknown system in the language of the page, and a known one as before', async () => {
  try {
    await applyLocale('de-DE');
    expect(formatOsLabel(undefined, undefined)).toBe('Unbekanntes Betriebssystem');
    expect(formatOsLabel('freebsd', '')).toBe('freebsd');
    expect(formatOsLabel('windows', '11.0.22631')).toBe('Windows 11 (build 22631)');
  } finally { await applyLocale('en'); }
});
