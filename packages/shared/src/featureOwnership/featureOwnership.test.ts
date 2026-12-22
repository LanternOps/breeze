import { describe, expect, it } from 'vitest';
import { HIDDEN_FEATURE_KEYS } from '../featureMaturity';
import {
  AI_TOOL_FEATURE,
  HIDDEN_FEATURE_OWNERSHIP,
  hiddenFeatureForWebPath,
  hiddenFeatureForWebPathIn,
  type HiddenFeatureOwnership,
} from './index';

const manifests = Object.values(HIDDEN_FEATURE_OWNERSHIP) as HiddenFeatureOwnership[];

describe('hidden feature ownership manifests', () => {
  it('has exactly one manifest per hidden key and none for beta keys', () => {
    expect(Object.keys(HIDDEN_FEATURE_OWNERSHIP).sort()).toEqual([...HIDDEN_FEATURE_KEYS].sort());
  });

  it("stores each manifest under its own key", () => {
    for (const [recordKey, manifest] of Object.entries(HIDDEN_FEATURE_OWNERSHIP)) {
      expect(manifest.key).toBe(recordKey);
    }
  });

  it('enforces the reference key', () => {
    expect(HIDDEN_FEATURE_OWNERSHIP.asset_circuits.enforced).toBe(true);
    expect(HIDDEN_FEATURE_OWNERSHIP.asset_circuits.apiRoutes.length).toBeGreaterThan(0);
  });

  it('assigns each AI tool to at most one manifest', () => {
    const seen = new Map<string, string>();
    for (const manifest of manifests) {
      for (const tool of manifest.aiTools) {
        expect(seen.get(tool), `${tool} owned twice`).toBeUndefined();
        seen.set(tool, manifest.key);
      }
    }
  });

  it('indexes every manifest tool in AI_TOOL_FEATURE', () => {
    let count = 0;
    for (const manifest of manifests) {
      for (const tool of manifest.aiTools) {
        expect(AI_TOOL_FEATURE.get(tool)).toBe(manifest.key);
        count += 1;
      }
    }
    expect(AI_TOOL_FEATURE.size).toBe(count);
  });

  it('writes API routes as full /api/v1 paths', () => {
    for (const manifest of manifests) {
      for (const route of manifest.apiRoutes) expect(route).toMatch(/^\/api\/v1\//);
      for (const path of manifest.webPaths) expect(path).toMatch(/^\//);
    }
  });

  it('writes web component files relative to the web app root, never as repo paths', () => {
    // packages/shared is reachable from the API's integration suite; a repo path to a web file
    // here would make CI treat that web file as integration input.
    for (const manifest of manifests) {
      for (const file of manifest.webComponents) {
        expect(file).toMatch(/^src\/[^.][^'"`\s]*\.(tsx|ts|astro)$/);
        expect(file).not.toMatch(/(^|\/)\.\.(\/|$)/);
      }
    }
    expect(HIDDEN_FEATURE_OWNERSHIP.asset_circuits.webComponents).toContain('src/components/devices/AssetCircuitCard.tsx');
  });
});

describe('hiddenFeatureForWebPath', () => {
  const fixture = [
    { key: 'c2c_backup', webPaths: ['/c2c'] },
    { key: 'device_compare', webPaths: ['/devices/:id/compare'] },
  ] as const;

  it('matches the path itself and anything below it', () => {
    expect(hiddenFeatureForWebPathIn('/c2c', fixture)).toBe('c2c_backup');
    expect(hiddenFeatureForWebPathIn('/c2c/x', fixture)).toBe('c2c_backup');
    expect(hiddenFeatureForWebPathIn('/c2c/', fixture)).toBe('c2c_backup');
  });

  it('ignores hash and query', () => {
    expect(hiddenFeatureForWebPathIn('/c2c#tab', fixture)).toBe('c2c_backup');
    expect(hiddenFeatureForWebPathIn('/c2c?x=1#tab', fixture)).toBe('c2c_backup');
  });

  it('does not match a sibling that merely shares a prefix', () => {
    expect(hiddenFeatureForWebPathIn('/c2cx', fixture)).toBeUndefined();
    expect(hiddenFeatureForWebPathIn('/', fixture)).toBeUndefined();
    expect(hiddenFeatureForWebPathIn('', fixture)).toBeUndefined();
  });

  it('treats :param segments as wildcards for one segment', () => {
    expect(hiddenFeatureForWebPathIn('/devices/abc/compare', fixture)).toBe('device_compare');
    expect(hiddenFeatureForWebPathIn('/devices/abc/compare/x', fixture)).toBe('device_compare');
    expect(hiddenFeatureForWebPathIn('/devices/abc', fixture)).toBeUndefined();
    expect(hiddenFeatureForWebPathIn('/devices/a/b/compare', fixture)).toBeUndefined();
  });

  it('uses the real manifests by default', () => {
    // No hidden key declares web paths yet, so nothing matches.
    expect(hiddenFeatureForWebPath('/devices')).toBeUndefined();
  });
});
