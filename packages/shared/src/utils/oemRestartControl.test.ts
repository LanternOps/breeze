import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  OEM_CATEGORIES,
  OEM_LANES,
  OEM_RESTART_CONTROLLED_CATEGORIES,
  oemCategoryNeedsRestartControl,
  oemLaneNeedsRestartControlForEveryCategory,
} from './oemUpdates';

// The TS half of the #14673 contract. The Go half
// (agent/internal/oemupdates/restart_control_contract_test.go) reads the same
// fixture and fails when a lane's SkippedForNoReboot() differs from it.

const fixture: { lanes: Record<string, string[]> } = JSON.parse(
  readFileSync(join(__dirname, '../fixtures/oem-restart-controlled-categories.json'), 'utf8'),
);

describe('OEM_RESTART_CONTROLLED_CATEGORIES', () => {
  it('is mirrored exactly by the generated fixture the Go contract test reads', () => {
    const generated = Object.fromEntries(OEM_LANES.map((lane) => [lane, [...OEM_RESTART_CONTROLLED_CATEGORIES[lane]]]));
    expect(
      fixture.lanes,
      'oem-restart-controlled-categories.json "lanes" is stale. Replace it with:\n' + JSON.stringify(generated, null, 2),
    ).toEqual(generated);
  });

  it('treats every Dell category as needing a restart Breeze controls (decision 2026-12-20)', () => {
    for (const category of OEM_CATEGORIES) expect(oemCategoryNeedsRestartControl('dell', category), category).toBe(true);
    expect(oemLaneNeedsRestartControlForEveryCategory('dell')).toBe(true);
  });

  it.each(['hp', 'surface', 'lenovo'] as const)('leaves %s at BIOS and firmware only', (lane) => {
    expect(OEM_CATEGORIES.filter((category) => oemCategoryNeedsRestartControl(lane, category))).toEqual(['bios', 'firmware']);
    expect(oemLaneNeedsRestartControlForEveryCategory(lane)).toBe(false);
  });

  it('lists only known categories, once each, in OEM_CATEGORIES order', () => {
    for (const lane of OEM_LANES) {
      const list = OEM_RESTART_CONTROLLED_CATEGORIES[lane];
      expect(list, lane).toEqual(OEM_CATEGORIES.filter((category) => list.includes(category)));
    }
  });
});
