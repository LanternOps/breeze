import { useMemo, useState } from 'react';

// Theme-token palette so both light and dark mode resolve per-theme values;
// order mirrors the dashboard's series precedence (brand, then status hues).
export const defaultColors = [
  'hsl(var(--primary))',
  'hsl(var(--success))',
  'hsl(var(--warning-strong))',
  'hsl(var(--info))',
  'hsl(var(--destructive))',
  'hsl(var(--chart-neutral))'
];

/** As many lines as there are colours are drawn at first; the others wait in the legend. */
export const LINES_AT_FIRST = defaultColors.length;

/** One per round through the colours, the plain line first. */
const DASHES = [undefined, '6 3', '2 3', '12 4', '10 3 2 3', '4 6', '14 3 6 3', '6 3 2 3 2 3', '1 5', '16 8'];

export type LineLook = { color: string; dash?: string };

/** The look of a place. No two places share one: first the colours, then each colour again with a dash pattern. */
export function lookOf(place: number): LineLook {
  const round = Math.floor(place / defaultColors.length);
  return {
    color: defaultColors[place % defaultColors.length]!,
    dash: round < DASHES.length ? DASHES[round] : `${round + 8} 3 ${round} 3`
  };
}

type Point = Record<string, number | string | null>;
export type RankedLine = { key: string; label: string; average: number | null };

/** The mean of what was measured; a gap is no zero. */
function averageOf(data: readonly Point[], key: string): number | null {
  let sum = 0;
  let count = 0;
  for (const point of data) {
    const value = point[key];
    if (typeof value !== 'number') continue;
    sum += value;
    count += 1;
  }
  return count === 0 ? null : sum / count;
}

/**
 * Which lines of a chart are drawn when it has more than it has colours. Every line that is on holds
 * a place, and keeps it, so switching one changes the look of no other.
 */
export function useManyLines(series: ReadonlyArray<{ key: string; label: string }>, data: readonly Point[], active: boolean) {
  const ranked = useMemo<RankedLine[]>(
    () =>
      active
        ? series
            .map(({ key, label }) => ({ key, label, average: averageOf(data, key) }))
            .sort((a, b) => (b.average ?? -Number.MAX_VALUE) - (a.average ?? -Number.MAX_VALUE))
        : [],
    [series, data, active]
  );
  // Null until the person switches one: the busiest are then those of the values that are shown.
  const [chosen, setChosen] = useState<Array<string | null> | null>(null);
  const known = new Map(series.map((item) => [item.key, item]));
  // Nor is a choice kept that names only lines which are gone; with all switched off it names none.
  const kept = chosen !== null && (chosen.every((key) => key === null) || chosen.some((key) => key !== null && known.has(key)));
  const places = kept ? chosen : ranked.slice(0, LINES_AT_FIRST).map((line) => line.key);

  const toggle = (key: string) => {
    const next = [...places];
    const at = next.indexOf(key);
    if (at !== -1) next[at] = null;
    else {
      const free = next.indexOf(null);
      if (free === -1) next.push(key);
      else next[free] = key;
    }
    setChosen(next);
  };

  const drawn = places.flatMap((key, place) => {
    const item = key === null ? undefined : known.get(key);
    return item ? [{ key: item.key, label: item.label, ...lookOf(place) }] : [];
  });
  return { ranked, drawn, toggle };
}
