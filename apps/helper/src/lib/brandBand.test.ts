import { contrastRatio, MIN_CONTRAST_RATIO } from '@breeze-brand-contrast';
import { describe, expect, it } from 'vitest';

import { bandColors } from './brandBand';

// Read as source text (a plain `?raw` import of CSS is emptied by vitest).
const tokensCss = Object.values(
  import.meta.glob('../styles/tokens.css', { query: '?raw', import: 'default', eager: true }) as Record<string, string>,
)[0] ?? '';

describe('bandColors', () => {
  it('puts white ink on a dark brand colour', () => {
    expect(bandColors('#1D4ED8')).toEqual({ bg: '#1D4ED8', fg: '#FFFFFF' });
  });

  it('puts dark ink on a light brand colour', () => {
    expect(bandColors('#FDE047')).toEqual({ bg: '#FDE047', fg: '#191A1F' });
  });

  it('bandColors falls back when neither ink reaches 4.5', () => {
    expect(bandColors('#777777')).toBeNull();
  });

  it.each(['not-a-colour', '#fff', '#12345', 'red', '', '#1D4ED8;', ' #1D4ED8'])('%j is not a colour', (v) => {
    expect(bandColors(v)).toBeNull();
  });

  it('null and undefined use the default band', () => {
    expect(bandColors(null)).toBeNull();
    expect(bandColors(undefined)).toBeNull();
  });

  it('the default band is Breeze colours in both themes, never the (brandable) accent', () => {
    const blocks = tokensCss.split(/:root\[data-theme='dark'\]/);
    expect(blocks).toHaveLength(2);
    for (const block of blocks) {
      expect(block).toMatch(/--ws-band-bg:\s*hsl\(/);
      expect(block).toMatch(/--ws-band-fg:\s*hsl\(/);
    }
    expect(tokensCss).not.toMatch(/--ws-band-(bg|fg):\s*var\(/);
  });

  it('every accepted pair reaches the shared threshold', () => {
    for (let v = 0; v < 256; v += 17) {
      const hex = `#${v.toString(16).padStart(2, '0').repeat(3)}`.toUpperCase();
      const out = bandColors(hex);
      if (out) expect(contrastRatio(out.bg, out.fg)).toBeGreaterThanOrEqual(MIN_CONTRAST_RATIO);
    }
  });
});
