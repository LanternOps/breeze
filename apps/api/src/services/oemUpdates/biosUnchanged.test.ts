import { describe, expect, it } from 'vitest';
import type { OemUpdateRunResult } from '@breeze/shared';
import { biosUnchanged, biosUnchangedErrorCode, failBiosItems, needsDisplayForBiosFlash } from './biosUnchanged';

// #14541 item 9. On the lab OptiPlex 7060 (no monitor) DCU staged BIOS 1.32.0,
// the machine restarted, and the BIOS was still 1.17.0 while the run read as a
// success. Dell's x060 desktops skip a staged BIOS update when no display is
// attached; with Dell's own /novideo switch the same package flashed.
describe('needsDisplayForBiosFlash', () => {
  it.each([
    ['OptiPlex 7060', true],
    ['OptiPlex 5060', true],
    ['OptiPlex 3060', true],
    ['optiplex  7060 ', true],
    ['OptiPlex 7060 Micro', true],
    ['OptiPlex 7070', false],
    ['OptiPlex 70600', false],
    ['Latitude 7060', false],
    ['', false],
  ])('%s → %s', (model, want) => {
    expect(needsDisplayForBiosFlash(model)).toBe(want);
  });

  it('reads no model as no', () => {
    expect(needsDisplayForBiosFlash(null)).toBe(false);
    expect(needsDisplayForBiosFlash(undefined)).toBe(false);
  });
});

describe('biosUnchanged', () => {
  it.each([
    ['1.17.0', '1.17.0', true],
    [' 1.17.0', '1.17.0 ', true],
    ['A12', 'a12', true],
    ['1.17.0', '1.32.0', false],
    [null, '1.17.0', false],
    ['1.17.0', null, false],
    ['', '', false],
  ])('%s → %s = %s', (before, after, want) => {
    expect(biosUnchanged(before, after)).toBe(want);
  });
});

describe('biosUnchangedErrorCode', () => {
  it('names the display for the x060 desktops on the Dell lane only', () => {
    expect(biosUnchangedErrorCode('dell', 'OptiPlex 7060')).toBe('bios_unchanged_needs_display');
    expect(biosUnchangedErrorCode('dell', 'Latitude 7420')).toBe('bios_unchanged_after_restart');
    expect(biosUnchangedErrorCode('hp', 'OptiPlex 7060')).toBe('bios_unchanged_after_restart');
    expect(biosUnchangedErrorCode('dell', null)).toBe('bios_unchanged_after_restart');
  });
});

function result(items: OemUpdateRunResult['items'], over: Partial<OemUpdateRunResult> = {}): OemUpdateRunResult {
  return {
    lane: 'dell', outcome: 'success_reboot_required', toolVersion: '5.7.2', rawExitCode: 1, errorCode: null,
    rebootRequired: true, shutdownRequired: false, items, skippedCategories: [], takeover: 'not_attempted', ...over,
  } as OemUpdateRunResult;
}

describe('failBiosItems', () => {
  const bios = { title: 'Dell OptiPlex 7060 System BIOS', category: 'bios', version: '1.32.0', result: 'installed' } as const;
  const driver = { title: 'Intel Management Engine Components Installer', category: 'driver', version: '2423.6.40.0', result: 'installed' } as const;

  it('fails the BIOS item of a BIOS-only run, and the run with it', () => {
    const next = failBiosItems(result([bios]), 'bios_unchanged_needs_display');
    expect(next).not.toBeNull();
    expect(next!.items).toEqual([{ ...bios, result: 'failed' }]);
    expect(next!.outcome).toBe('failed');
    expect(next!.errorCode).toBe('bios_unchanged_needs_display');
  });

  it('makes a run with other installed items partial', () => {
    const next = failBiosItems(result([bios, driver]), 'bios_unchanged_after_restart');
    expect(next!.items.map((i) => i.result)).toEqual(['failed', 'installed']);
    expect(next!.outcome).toBe('partial');
  });

  it('changes nothing when no BIOS item was reported installed', () => {
    expect(failBiosItems(result([driver]), 'bios_unchanged_after_restart')).toBeNull();
    expect(failBiosItems(result([{ ...bios, result: 'failed' }], { outcome: 'failed' }), 'bios_unchanged_after_restart')).toBeNull();
    expect(failBiosItems(result([]), 'bios_unchanged_after_restart')).toBeNull();
  });

  it('leaves an outcome that is already a failure as it is', () => {
    const next = failBiosItems(result([bios, { ...driver, result: 'failed' }], { outcome: 'failed' }), 'bios_unchanged_after_restart');
    expect(next!.outcome).toBe('failed');
  });
});
