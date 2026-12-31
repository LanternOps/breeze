import { describe, expect, it } from 'vitest';
import type { ScriptRunGroupPreview } from '@breeze/shared';

import { canRunPreview, parseScriptRunGroupPreview } from './scriptRunGroupPreview';

const preview: ScriptRunGroupPreview = {
  count: 3, previewDigest: 'a'.repeat(64), maxTargets: 500, outsideSites: 1, osTypes: ['windows'],
  organizations: [{ orgId: 'org-1', count: 3 }],
  groups: [{ groupId: 'group-1', count: 3, refused: false, execution: { source: 'members', memberCount: 4 } }],
};

describe('parseScriptRunGroupPreview', () => {
  it('reads a preview as the server sends it', () => {
    expect(parseScriptRunGroupPreview(JSON.parse(JSON.stringify(preview)))).toEqual(preview);
  });

  it.each(Object.keys(preview))('is null without %s', (part) => {
    const { [part as keyof ScriptRunGroupPreview]: _left, ...rest } = preview;
    expect(parseScriptRunGroupPreview(rest)).toBeNull();
  });

  it.each([
    ['a group without a number', { groups: [{ ...preview.groups[0], count: undefined }] }],
    ['a group without a summary', { groups: [{ ...preview.groups[0], execution: null }] }],
    ['an organization without a number', { organizations: [{ orgId: 'org-1' }] }],
    ['a number that is not whole', { count: 2.5 }],
    ['a number below zero', { outsideSites: -1 }],
  ])('is null with %s', (_what, part) => {
    expect(parseScriptRunGroupPreview({ ...preview, ...part })).toBeNull();
  });
});

describe('canRunPreview', () => {
  it.each([[0, false], [1, true], [500, true], [501, false]])('a preview of %i devices: %s', (count, runs) => {
    expect(canRunPreview({ ...preview, count })).toBe(runs);
  });
});
