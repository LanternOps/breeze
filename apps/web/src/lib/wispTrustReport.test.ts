import { describe, expect, it } from 'vitest';
import {
  WISP_ASSESSMENT_BLOCKED_REASONS,
  WISP_PROMOTION_BLOCKED_REASONS,
  WISP_PROMOTION_INVALID_BY,
  WISP_PROMOTION_REQUEST_REFUSALS,
  WISP_TRUST_MAX_OPERATIONS,
  type WispTrustCounts,
} from '@breeze/shared';
import {
  WISP_TRUST_COUNT_KEYS,
  parseWispAcknowledgeResponse,
  parseWispSuspensionPage,
  parseWispTrustCounts,
  parseWispTrustReport,
} from './wispTrustReport';
// The routes' real bodies, written by
// apps/api/src/__tests__/integration/wispTrustReport.integration.test.ts
// (WISP_TRUST_FIXTURE_DIR=<this directory>). Static imports, so the import graph sees them.
import reportFixture from './__fixtures__/wispTrust/report.json';
import pageOneFixture from './__fixtures__/wispTrust/suspensions-page-1.json';
import pageTwoFixture from './__fixtures__/wispTrust/suspensions-page-2.json';
import withheldFixture from './__fixtures__/wispTrust/withheld.json';
import promotedFixture from './__fixtures__/wispTrust/report-promoted.json';
import promotionInvalidFixture from './__fixtures__/wispTrust/report-promotion-invalid.json';
import promotionPendingFixture from './__fixtures__/wispTrust/report-promotion-pending.json';
import ackOkFixture from './__fixtures__/wispTrust/acknowledge-200.json';

const ORG = '0b7c4b0e-6f7e-4a52-9d55-2f1f1b0a9c01';
const I1 = '1b7c4b0e-6f7e-4a52-9d55-2f1f1b0a9c02';
const I2 = '2b7c4b0e-6f7e-4a52-9d55-2f1f1b0a9c03';

const counts = (n = 1): WispTrustCounts =>
  Object.fromEntries(WISP_TRUST_COUNT_KEYS.map((k, i) => [k, n + i])) as unknown as WispTrustCounts;
const graduation = () => ({ assessmentVerified: 3, bar: 5, blockedReason: 'too_recent', promoted: false });
const row = (extra: Record<string, unknown> = {}) => ({
  opKey: 'manage_services:restart',
  counts: counts(),
  graduation: graduation(),
  adverseCount: 2,
  promotion: null,
  ...extra,
});
const report = (extra: Record<string, unknown> = {}) => ({
  orgId: ORG,
  windowDays: 30,
  generatedAt: '2026-12-01T08:00:00.000Z',
  totals: counts(10),
  operations: [row()],
  unclassified: 0,
  legacyRowsOmitted: 4,
  ...extra,
});
const P1 = '3b7c4b0e-6f7e-4a52-9d55-2f1f1b0a9c04';
const current = (extra: Record<string, unknown> = {}) => ({
  id: P1,
  promotedAt: '2026-11-20T08:00:00.000Z',
  requestedBy: 'First operator',
  approvedBy: 'Second operator',
  valid: true,
  invalidBy: null,
  ...extra,
});
const promotion = (extra: Record<string, unknown> = {}) => ({
  creditedHeld: 4,
  bar: 6,
  earliestCreditedAt: '2026-11-10T08:00:00.000Z',
  blockedReason: 'below_assessment_threshold',
  current: current(),
  pendingRequest: null,
  requestRefusal: 'promotion_not_removed',
  actingAvailable: false,
  ...extra,
});
const pending = (extra: Record<string, unknown> = {}) => ({
  requestedBy: 'First operator',
  requestedAt: '2026-11-21T08:00:00.000Z',
  ...extra,
});
const promotionOf = (wirePromotion: unknown) => {
  const out = parseWispTrustReport(report({ operations: [row({ promotion: wirePromotion })] }));
  if (!out || 'withheld' in out) throw new Error('expected a report');
  expect(out.operations).toHaveLength(1);
  return out.operations[0]!.promotion;
};
const item = (extra: Record<string, unknown> = {}) => ({
  intentId: I1,
  opKey: 'manage_services:restart',
  kind: 'failed',
  adverseAt: '2026-12-01T10:00:00.123456Z',
  deviceName: 'KIOSK-01',
  ...extra,
});
const opsOf = (out: unknown) => (out && typeof out === 'object' && 'operations' in out ? (out as { operations: Array<{ opKey: string; graduation: unknown }> }).operations : null);

describe('WISP_TRUST_COUNT_KEYS', () => {
  it('lists 18 distinct keys', () => {
    expect(WISP_TRUST_COUNT_KEYS).toHaveLength(18);
    expect(new Set(WISP_TRUST_COUNT_KEYS).size).toBe(18);
  });
});

describe('parseWispTrustCounts', () => {
  it('keeps a valid set and drops unknown fields', () => {
    expect(parseWispTrustCounts({ ...counts(), extra: 9 })).toEqual(counts());
  });
  it.each(WISP_TRUST_COUNT_KEYS)('%s: rejects negative, fractional, string, missing', (key) => {
    for (const bad of [-1, 1.5, '3', NaN, Number.MAX_SAFE_INTEGER + 2]) {
      expect(parseWispTrustCounts({ ...counts(), [key]: bad })).toBeNull();
    }
    const missing: Record<string, unknown> = { ...counts() };
    delete missing[key];
    // notRunOther is the one count an older API does not send: missing reads as 0.
    if (key === 'notRunOther') expect(parseWispTrustCounts(missing)).toEqual({ ...counts(), notRunOther: 0 });
    else expect(parseWispTrustCounts(missing)).toBeNull();
  });
  it('an older API that sends no notRunOther still parses, as 0 (the report too)', () => {
    const older: Record<string, unknown> = { ...counts() };
    delete older.notRunOther;
    expect(parseWispTrustCounts(older)).toEqual({ ...counts(), notRunOther: 0 });
    const parsed = parseWispTrustReport(report({ totals: older, operations: [row({ counts: older })] }));
    if (!parsed || 'withheld' in parsed) throw new Error('expected a report');
    expect(parsed.droppedOperations).toBe(0);
    expect(parsed.totals.notRunOther).toBe(0);
    expect(parsed.operations[0]!.counts.notRunOther).toBe(0);
  });
  it('rejects non-objects', () => {
    for (const bad of [null, undefined, 3, 'x', []]) expect(parseWispTrustCounts(bad)).toBeNull();
  });
});

describe('parseWispTrustReport', () => {
  it('reads the withheld variant and drops extra fields', () => {
    expect(parseWispTrustReport({ withheld: 'site_restricted', totals: counts() })).toEqual({ withheld: 'site_restricted' });
  });
  it('rejects another withheld value', () => {
    expect(parseWispTrustReport({ withheld: 'other' })).toBeNull();
    expect(parseWispTrustReport({ ...report(), withheld: 'nope' })).toBeNull();
  });
  it('round-trips a full valid report', () => {
    expect(parseWispTrustReport(report())).toEqual({ ...report(), droppedOperations: 0 });
  });
  it('drops unknown fields at the top, on rows, counts and graduation', () => {
    const wire = report({
      extra: 1,
      totals: { ...counts(10), extra: 1 },
      operations: [row({ extra: 1, counts: { ...counts(), extra: 1 }, graduation: { ...graduation(), extra: 1 } })],
    });
    expect(parseWispTrustReport(wire)).toEqual({ ...report(), droppedOperations: 0 });
  });
  it.each([
    ['orgId missing', { orgId: undefined }],
    ['orgId not a uuid', { orgId: 'abc' }],
    ['orgId uppercase', { orgId: ORG.toUpperCase() }],
    ['orgId number', { orgId: 5 }],
    ['windowDays missing', { windowDays: undefined }],
    ['windowDays 14', { windowDays: 14 }],
    ['windowDays string', { windowDays: '30' }],
    ['generatedAt missing', { generatedAt: undefined }],
    ['generatedAt empty', { generatedAt: '' }],
    ['generatedAt number', { generatedAt: 5 }],
    ['totals missing', { totals: undefined }],
    ['totals malformed', { totals: { ...counts(), done: -1 } }],
    ['operations missing', { operations: undefined }],
    ['operations not array', { operations: {} }],
    ['unclassified missing', { unclassified: undefined }],
    ['unclassified negative', { unclassified: -1 }],
    ['unclassified fractional', { unclassified: 1.5 }],
    ['legacyRowsOmitted missing', { legacyRowsOmitted: undefined }],
    ['legacyRowsOmitted string', { legacyRowsOmitted: '4' }],
  ])('returns null when %s', (_name, patch) => {
    expect(parseWispTrustReport(report(patch))).toBeNull();
  });
  it.each([null, undefined, 3, 'x', []])('returns null for %j', (bad) => {
    expect(parseWispTrustReport(bad)).toBeNull();
  });

  it.each(WISP_TRUST_COUNT_KEYS)('drops a row whose %s count is bad, and nulls bad totals', (key) => {
    // A missing notRunOther is an older API (read as 0, tested above), not a bad count.
    for (const bad of key === 'notRunOther' ? [-1, 1.5, '3', null] : [-1, 1.5, '3', undefined]) {
      const r = row({ counts: { ...counts(), [key]: bad } });
      expect(opsOf(parseWispTrustReport(report({ operations: [r, row({ opKey: 'b' })] })))?.map((o) => o.opKey)).toEqual(['b']);
      expect(parseWispTrustReport(report({ totals: { ...counts(), [key]: bad } }))).toBeNull();
    }
  });
  it('drops rows with a bad adverseCount', () => {
    for (const bad of [-1, 0.5, '1', undefined]) {
      expect(opsOf(parseWispTrustReport(report({ operations: [row({ adverseCount: bad })] })))).toEqual([]);
    }
  });
  it('bounds opKey at 1..200', () => {
    const ops = (k: unknown) => opsOf(parseWispTrustReport(report({ operations: [row({ opKey: k })] })));
    expect(ops('')).toEqual([]);
    expect(ops('x'.repeat(201))).toEqual([]);
    expect(ops(5)).toEqual([]);
    expect(ops('x'.repeat(200))).toHaveLength(1);
  });
  it('turns a malformed graduation into null and keeps the row', () => {
    const bads: unknown[] = [
      'x',
      [],
      { ...graduation(), assessmentVerified: -1 },
      { ...graduation(), bar: 1.5 },
      { ...graduation(), promoted: 'yes' },
      { ...graduation(), blockedReason: undefined },
      { assessmentVerified: 1, bar: 2, blockedReason: null },
    ];
    for (const g of bads) {
      expect(opsOf(parseWispTrustReport(report({ operations: [row({ graduation: g })] })))).toEqual([{ ...row(), graduation: null }]);
    }
  });
  it('keeps the bar when the blocked reason is one this build does not know, without a reason', () => {
    const g = { ...graduation(), blockedReason: 'nonsense' };
    expect(opsOf(parseWispTrustReport(report({ operations: [row({ graduation: g })] })))?.[0].graduation).toEqual({ ...graduation(), blockedReason: null });
  });
  it('counts the rows it drops, so the page can say some kinds of fix are not shown', () => {
    const out = parseWispTrustReport(report({ operations: [row({ opKey: '' }), row({ opKey: 'b' }), row({ adverseCount: -1 })] }));
    expect(out && 'droppedOperations' in out ? out.droppedOperations : null).toBe(2);
  });
  it('keeps a null graduation and each known blocked reason', () => {
    expect(opsOf(parseWispTrustReport(report({ operations: [row({ graduation: null })] })))?.[0].graduation).toBeNull();
    for (const blockedReason of [...WISP_ASSESSMENT_BLOCKED_REASONS, null]) {
      const g = { ...graduation(), blockedReason };
      expect(opsOf(parseWispTrustReport(report({ operations: [row({ graduation: g })] })))?.[0].graduation).toEqual(g);
    }
  });
  it('caps rows at the maximum, in order', () => {
    const ops = Array.from({ length: 60 }, (_, i) => row({ opKey: `op-${i}` }));
    const keys = opsOf(parseWispTrustReport(report({ operations: ops })))?.map((o) => o.opKey);
    expect(keys).toHaveLength(WISP_TRUST_MAX_OPERATIONS);
    expect(keys).toEqual(ops.slice(0, 50).map((o) => o.opKey));
  });
});

describe('parseWispTrustReport: the promotion (W03a)', () => {
  it('keeps a full promotion, field by field', () => {
    expect(promotionOf(promotion())).toEqual(promotion());
  });
  it('keeps a promotion with no current promotion and no proven restart yet', () => {
    const p = promotion({ current: null, earliestCreditedAt: null, blockedReason: null });
    expect(promotionOf(p)).toEqual(p);
  });
  it('drops unknown fields on the promotion and on the current promotion', () => {
    expect(promotionOf({ ...promotion({ current: { ...current(), extra: 1, revokedBy: 'x' } }), extra: 1, acting: true })).toEqual(promotion());
  });
  it('an older API that sends no promotion reads as null and keeps the row', () => {
    const r: Record<string, unknown> = row();
    delete r.promotion;
    const out = parseWispTrustReport(report({ operations: [r] }));
    if (!out || 'withheld' in out) throw new Error('expected a report');
    expect(out.droppedOperations).toBe(0);
    expect(out.operations[0]!.promotion).toBeNull();
  });
  it('keeps every known blocked reason and every known reason a promotion ended', () => {
    for (const blockedReason of WISP_PROMOTION_BLOCKED_REASONS) {
      expect(promotionOf(promotion({ blockedReason }))?.blockedReason).toBe(blockedReason);
    }
    for (const invalidBy of WISP_PROMOTION_INVALID_BY) {
      expect(promotionOf(promotion({ current: current({ valid: false, invalidBy }) }))?.current).toEqual(current({ valid: false, invalidBy }));
    }
  });
  it('a blocked reason this build does not know drops the promotion: never offer a request the server blocks', () => {
    expect(promotionOf(promotion({ blockedReason: 'nonsense' }))).toBeNull();
    expect(promotionOf(promotion({ blockedReason: 5 }))).toBeNull();
  });
  it('a reason a promotion ended that this build does not know keeps it as not valid, without a reason', () => {
    expect(promotionOf(promotion({ current: current({ valid: false, invalidBy: 'nonsense' }) }))?.current).toEqual(current({ valid: false, invalidBy: null }));
  });
  it('a promotion said to be valid but also ended is read as not valid', () => {
    expect(promotionOf(promotion({ current: current({ valid: true, invalidBy: 'revoked' }) }))?.current).toEqual(current({ valid: false, invalidBy: 'revoked' }));
    expect(promotionOf(promotion({ current: current({ valid: true, invalidBy: 'nonsense' }) }))?.current).toEqual(current({ valid: false, invalidBy: null }));
  });
  it('keeps a waiting request (who asked, when) and every reason a request cannot be made now', () => {
    const p = promotion({ current: null, pendingRequest: pending(), requestRefusal: 'request_pending' });
    expect(promotionOf(p)).toEqual(p);
    for (const requestRefusal of WISP_PROMOTION_REQUEST_REFUSALS) {
      expect(promotionOf(promotion({ requestRefusal }))?.requestRefusal).toBe(requestRefusal);
    }
    expect(promotionOf(promotion({ current: null, requestRefusal: null }))?.requestRefusal).toBeNull();
  });
  it('drops unknown fields on a waiting request (an id never reaches the page)', () => {
    expect(promotionOf(promotion({ pendingRequest: { ...pending(), intentId: P1, requestedByUserId: P1 } }))?.pendingRequest).toEqual(pending());
  });
  it('a reason this build does not know, or none at all, drops the promotion: never offer a request the server would not', () => {
    expect(promotionOf(promotion({ requestRefusal: 'nonsense' }))).toBeNull();
    expect(promotionOf(promotion({ requestRefusal: undefined }))).toBeNull();
    expect(promotionOf(promotion({ pendingRequest: undefined }))).toBeNull();
  });
  it('actingAvailable other than false drops the promotion', () => {
    for (const actingAvailable of [true, undefined, null, 'false', 0]) {
      expect(promotionOf(promotion({ actingAvailable }))).toBeNull();
    }
  });
  it.each([
    ['not an object', 'x'],
    ['an array', []],
    ['creditedHeld negative', promotion({ creditedHeld: -1 })],
    ['creditedHeld missing', promotion({ creditedHeld: undefined })],
    ['bar fractional', promotion({ bar: 1.5 })],
    ['earliestCreditedAt not a date', promotion({ earliestCreditedAt: 'soon' })],
    ['earliestCreditedAt missing', promotion({ earliestCreditedAt: undefined })],
    ['blockedReason missing', promotion({ blockedReason: undefined })],
    ['current missing', promotion({ current: undefined })],
    ['current not an object', promotion({ current: 'x' })],
    ['current id not a uuid', promotion({ current: current({ id: 'abc' }) })],
    ['current promotedAt not a date', promotion({ current: current({ promotedAt: 'yesterday' }) })],
    ['current requestedBy empty', promotion({ current: current({ requestedBy: '' }) })],
    ['current approvedBy missing', promotion({ current: current({ approvedBy: undefined }) })],
    ['current valid not a boolean', promotion({ current: current({ valid: 'yes' }) })],
    ['pendingRequest not an object', promotion({ pendingRequest: 'x' })],
    ['pendingRequest requestedBy empty', promotion({ pendingRequest: pending({ requestedBy: '' }) })],
    ['pendingRequest requestedBy missing', promotion({ pendingRequest: pending({ requestedBy: undefined }) })],
    ['pendingRequest requestedAt not a date', promotion({ pendingRequest: pending({ requestedAt: 'today' }) })],
    ['requestRefusal not a string', promotion({ requestRefusal: 3 })],
  ])('a malformed promotion (%s) reads as null and keeps the row', (_name, wire) => {
    expect(promotionOf(wire)).toBeNull();
  });
});

describe('parseWispSuspensionPage', () => {
  const page = (extra: Record<string, unknown> = {}) => ({ items: [item()], next: { adverseAt: '2026-12-01T10:00:00.123456Z', intentId: I2 }, ...extra });
  const items = (x: unknown) => {
    const out = parseWispSuspensionPage(x);
    return out && 'items' in out ? out.items : null;
  };

  it('reads a valid page', () => {
    expect(parseWispSuspensionPage(page())).toEqual({ ...page(), dropped: 0 });
    expect(parseWispSuspensionPage(page({ next: null }))).toEqual({ ...page({ next: null }), dropped: 0 });
  });
  it('reads the withheld variant and rejects another', () => {
    expect(parseWispSuspensionPage({ withheld: 'site_restricted', items: [] })).toEqual({ withheld: 'site_restricted' });
    expect(parseWispSuspensionPage({ withheld: 'x' })).toBeNull();
  });
  it('drops unknown fields', () => {
    expect(parseWispSuspensionPage({ items: [{ ...item(), extra: 1 }], next: null, extra: 1 })).toEqual({ items: [item()], next: null, dropped: 0 });
  });
  it.each(['2026-12-01T10:00:00.123456Z', '2026-12-01T10:00:00+00:00', '2026-12-01T10:00:00Z', '2026-12-01T12:00:00.5+02:00'])(
    'keeps adverseAt %s byte for byte, on items and next',
    (adverseAt) => {
      const out = parseWispSuspensionPage({ items: [item({ adverseAt })], next: { adverseAt, intentId: I2 } });
      expect(out).toEqual({ items: [item({ adverseAt })], next: { adverseAt, intentId: I2 }, dropped: 0 });
    },
  );
  it('drops items with a bad intentId, kind, opKey or adverseAt', () => {
    expect(items({ items: [item({ intentId: 'nope' })], next: null })).toEqual([]);
    expect(items({ items: [item({ intentId: I1.toUpperCase() })], next: null })).toEqual([]);
    expect(items({ items: [item({ kind: 'weird' })], next: null })).toEqual([]);
    expect(items({ items: [item({ opKey: '' })], next: null })).toEqual([]);
    expect(items({ items: [item({ opKey: 'x'.repeat(201) })], next: null })).toEqual([]);
    expect(items({ items: [item({ adverseAt: 'not a date' })], next: null })).toEqual([]);
    expect(items({ items: [item({ adverseAt: 5 })], next: null })).toEqual([]);
    expect(items({ items: ['x', null, item({ kind: 'did_not_hold' })], next: null })).toEqual([item({ kind: 'did_not_hold' })]);
  });
  it('counts the attempts it drops, so the page never reads "nothing paused" over a hidden one', () => {
    const out = parseWispSuspensionPage({ items: ['x', item({ kind: 'weird' }), item()], next: null });
    expect(out && 'dropped' in out ? out.dropped : null).toBe(2);
  });
  it('reads a deviceName of the wrong type as null', () => {
    for (const deviceName of [5, undefined, {}, true]) {
      expect(items({ items: [item({ deviceName })], next: null })).toEqual([item({ deviceName: null })]);
    }
    expect(items({ items: [item({ deviceName: null })], next: null })).toEqual([item({ deviceName: null })]);
  });
  it('refuses a page of more than 50: the cursor would skip the rest unseen', () => {
    const fifty = Array.from({ length: 50 }, (_, i) => item({ opKey: `op-${i}` }));
    expect(items({ items: fifty, next: null })).toHaveLength(50);
    expect(parseWispSuspensionPage({ items: [...fifty, item()], next: null })).toBeNull();
  });
  it('refuses a page whose next cursor is malformed: paging must not stop silently', () => {
    for (const next of [undefined, 'x', [], { adverseAt: 'bad', intentId: I2 }, { adverseAt: '2026-12-01T10:00:00Z', intentId: 'bad' }, { adverseAt: '2026-12-01T10:00:00Z' }, { intentId: I2 }]) {
      expect(parseWispSuspensionPage({ items: [item()], next })).toBeNull();
    }
  });
  it('returns null when items is not an array or the body is not an object', () => {
    for (const bad of [{ next: null }, { items: {}, next: null }, { items: 'x' }, null, 3, []]) {
      expect(parseWispSuspensionPage(bad)).toBeNull();
    }
  });
});

describe('parseWispAcknowledgeResponse', () => {
  it('reads a valid response', () => {
    const ok = { acknowledged: [I1], alreadyAcknowledged: [I2], stillSuspended: true };
    expect(parseWispAcknowledgeResponse({ ...ok, extra: 1 })).toEqual(ok);
  });
  it('drops non-string entries', () => {
    expect(parseWispAcknowledgeResponse({ acknowledged: [I1, 5, null], alreadyAcknowledged: [{}, I2], stillSuspended: false })).toEqual({
      acknowledged: [I1],
      alreadyAcknowledged: [I2],
      stillSuspended: false,
    });
  });
  it.each([
    [null],
    ['x'],
    [{ acknowledged: [], alreadyAcknowledged: [] }],
    [{ acknowledged: [], alreadyAcknowledged: [], stillSuspended: 'no' }],
    [{ acknowledged: 'x', alreadyAcknowledged: [], stillSuspended: true }],
    [{ acknowledged: [], stillSuspended: true }],
  ])('returns null for %j', (bad) => {
    expect(parseWispAcknowledgeResponse(bad)).toBeNull();
  });
});

describe('the parsers accept the routes\' real bodies', () => {
  it('GET report', () => {
    const parsed = parseWispTrustReport(reportFixture.body.data);
    if (!parsed || 'withheld' in parsed) throw new Error('expected a report');
    expect(parsed.droppedOperations).toBe(0);
    expect(parsed.totals).toEqual(reportFixture.body.data.totals);
    expect(parsed.operations.map((o) => [o.opKey, o.adverseCount])).toEqual([['manage_services:restart', 51]]);
    // The route's approved-but-never-sent count is read, and kept out of "failed".
    expect(parsed.totals).toMatchObject({ notRunOther: 1, failed: 50 });
  });

  it('GET report: an organization with no promotion yet shows its progress and no current promotion', () => {
    const parsed = parseWispTrustReport(reportFixture.body.data);
    if (!parsed || 'withheld' in parsed) throw new Error('expected a report');
    expect(parsed.operations[0]!.promotion).toEqual({
      creditedHeld: 0,
      bar: 20,
      earliestCreditedAt: null,
      blockedReason: 'below_assessment_threshold',
      current: null,
      pendingRequest: null,
      // The route's body was read with proof collection off.
      requestRefusal: 'evidence_off',
      actingAvailable: false,
    });
  });

  it('GET report: a quiet organization with a valid promotion', () => {
    const parsed = parseWispTrustReport(promotedFixture.body.data);
    if (!parsed || 'withheld' in parsed) throw new Error('expected a report');
    expect(parsed.droppedOperations).toBe(0);
    expect(parsed.operations.map((o) => o.opKey)).toEqual(['manage_services:restart']);
    expect(parsed.operations[0]!.promotion).toEqual({
      creditedHeld: 0,
      bar: 6,
      earliestCreditedAt: null,
      blockedReason: 'below_assessment_threshold',
      current: {
        id: promotedFixture.body.data.operations[0]!.promotion.current.id,
        promotedAt: promotedFixture.body.data.operations[0]!.promotion.current.promotedAt,
        requestedBy: 'Requesting operator',
        approvedBy: 'Approving operator',
        valid: true,
        invalidBy: null,
      },
      pendingRequest: null,
      requestRefusal: 'promotion_not_removed',
      actingAvailable: false,
    });
  });

  it('GET report: a promotion a later failure ended', () => {
    const parsed = parseWispTrustReport(promotionInvalidFixture.body.data);
    if (!parsed || 'withheld' in parsed) throw new Error('expected a report');
    expect(parsed.operations[0]!.promotion).toEqual({
      creditedHeld: 0,
      bar: 6,
      earliestCreditedAt: null,
      blockedReason: 'below_assessment_threshold',
      current: {
        id: promotionInvalidFixture.body.data.operations[0]!.promotion.current.id,
        promotedAt: promotionInvalidFixture.body.data.operations[0]!.promotion.current.promotedAt,
        requestedBy: 'Requesting operator',
        approvedBy: 'Approving operator',
        valid: false,
        invalidBy: 'adverse_after',
      },
      pendingRequest: null,
      requestRefusal: 'promotion_not_removed',
      actingAvailable: false,
    });
  });

  it('GET report: a request waiting for its second person, who asked and when, and none offered again', () => {
    const parsed = parseWispTrustReport(promotionPendingFixture.body.data);
    if (!parsed || 'withheld' in parsed) throw new Error('expected a report');
    expect(parsed.droppedOperations).toBe(0);
    const wire = promotionPendingFixture.body.data.operations[0]!.promotion;
    expect(parsed.operations[0]!.promotion).toEqual({
      creditedHeld: wire.creditedHeld,
      bar: wire.bar,
      earliestCreditedAt: wire.earliestCreditedAt,
      blockedReason: null,
      current: null,
      pendingRequest: { requestedBy: wire.pendingRequest.requestedBy, requestedAt: wire.pendingRequest.requestedAt },
      requestRefusal: 'request_pending',
      actingAvailable: false,
    });
  });

  it('GET suspensions: a full page with its cursor, then the last page', () => {
    const first = parseWispSuspensionPage(pageOneFixture.body.data);
    if (!first || 'withheld' in first) throw new Error('expected a page');
    expect(first.items).toHaveLength(50);
    expect(first.dropped).toBe(0);
    expect(first.next).toEqual(pageOneFixture.body.data.next);
    // Kept byte for byte: the acknowledgement echoes it.
    expect(first.items[0]!.adverseAt).toBe(pageOneFixture.body.data.items[0]!.adverseAt);
    const second = parseWispSuspensionPage(pageTwoFixture.body.data);
    if (!second || 'withheld' in second) throw new Error('expected a page');
    expect(second.items.map((i) => i.kind)).toEqual(['did_not_hold']);
    expect(second.next).toBeNull();
  });

  it('GET withheld, from either endpoint', () => {
    expect(parseWispSuspensionPage(withheldFixture.body.data)).toEqual({ withheld: 'site_restricted' });
    expect(parseWispTrustReport(withheldFixture.body.data)).toEqual({ withheld: 'site_restricted' });
  });

  it('POST acknowledge', () => {
    expect(parseWispAcknowledgeResponse(ackOkFixture.body.data)).toEqual(ackOkFixture.body.data);
  });
});
