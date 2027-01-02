import { describe, expect, it } from 'vitest';
// @ts-expect-error: plain JavaScript
import { overLimits } from './limits.mjs';

const limits = { settings: { scripts: 30, gzipKB: 1080 } };
const page = (scripts: number, gzipKB: number, unnamed = 0) => ({ settings: { scripts, gzipKB, unnamed } });

describe('the scripts of a page', () => {
  it('may be as many as the limit, or a little fewer', () => {
    expect(overLimits(page(30, 1080), limits)).toEqual([]);
    expect(overLimits(page(27, 1065), limits)).toEqual([]);
  });

  it('may not be more', () => {
    expect(overLimits(page(31, 1081), limits)).toEqual([expect.stringContaining('scripts 31, more than the limit 30'), expect.stringContaining('gzipKB 1081, more than the limit 1080')]);
  });

  it('take their limit down with them', () => {
    expect(overLimits(page(26, 1000), limits)).toEqual([expect.stringContaining('scripts 26, lower its limit 30'), expect.stringContaining('gzipKB 1000, lower its limit 1080')]);
  });

  it('have to stand in the head of the page', () => {
    expect(overLimits(page(30, 1080, 2), limits)).toEqual(['settings: 2 scripts are not named in its head']);
  });

  it('a page that only one of the lists knows is a fault', () => {
    expect(overLimits({ ...page(30, 1080), quote: { scripts: 1, gzipKB: 1, unnamed: 0 } }, { ...limits, tickets: { scripts: 1, gzipKB: 1 } })).toEqual(['quote: stands only in addresses.mjs', 'tickets: stands only in limits.json']);
  });
});
