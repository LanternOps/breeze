// What the history charts keep in the address of the network asset page:
// `#monitoring&chart.range=7d&chart.oids=1.3.6.1,1.3.6.2`. `chart.oids=none` is
// a person's empty choice; no key at all means that nobody chose.

import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { VALID_TABS } from './types';
import { MAX_SELECTED_OIDS, RANGE_BUCKET, type MetricRange } from './useAssetMetrics';

export const METRIC_RANGES = Object.keys(RANGE_BUCKET) as MetricRange[];
export const DEFAULT_RANGE: MetricRange = '24h';

const RANGE_KEY = 'chart.range';
const OIDS_KEY = 'chart.oids';
const NONE = 'none';

export function parseChartRange(hash: string): MetricRange {
  const value = parseHashGrammar(hash, VALID_TABS).params[RANGE_KEY]?.[0];
  return METRIC_RANGES.find((range) => range === value) ?? DEFAULT_RANGE;
}

/** The chosen OIDs joined by a comma (equal by value between two reads), '' for none, null for no choice. */
export function parseChartOids(hash: string): string | null {
  const values = parseHashGrammar(hash, VALID_TABS).params[OIDS_KEY];
  if (!values) return null;
  return values.filter((value) => value !== NONE).slice(0, MAX_SELECTED_OIDS).join(',');
}

export function writeChartHash(hash: string, change: { range?: MetricRange; oids?: readonly string[] }): string {
  return writeHashKeys(hash, {
    ...(change.range && { [RANGE_KEY]: change.range === DEFAULT_RANGE ? null : [change.range] }),
    ...(change.oids && { [OIDS_KEY]: change.oids.length > 0 ? [...change.oids] : [NONE] }),
  }, VALID_TABS);
}
