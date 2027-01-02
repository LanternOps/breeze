import '@/lib/i18n';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { worstContrast } from '../../testUtils/themeContrast';
import { severityOrder } from './alertConfig';
import AlertsSummary from './AlertsSummary';

/** The box under the tiles goes from `card` to this. */
const BOX = ['', 'bg-secondary/30'];

describe.each(['light', 'dark'] as const)('the tiles above the alerts in the %s theme', (theme) => {
  it.each([['with alerts', 3], ['with none', 0]] as const)('%s can be read: number and word at least 4.5 to 1', (_name, count) => {
    render(<AlertsSummary alerts={severityOrder.map((severity) => ({ severity, count }))} />);
    const tiles = screen.getAllByRole('button');
    expect(tiles).toHaveLength(severityOrder.length);
    for (const tile of tiles) {
      const texts = within(tile).getAllByText(/./).filter((el) => el.tagName === 'SPAN');
      expect(texts).toHaveLength(2);
      for (const text of texts) {
        // Under the pointer the background of an empty tile is the darker one.
        const hovered = tile.className.replace(/(?:^| )bg-\S+(?= hover:bg-)/, '').replace('hover:bg-', 'bg-');
        for (const [box, own] of BOX.flatMap((box) => [[box, tile.className], [box, hovered]] as const)) {
          const { ratio } = worstContrast(theme, text.className, [box, own], ['card']);
          expect(ratio, `"${text.textContent}" of ${tile.title} on ${box || 'card'}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });
});
