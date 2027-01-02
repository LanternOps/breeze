import { describe, expect, it } from 'vitest';
import type { NetworkContextFull } from '@breeze/shared';
import { networkContextFixture } from '../../../../../packages/shared/src/testing/topologyFixtures';
import { isPerHostNeighbor, isPerHostRoute, withoutPerHostRows } from './perHostRows';

const UP = 0x1, GATEWAY = 0x2, HOST = 0x4, DYNAMIC = 0x10, STATIC = 0x800, WASCLONED = 0x20000;

describe('isPerHostRoute', () => {
  it.each([
    ['macOS, cloned for one host', 'darwin:default', UP | GATEWAY | HOST | WASCLONED, true],
    ['macOS, learned from a redirect', 'darwin:default', UP | GATEWAY | HOST | DYNAMIC, true],
    ['macOS, host route set by hand or by a VPN', 'darwin:default', UP | GATEWAY | HOST | STATIC, false],
    ['macOS, network route', 'darwin:default', UP | GATEWAY | STATIC, false],
    ['Linux, cloned', 'linux:4026531840', 0x200, true],
    ['Linux, configured', 'linux:4026531840', 0, false],
    ['Windows has no such flag', 'windows:1', WASCLONED | HOST | 0x200, false],
  ])('%s', (_name, contextKey, flags, expected) => {
    expect(isPerHostRoute(contextKey, flags)).toBe(expected);
  });
});

describe('isPerHostNeighbor', () => {
  it.each([
    ['Linux, a host behind a tunnel', 'linux:4026531840', 'unknown', true],
    ['Linux, a neighbor that does not answer', 'linux:4026531840', 'failed', false],
    ['Linux, a neighbor set by hand', 'linux:4026531840', 'permanent', false],
    ['Windows', 'windows:1', 'unknown', false],
  ])('%s', (_name, contextKey, state, expected) => {
    expect(isPerHostNeighbor(contextKey, { state })).toBe(expected);
  });
});

describe('withoutPerHostRows', () => {
  const routes = (contextKey: string, flags: number[]) => {
    const section = networkContextFixture().sections.find((s) => s.kind === 'routes')! as Extract<NetworkContextFull['sections'][number], { kind: 'routes' }>;
    const rows = flags.map((osFlags, i) => ({ ...section.rows[0]!, rowKey: `row-${i}`, osFlags }));
    return { ...section, contextKey, rows, rowCount: rows.length };
  };

  it('leaves the rows out, corrects the count and keeps the digest of the agent', () => {
    const section = routes('darwin:default', [UP | GATEWAY | STATIC, UP | GATEWAY | HOST | WASCLONED]);
    const stored = withoutPerHostRows(section);
    expect(stored.rows.map((row) => row.rowKey)).toEqual(['row-0']);
    expect(stored).toMatchObject({ rowCount: 1, contentDigest: section.contentDigest, outcome: section.outcome });
  });

  it('returns the same section when there is nothing to leave out', () => {
    const section = routes('darwin:default', [UP | GATEWAY | STATIC]);
    expect(withoutPerHostRows(section)).toBe(section);
  });
});
