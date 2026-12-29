/**
 * Guard: the filter bar from before the shared one does not come back
 * (#14888). Its last user was the Alerts page. There is no baseline: a list
 * filters with `components/shared/filter/FilterBar.tsx`, and gives it the
 * device fields if it takes them.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findOffenders, stripComments, WEB_SRC } from './uiCoherenceGuard';

const usesLegacyBar = (source: string): boolean => /\bDeviceFilterBar\b/.test(source);

describe('no-legacy-device-filter-bar', () => {
  it('no source file names DeviceFilterBar', () => {
    expect(findOffenders({ offends: usesLegacyBar })).toEqual([]);
    expect(existsSync(join(WEB_SRC, 'components/filters/DeviceFilterBar.tsx'))).toBe(false);
  });

  it('finds a use, and not a comment about it', () => {
    expect(usesLegacyBar(stripComments("import { DeviceFilterBar } from '../filters';"))).toBe(true);
    expect(usesLegacyBar(stripComments('// as DeviceFilterBar did'))).toBe(false);
    expect(usesLegacyBar(stripComments('<FilterBar fields={fields} testId="x" />'))).toBe(false);
  });
});
