import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  OEM_CATEGORIES,
  OEM_LANES,
  OEM_RESTART_CONTROLLED_CATEGORIES,
  OEM_VENDOR_RESTART_RESERVE_MINUTES,
  oemCategoryNeedsRestartControl,
  oemLaneNeedsRestartControlForEveryCategory,
  oemMinWindowHours,
  oemWindowTooShort,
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

// #14713: a run on a lane whose tool restarts the device by itself has to end, restart
// included, before the window closes.
describe('the room a restarting lane needs before its window closes', () => {
  it('is the 110 minutes the agent allows one run plus 10 for the vendor tool to restart the device', () => {
    const runner = readFileSync(join(__dirname, '../../../../agent/internal/oemupdates/runner.go'), 'utf8');
    const limit = /maxRunDuration\s*=\s*(\d+)\s*\*\s*time\.Minute/.exec(runner);
    expect(limit, 'maxRunDuration moved: re-read the comment on OEM_VENDOR_RESTART_RESERVE_MINUTES').not.toBeNull();
    expect(OEM_VENDOR_RESTART_RESERVE_MINUTES).toBe(Number(limit![1]) + 10);
    expect(OEM_VENDOR_RESTART_RESERVE_MINUTES).toBe(120);
  });

  it('makes 3 hours the shortest window that holds a Dell run', () => {
    expect(oemMinWindowHours('dell')).toBe(3);
    expect([1, 2, 3, 4, 8].map((hours) => oemWindowTooShort('dell', hours))).toEqual([true, true, false, false, false]);
  });

  it.each(['hp', 'surface', 'lenovo'] as const)('leaves %s able to use the shortest window', (lane) => {
    expect(oemMinWindowHours(lane)).toBe(1);
    expect(oemWindowTooShort(lane, 1)).toBe(false);
  });
});
