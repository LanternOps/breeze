import { describe, expect, it } from 'vitest';
import { expectReadable, PANE_BASES, worstContrast } from '../testUtils/themeContrast';

/** The green fill: white on it was 3.85:1 in the light theme. */
describe('the success fill', () => {
  it('keeps its label at 4.5:1 in both themes', () => {
    expectReadable('bg-success', 'bg-success text-success-foreground', [], PANE_BASES);
  });

  it.each([
    ['light', 1.86],
    ['dark', 2.71],
  ] as const)('%s: its distance to the grey of offline in the status charts is not smaller than it was', (theme, was) => {
    const { ratio } = worstContrast(theme, 'bg-chart-neutral text-success', [], PANE_BASES);
    expect(Number(ratio.toFixed(2))).toBeGreaterThanOrEqual(was);
  });
});
