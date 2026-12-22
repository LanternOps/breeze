import { describe, expect, it } from 'vitest';
import { shortenSoftwareRemovalReason, softwareRemovalReasonHint } from './softwareRemovalReason';

const MAX = 500;
const PHRASES = {
  noSilentUninstaller: 'refusing to guess silent switches',
  stillPresent: 'it is still present in this device\'s software inventory',
  accessDenied: 'Access is denied.',
  unsupported: 'software uninstall unsupported on freebsd',
  timedOut: 'command timed out',
  notFound: 'No installed package found matching input criteria.',
} as const;

describe('softwareRemovalReasonHint', () => {
  it('names the reason it recognizes, and nothing for any other', () => {
    for (const [hint, phrase] of Object.entries(PHRASES)) expect(softwareRemovalReasonHint(`uninstall failed: ${phrase}`)).toBe(hint);
    expect(softwareRemovalReasonHint('exit status 1')).toBeNull();
    expect(softwareRemovalReasonHint('')).toBeNull();
  });

  it('prefers the agent\'s own conclusion to the package manager\'s output', () => {
    expect(softwareRemovalReasonHint(`${PHRASES.notFound} registry fallback: ${PHRASES.noSilentUninstaller}`)).toBe('noSilentUninstaller');
  });
});

describe('shortenSoftwareRemovalReason', () => {
  it('leaves a reason that fits as it is', () => {
    expect(shortenSoftwareRemovalReason('x'.repeat(MAX), MAX)).toBe('x'.repeat(MAX));
  });

  it('keeps the start and the end of a long one', () => {
    const cut = shortenSoftwareRemovalReason(`START ${'x'.repeat(5000)} END`, MAX);
    expect(cut).toHaveLength(MAX);
    expect(cut).toMatch(/^START x+…x+ END$/);
  });

  it('has the hint of the full reason wherever its phrase stands', () => {
    for (const [hint, phrase] of Object.entries(PHRASES)) {
      for (let before = 0; before <= 1500; before += 7) {
        const cut = shortenSoftwareRemovalReason(`${'x '.repeat(before / 2)}${phrase}${' y'.repeat((1500 - before) / 2)}`, MAX);
        expect(cut.length, `${hint} after ${before}`).toBeLessThanOrEqual(MAX);
        expect(softwareRemovalReasonHint(cut), `${hint} after ${before}`).toBe(hint);
      }
    }
  });

  it('keeps the hint of the full reason when the end alone would give another', () => {
    const cut = shortenSoftwareRemovalReason(`${'x '.repeat(400)}${PHRASES.noSilentUninstaller}${' y'.repeat(400)} ${PHRASES.notFound}`, MAX);
    expect(softwareRemovalReasonHint(cut)).toBe('noSilentUninstaller');
  });
});
