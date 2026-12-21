import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db', () => ({ db: {} }));

import { feedEntryContentHash, feedEntrySchema } from './feedApply';

const valid = {
  id: '0123456789abcdef0123456789abcdef',
  revision: 2,
  seq: 412,
  source: 'winget',
  packageId: 'Zoom.Zoom',
  version: '6.4.1.1234',
  severity: 'removes_app',
  failureClass: 'installer_failed',
  affectedFromVersions: ['6.3.9.1100'],
  state: 'active',
  issuedAt: '2026-12-14T09:00:00Z',
  expiresAt: '2027-01-13T09:00:00Z',
};

describe('feedEntrySchema (#14137, spec §10.2)', () => {
  it('accepts the spec example entry', () => {
    expect(feedEntrySchema.parse(valid)).toEqual(valid);
  });

  it('accepts an entry without affectedFromVersions and with a null failure class', () => {
    const { affectedFromVersions: _omit, ...rest } = valid;
    expect(feedEntrySchema.safeParse({ ...rest, failureClass: null }).success).toBe(true);
  });

  it('rejects an entry with an extra key', () => {
    expect(feedEntrySchema.safeParse({ ...valid, orgId: 'x' }).success).toBe(false);
    expect(feedEntrySchema.safeParse({ ...valid, deviceCount: 4 }).success).toBe(false);
  });

  it.each([
    ['id', 'not-hex'],
    ['revision', 0],
    ['seq', 0],
    ['seq', 1.5],
    ['source', 'chocolatey'],
    ['packageId', '../etc'],
    ['packageId', 'x'.repeat(129)],
    ['version', ' 1.0'],
    ['severity', 'slow'],
    ['failureClass', 'kernel_panic'],
    ['state', 'candidate'],
    ['issuedAt', 'yesterday'],
    ['expiresAt', 12],
  ])('rejects %s = %j', (key, value) => {
    expect(feedEntrySchema.safeParse({ ...valid, [key]: value }).success).toBe(false);
  });

  it('rejects more than 10 affectedFromVersions', () => {
    expect(feedEntrySchema.safeParse({ ...valid, affectedFromVersions: Array.from({ length: 11 }, (_, i) => `1.${i}`) }).success)
      .toBe(false);
  });

  it('hashes the entry content deterministically', () => {
    const entry = feedEntrySchema.parse(valid);
    expect(feedEntryContentHash(entry)).toMatch(/^[0-9a-f]{64}$/);
    expect(feedEntryContentHash(entry)).toBe(feedEntryContentHash(feedEntrySchema.parse({ ...valid })));
    expect(feedEntryContentHash(entry)).not.toBe(feedEntryContentHash(feedEntrySchema.parse({ ...valid, revision: 3 })));
  });
});
