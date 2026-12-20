/**
 * The feed entry serializer (#14138, plan W5b Task 1, spec §10.1, §10.2 and §11).
 *
 * An exported entry carries exactly the keys of `FeedEntryDraft` and nothing else: no uuid, no
 * tenant identity, no count and no free text. The recursive scan below runs over an export built
 * from rows that also carry every tenant field a careless query could have selected.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db', () => ({
  db: { execute: vi.fn() },
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
}));

import {
  FEED_ENTRY_DRAFT_KEYS,
  FEED_ENTRY_DRAFT_REQUIRED_KEYS,
  MAX_AFFECTED_FROM_VERSIONS,
  feedEntryDraftSchema,
  toFeedEntryDraft,
  type ExportableAdvisoryRow,
} from './feedEntry';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const TENANT_STRINGS = [
  'Acme Dental Group',
  'Riverside Family Clinic',
  'Northwind IT Partners',
  'ACME-FRONTDESK-01',
  'RFC-RECEPTION-PC',
  'jane.doe@acmedental.example',
  'Main Street Office',
  'Not reproducible on our lab machine', // a withdrawal reason: free text
];

function row(overrides: Partial<ExportableAdvisoryRow> & Record<string, unknown> = {}): ExportableAdvisoryRow {
  return {
    source: 'winget',
    package_id: 'Zoom.Zoom',
    version: '6.4.1.1234',
    severity: 'removes_app',
    failure_class: null,
    state: 'active',
    first_flagged_at: new Date('2026-12-10T08:00:00.000Z'),
    activated_at: new Date('2026-12-14T09:00:00.000Z'),
    expires_at: new Date('2027-01-13T09:00:00.000Z'),
    ...overrides,
  } as ExportableAdvisoryRow;
}

/** Every key and every leaf value, at any depth. */
function walk(value: unknown, keys: string[], leaves: unknown[]): void {
  if (Array.isArray(value)) {
    for (const v of value) walk(v, keys, leaves);
  } else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      keys.push(k);
      walk(v, keys, leaves);
    }
  } else {
    leaves.push(value);
  }
}

describe('toFeedEntryDraft', () => {
  it('returns exactly the FeedEntryDraft keys, in a fixed order', () => {
    const draft = toFeedEntryDraft(row(), ['6.3.9.1100']);
    expect(Object.keys(draft)).toEqual([
      'source', 'packageId', 'version', 'severity', 'failureClass', 'affectedFromVersions', 'state', 'issuedAt', 'expiresAt',
    ]);
    expect(Object.keys(draft)).toEqual([...FEED_ENTRY_DRAFT_KEYS]);
    expect(draft).toEqual({
      source: 'winget',
      packageId: 'Zoom.Zoom',
      version: '6.4.1.1234',
      severity: 'removes_app',
      failureClass: null,
      affectedFromVersions: ['6.3.9.1100'],
      state: 'active',
      issuedAt: '2026-12-14T09:00:00.000Z',
      expiresAt: '2027-01-13T09:00:00.000Z',
    });
  });

  it('omits affectedFromVersions when there are none, leaving the eight required keys', () => {
    const draft = toFeedEntryDraft(row(), []);
    expect(Object.keys(draft).sort()).toEqual([...FEED_ENTRY_DRAFT_REQUIRED_KEYS].sort());
    expect(FEED_ENTRY_DRAFT_REQUIRED_KEYS).toHaveLength(8);
  });

  it('never copies a field the row carries beyond the draft keys', () => {
    const leaky = row({
      id: '55555555-5555-4555-8555-555555555555',
      origin: 'instance',
      publish_state: 'approved',
      reviewed_by: '33333333-3333-4333-8333-333333333333',
      reviewed_by_name: 'Jane Doe',
      withdrawal_reason: 'Not reproducible on our lab machine',
      partner_name: 'Northwind IT Partners',
      org_name: 'Acme Dental Group',
      partners: 4,
      devices: 37,
    } as Record<string, unknown>);
    const draft = toFeedEntryDraft(leaky, []);
    expect(Object.keys(draft).every((k) => (FEED_ENTRY_DRAFT_KEYS as readonly string[]).includes(k))).toBe(true);
  });

  it('a withdrawn row is exported as withdrawn; an expired row keeps active with its past expiry', () => {
    expect(toFeedEntryDraft(row({ state: 'withdrawn' }), []).state).toBe('withdrawn');
    const expired = toFeedEntryDraft(row({ state: 'expired', expires_at: new Date('2026-12-01T00:00:00.000Z') }), []);
    expect(expired.state).toBe('active');
    expect(expired.expiresAt).toBe('2026-12-01T00:00:00.000Z');
  });

  it('refuses a candidate: only active, withdrawn or expired rows are exportable', () => {
    expect(() => toFeedEntryDraft(row({ state: 'candidate' }), [])).toThrow(/candidate/);
  });

  it('issuedAt falls back to first_flagged_at when the row was never activated', () => {
    expect(toFeedEntryDraft(row({ activated_at: null }), []).issuedAt).toBe('2026-12-10T08:00:00.000Z');
  });

  it('failureClass only accompanies fails_to_install', () => {
    expect(toFeedEntryDraft(row({ severity: 'removes_app', failure_class: 'installer_failed' }), []).failureClass).toBeNull();
    expect(toFeedEntryDraft(row({ severity: 'fails_to_install', failure_class: 'hash_mismatch' }), []).failureClass).toBe('hash_mismatch');
  });

  it(`affectedFromVersions: distinct, valid, at most ${MAX_AFFECTED_FROM_VERSIONS}, in the given order`, () => {
    const many = Array.from({ length: 14 }, (_, i) => `6.${i}.0`);
    const draft = toFeedEntryDraft(row(), ['6.0.0', ...many, 'bad version with spaces', 'x'.repeat(65), '', '6.1.0']);
    expect(draft.affectedFromVersions).toHaveLength(MAX_AFFECTED_FROM_VERSIONS);
    expect(new Set(draft.affectedFromVersions).size).toBe(MAX_AFFECTED_FROM_VERSIONS);
    expect(draft.affectedFromVersions?.[0]).toBe('6.0.0');
    for (const v of draft.affectedFromVersions ?? []) expect(v).toMatch(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/);
  });

  it('drops a uuid-shaped from-version (the publisher refuses any uuid-shaped value)', () => {
    const draft = toFeedEntryDraft(row(), ['55555555-5555-4555-8555-555555555555', '6.3.9']);
    expect(draft.affectedFromVersions).toEqual(['6.3.9']);
  });

  it('accepts the timestamps postgres returns as strings', () => {
    const draft = toFeedEntryDraft(row({
      first_flagged_at: '2026-12-10 08:00:00+00', activated_at: '2026-12-14 09:00:00+00', expires_at: '2027-01-13 09:00:00+00',
    }), []);
    expect(draft.issuedAt).toBe('2026-12-14T09:00:00.000Z');
    expect(draft.expiresAt).toBe('2027-01-13T09:00:00.000Z');
  });

  it('refuses a row whose package id or version fails the public pattern', () => {
    expect(() => toFeedEntryDraft(row({ package_id: 'Acme Dental Group' }), [])).toThrow();
    expect(() => toFeedEntryDraft(row({ version: '1.0 (lab)' }), [])).toThrow();
  });

  it('every draft passes the strict draft schema, and the schema rejects an extra key', () => {
    const draft = toFeedEntryDraft(row(), ['6.3.9.1100']);
    expect(feedEntryDraftSchema.safeParse(draft).success).toBe(true);
    expect(feedEntryDraftSchema.safeParse({ ...draft, orgId: '55555555-5555-4555-8555-555555555555' }).success).toBe(false);
    expect(feedEntryDraftSchema.safeParse({ ...draft, devices: 12 }).success).toBe(false);
  });

  it('recursive scan: no uuid, no tenant text and no number anywhere in an export of leaky rows', () => {
    const leakyRows = [
      row({ org_name: 'Acme Dental Group', device_name: 'ACME-FRONTDESK-01', devices: 12, partners: 3 } as Record<string, unknown>),
      row({
        package_id: 'Mozilla.Firefox', version: '128.0.1', severity: 'fails_to_install', failure_class: 'installer_failed',
        state: 'withdrawn', withdrawal_reason: 'Not reproducible on our lab machine',
        partner_name: 'Northwind IT Partners', site_name: 'Main Street Office', user_email: 'jane.doe@acmedental.example',
      } as Record<string, unknown>),
    ];
    const entries = leakyRows.map((r) => toFeedEntryDraft(r, ['127.0', '126.0.1']));
    const keys: string[] = [];
    const leaves: unknown[] = [];
    walk(entries, keys, leaves);
    for (const k of keys) {
      expect(UUID_RE.test(k)).toBe(false);
      expect((FEED_ENTRY_DRAFT_KEYS as readonly string[]).includes(k)).toBe(true);
    }
    for (const leaf of leaves) {
      expect(typeof leaf === 'number').toBe(false);
      if (typeof leaf === 'string') {
        expect(UUID_RE.test(leaf)).toBe(false);
        for (const s of TENANT_STRINGS) expect(leaf.toLowerCase()).not.toContain(s.toLowerCase());
      }
    }
  });
});
