/**
 * Guard: no new caller of `fetchAllDevices` (lib/devicesFetch.ts).
 * It walks the whole device list into memory, which is the truncation and cost
 * problem the shared device list (DeviceListView) replaces. The two callers
 * below are the only ones allowed; the set may shrink, never grow.
 * Spec: docs/superpowers/specs/web-ui/2026-12-11-shared-list-component-spec.md section 3.15.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listSourceFiles, stripComments, WEB_SRC } from './uiCoherenceGuard';

const DEFINITION = 'lib/devicesFetch.ts';

const ALLOWED_CALLERS = [
  'components/devices/DevicesPage.tsx',
  'components/integrations/unifi/unifiHelpers.ts',
];

/** An import of the name, or a call to it. Run on comment-stripped source. */
export function callsFetchAllDevices(strippedSource: string): boolean {
  return (
    /\bimport\b[^;]*\bfetchAllDevices\b/.test(strippedSource) ||
    /\bfetchAllDevices\s*\(/.test(strippedSource)
  );
}

describe('no-new-fetch-all-devices', () => {
  it('is called only from the two allowed files', () => {
    const callers = listSourceFiles()
      .filter((rel) => rel !== DEFINITION)
      .filter((rel) => callsFetchAllDevices(stripComments(readFileSync(join(WEB_SRC, rel), 'utf8'))));
    expect(
      callers,
      'New caller of fetchAllDevices. Mount DeviceListView (or a picker on POST /devices/query) instead; ' +
        'fetchAllDevices loads every device into memory. See docs/agents/ui-coherence.md section 7.',
    ).toEqual(ALLOWED_CALLERS);
  }, 30_000);

  it('matches an import and a call, not a comment (matcher self-check)', () => {
    const strip = (s: string) => stripComments(s);
    expect(callsFetchAllDevices(strip(`import { fetchAllDevices } from '@/lib/devicesFetch';`))).toBe(true);
    expect(callsFetchAllDevices(strip(`const r = await fetchAllDevices({ limit: 1 });`))).toBe(true);
    expect(callsFetchAllDevices(strip(`// uses fetchAllDevices\n/** fetchAllDevices(x) */\nconst a = 1;`))).toBe(false);
  });
});
