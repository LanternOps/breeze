import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Wisp autonomy ladder W03b (#12956, plan D13 / S1): every API process logs the
 * four inputs of wispActingAvailable once at start-up. Source-level, like
 * index.clusterCache.test.ts; the worker's line is pinned behaviourally in
 * worker.boot.test.ts. Anchors are statement regexes at line start, so a
 * comment naming the call cannot satisfy them.
 */
const indexSource = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');

describe('Wisp acting inputs start-up line (index.ts)', () => {
  it('logs wispActingInputsSummary() exactly once, inside bootstrap after config validation', () => {
    const pattern = /^[ \t]*console\.log\('\[wisp\] acting inputs', JSON\.stringify\(wispActingInputsSummary\(\)\)\);/gm;
    const matches = [...indexSource.matchAll(pattern)];
    expect(matches).toHaveLength(1);
    const at = matches[0]!.index!;
    const bootstrap = indexSource.indexOf('async function bootstrap(): Promise<void> {');
    const validated = indexSource.search(/^[ \t]*console\.log\(`\[config\] Validated: /m);
    expect(bootstrap).toBeGreaterThan(-1);
    expect(validated).toBeGreaterThan(bootstrap);
    expect(at).toBeGreaterThan(validated);
  });
});
