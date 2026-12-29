import { describe, expect, it } from 'vitest';
import { patchProviderKey, providerKeyString } from './providerKey';

describe('patchProviderKey', () => {
  it('derives the winget provider from a third-party patch', () => {
    expect(patchProviderKey({ source: 'third_party', externalId: 'winget:Zoom.Zoom' }))
      .toEqual({ provider: 'winget', packageId: 'Zoom.Zoom' });
  });

  it('keys by the external id prefix, not by the source column', () => {
    // `patches.source` says `third_party` for winget; the provider only shows in the prefix.
    expect(patchProviderKey({ source: 'microsoft', externalId: 'winget:Zoom.Zoom' }))
      .toEqual({ provider: 'winget', packageId: 'Zoom.Zoom' });
  });

  it.each([
    ['a Windows update', 'KB5031234'],
    ['no external id', null],
    ['an empty package id', 'winget:'],
    ['a package id with a space', 'winget:bad id'],
    ['a package id with a path', 'winget:../x'],
    ['another provider', 'choco:7zip'],
    ['an upper-case prefix', 'WINGET:Zoom.Zoom'],
    ['a 129-character package id', `winget:a${'b'.repeat(128)}`],
  ])('returns null for %s', (_label, externalId) => {
    expect(patchProviderKey({ source: 'third_party', externalId })).toBeNull();
  });
});

describe('providerKeyString', () => {
  it('lower-cases the package id so one package has one key', () => {
    expect(providerKeyString({ provider: 'winget', packageId: 'Zoom.Zoom' })).toBe('winget:zoom.zoom');
    expect(providerKeyString({ provider: 'winget', packageId: 'zoom.ZOOM' })).toBe('winget:zoom.zoom');
  });
});
