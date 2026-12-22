import { describe, it, expect } from 'vitest';
import {
  softwareRemovalPreviewSchema,
  softwareRemovalRunSchema,
  softwareRemovalStopSchema,
  softwareRemovalListQuerySchema,
  softwareRemovalSummarySchema,
  keepRemovingSchema,
} from './softwareRemoval';
import { softwareRemovalTitleKey } from '../constants/softwareRemoval';
import { KEEP_REMOVING_MAX_TITLES } from '../constants/softwareRemoval';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ids = (n: number) => Array.from({ length: n }, (_, i) => uuid(i + 1));

describe('softwareRemovalPreviewSchema', () => {
  it('accepts a title with optional org and vendor', () => {
    const r = softwareRemovalPreviewSchema.safeParse({ orgId: uuid(1), name: '  Acme Tool ', vendor: 'Acme' });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.name).toBe('Acme Tool');
    expect(softwareRemovalPreviewSchema.safeParse({ name: 'x' }).success).toBe(true);
  });
  it('rejects unknown keys', () => {
    expect(softwareRemovalPreviewSchema.safeParse({ name: 'x', extra: 1 }).success).toBe(false);
  });
  it('takes an optional site (#14786), a uuid', () => {
    expect(softwareRemovalPreviewSchema.safeParse({ name: 'x', siteId: uuid(2) }).success).toBe(true);
    expect(softwareRemovalPreviewSchema.safeParse({ name: 'x', siteId: 'site-1' }).success).toBe(false);
  });
  it('takes optional unique deviceIds, at most the removal cap (#14757)', () => {
    expect(softwareRemovalPreviewSchema.safeParse({ name: 'x', deviceIds: ids(500) }).success).toBe(true);
    expect(softwareRemovalPreviewSchema.safeParse({ name: 'x', deviceIds: ids(501) }).success).toBe(false);
    expect(softwareRemovalPreviewSchema.safeParse({ name: 'x', deviceIds: [] }).success).toBe(false);
    expect(softwareRemovalPreviewSchema.safeParse({ name: 'x', deviceIds: [uuid(1), uuid(1)] }).success).toBe(false);
  });
});

describe('softwareRemovalRunSchema', () => {
  it('accepts a run request', () => {
    expect(softwareRemovalRunSchema.safeParse({ name: 'x', deviceIds: ids(2) }).success).toBe(true);
  });
  it('accepts exactly 500 deviceIds', () => {
    expect(softwareRemovalRunSchema.safeParse({ name: 'x', deviceIds: ids(500) }).success).toBe(true);
  });
  it('rejects 501 deviceIds', () => {
    expect(softwareRemovalRunSchema.safeParse({ name: 'x', deviceIds: ids(501) }).success).toBe(false);
  });
  it('rejects empty deviceIds', () => {
    expect(softwareRemovalRunSchema.safeParse({ name: 'x', deviceIds: [] }).success).toBe(false);
  });
  it('rejects duplicate deviceIds', () => {
    const r = softwareRemovalRunSchema.safeParse({ name: 'x', deviceIds: [uuid(1), uuid(1)] });
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.issues.map((i) => i.message)).toContain('deviceIds must be unique');
  });
  it('rejects unknown keys', () => {
    expect(softwareRemovalRunSchema.safeParse({ name: 'x', deviceIds: ids(1), extra: 1 }).success).toBe(false);
  });
  it('takes an optional site (#14786)', () => {
    expect(softwareRemovalRunSchema.safeParse({ name: 'x', siteId: uuid(9), deviceIds: ids(1) }).success).toBe(true);
    expect(softwareRemovalRunSchema.safeParse({ name: 'x', siteId: 'nope', deviceIds: ids(1) }).success).toBe(false);
  });
});

describe('softwareRemovalStopSchema', () => {
  it('accepts run ids', () => {
    expect(softwareRemovalStopSchema.safeParse({ runIds: ids(100) }).success).toBe(true);
  });
  it('rejects 101 runIds', () => {
    expect(softwareRemovalStopSchema.safeParse({ runIds: ids(101) }).success).toBe(false);
  });
  it('rejects duplicate runIds', () => {
    expect(softwareRemovalStopSchema.safeParse({ runIds: [uuid(1), uuid(1)] }).success).toBe(false);
  });
  it('rejects unknown keys', () => {
    expect(softwareRemovalStopSchema.safeParse({ runIds: ids(1), extra: 1 }).success).toBe(false);
  });
});

describe('softwareRemovalListQuerySchema', () => {
  it('accepts a query string shape', () => {
    expect(softwareRemovalListQuerySchema.safeParse({ name: 'x', vendor: 'v', orgId: uuid(1) }).success).toBe(true);
    expect(softwareRemovalListQuerySchema.safeParse({}).success).toBe(false);
  });
});

describe('softwareRemovalSummarySchema (#8959 W3b)', () => {
  const titles = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `App ${i}` }));
  it('takes 1 to 200 titles', () => {
    expect(softwareRemovalSummarySchema.safeParse({ titles: titles(200) }).success).toBe(true);
    expect(softwareRemovalSummarySchema.safeParse({ titles: titles(201) }).success).toBe(false);
    expect(softwareRemovalSummarySchema.safeParse({ titles: [] }).success).toBe(false);
  });
  it('takes an optional site (#14786)', () => {
    expect(softwareRemovalSummarySchema.safeParse({ siteId: uuid(3), titles: titles(1) }).success).toBe(true);
    expect(softwareRemovalSummarySchema.safeParse({ siteId: '', titles: titles(1) }).success).toBe(false);
  });
  it('rejects unknown keys on the request and on a title', () => {
    expect(softwareRemovalSummarySchema.safeParse({ titles: titles(1), extra: 1 }).success).toBe(false);
    expect(softwareRemovalSummarySchema.safeParse({ titles: [{ name: 'x', extra: 1 }] }).success).toBe(false);
  });
});

describe('softwareRemovalTitleKey', () => {
  it('lowercases name and vendor, and an absent vendor equals an empty one', () => {
    expect(softwareRemovalTitleKey('Example App', 'Example')).toBe(softwareRemovalTitleKey('example app', 'EXAMPLE'));
    expect(softwareRemovalTitleKey('Example App')).toBe(softwareRemovalTitleKey('Example App', ''));
    expect(softwareRemovalTitleKey('Example App')).not.toBe(softwareRemovalTitleKey('Example App', 'Example'));
  });
});

describe('keep removing (#8959 W4a)', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  it('softwareRemovalRunSchema takes keepRemoving', () => {
    expect(softwareRemovalRunSchema.parse({ name: 'A', deviceIds: [id], keepRemoving: true }).keepRemoving).toBe(true);
    expect(softwareRemovalRunSchema.safeParse({ name: 'A', deviceIds: [id], keepRemoving: 'yes' }).success).toBe(false);
  });
  it('keepRemovingSchema takes 1 to KEEP_REMOVING_MAX_TITLES titles and folds a blank vendor to null', () => {
    const parsed = keepRemovingSchema.parse({ orgId: id, titles: [{ name: ' A ', vendor: '' }] });
    expect(parsed.titles).toEqual([{ name: 'A', vendor: null }]);
    expect(keepRemovingSchema.safeParse({ titles: [] }).success).toBe(false);
    const many = Array.from({ length: KEEP_REMOVING_MAX_TITLES + 1 }, (_, i) => ({ name: `T${i}` }));
    expect(keepRemovingSchema.safeParse({ titles: many }).success).toBe(false);
    expect(keepRemovingSchema.safeParse({ titles: many.slice(1) }).success).toBe(true);
  });
  it('keepRemovingSchema is strict', () => {
    expect(keepRemovingSchema.safeParse({ titles: [{ name: 'A' }], extra: 1 }).success).toBe(false);
  });
});
