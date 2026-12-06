import { describe, expect, it } from 'vitest';
import { maturityForOs } from './maturityForOs';

describe('maturityForOs', () => {
  it('maps macOS and Linux to their remote desktop keys', () => {
    expect(maturityForOs('macos')).toBe('remote_desktop_macos');
    expect(maturityForOs('linux')).toBe('remote_desktop_linux');
  });

  it('returns no key for Windows or an unknown OS', () => {
    expect(maturityForOs('windows')).toBeNull();
    expect(maturityForOs(null)).toBeNull();
    expect(maturityForOs(undefined)).toBeNull();
    expect(maturityForOs('freebsd')).toBeNull();
  });
});
