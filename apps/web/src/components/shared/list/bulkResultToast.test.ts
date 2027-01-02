import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const showToastMock = vi.hoisted(() => vi.fn());
vi.mock('../Toast', () => ({ showToast: showToastMock }));

import { bulkResultMessage, showBulkResult, type BulkResultCounts } from './bulkResultToast';

type Code = 'NOT_FOUND' | 'GOVERNED_BY_OTHER_POLICY';
const labels: Record<Code, string> = {
  NOT_FOUND: 'Not found',
  GOVERNED_BY_OTHER_POLICY: 'Named by another policy',
};

function result(partial: Partial<BulkResultCounts<Code>>): BulkResultCounts<Code> {
  return { total: 0, succeeded: 0, unchanged: 0, skipped: 0, failed: 0, skippedReasons: {}, ...partial };
}

describe('bulkResultMessage', () => {
  it('all succeeded is a success toast with the count', () => {
    expect(bulkResultMessage(result({ total: 3, succeeded: 3 }), labels)).toEqual({
      type: 'success',
      message: '3 changed',
      details: [],
    });
    expect(bulkResultMessage(result({ total: 1, succeeded: 1 }), labels).message).toBe('1 changed');
  });

  it('skipped items make a warning with a details line per code', () => {
    const out = bulkResultMessage(
      result({ total: 5, succeeded: 2, skipped: 3, skippedReasons: { NOT_FOUND: 1, GOVERNED_BY_OTHER_POLICY: 2 } }),
      labels,
    );
    expect(out.type).toBe('warning');
    expect(out.message).toBe('2 of 5 changed');
    expect(out.details).toEqual(['1 skipped: Not found', '2 skipped: Named by another policy']);
  });

  it('failed items name the failure', () => {
    const out = bulkResultMessage(result({ total: 3, succeeded: 1, failed: 2 }), labels);
    expect(out.type).toBe('warning');
    expect(out.message).toBe('1 of 3 changed');
    expect(out.details).toEqual(['2 could not be changed']);
  });

  it('unchanged only says nothing changed', () => {
    const out = bulkResultMessage(result({ total: 2, unchanged: 2 }), labels);
    expect(out.type).toBe('info');
    expect(out.message).toBe('Nothing changed: every item was already set that way');
    expect(out.details).toEqual([]);
  });

  it('counts unchanged items beside the changed ones without making it a warning', () => {
    const out = bulkResultMessage(result({ total: 4, succeeded: 3, unchanged: 1 }), labels);
    expect(out).toEqual({ type: 'success', message: '3 changed', details: ['1 already set that way'] });
  });

  it('a skip code the page has no label for is counted, not dropped', () => {
    const out = bulkResultMessage(
      result({ total: 3, succeeded: 1, skipped: 2, skippedReasons: { NOT_FOUND: 1, SOMETHING_NEW: 1 } as Partial<Record<Code, number>> }),
      labels,
    );
    expect(out.details).toEqual(['1 skipped: Not found', '1 skipped']);
  });

  it('nothing changed but some failed is a warning, not "nothing changed"', () => {
    const out = bulkResultMessage(result({ total: 3, unchanged: 2, failed: 1 }), labels);
    expect(out).toEqual({ type: 'warning', message: '0 of 3 changed', details: ['1 could not be changed', '2 already set that way'] });
  });

  it('a skipped count with no reasons still says how many were skipped', () => {
    const out = bulkResultMessage(result({ total: 2, succeeded: 1, skipped: 1 }), labels);
    expect(out.type).toBe('warning');
    expect(out.details).toEqual(['1 skipped']);
  });
});

describe('bulkResultMessage with the action and the names', () => {
  it.each([
    ['deleted', '3 deleted', '1 of 3 deleted'],
    ['enabled', '3 enabled', '1 of 3 enabled'],
    ['disabled', '3 disabled', '1 of 3 disabled'],
    ['moved', '3 moved to the category', '1 of 3 moved to the category'],
  ] as const)('%s is what the toast says', (action, all, some) => {
    expect(bulkResultMessage(result({ total: 3, succeeded: 3 }), labels, { action }).message).toBe(all);
    expect(bulkResultMessage(result({ total: 3, succeeded: 1, failed: 2 }), labels, { action }).message).toBe(some);
  });

  it('names up to three skipped items per reason, then how many more', () => {
    const skipped = (id: string, code?: Code) => ({ id, outcome: 'skipped', ...(code ? { code } : {}) });
    const out = bulkResultMessage(
      result({
        total: 7, succeeded: 1, skipped: 5, failed: 1, skippedReasons: { NOT_FOUND: 4, GOVERNED_BY_OTHER_POLICY: 1 },
        results: [
          { id: 'ok', outcome: 'succeeded' }, skipped('a', 'NOT_FOUND'), skipped('b', 'NOT_FOUND'), skipped('c', 'NOT_FOUND'),
          skipped('d', 'NOT_FOUND'), skipped('gone', 'GOVERNED_BY_OTHER_POLICY'), { id: 'e', outcome: 'failed' },
        ],
      }),
      labels,
      { action: 'deleted', nameOf: (id) => (id === 'gone' ? undefined : `Item ${id}`) },
    );
    expect(out.details).toEqual([
      '4 skipped: Not found (Item a, Item b, Item c and 1 more)',
      '1 skipped: Named by another policy',
      '1 could not be changed (Item e)',
    ]);
  });
});

describe('the ticks after a bulk result', () => {
  const answer = result({
    total: 5, succeeded: 1, unchanged: 1, skipped: 2, failed: 1, skippedReasons: { NOT_FOUND: 1, GOVERNED_BY_OTHER_POLICY: 1 },
    results: [
      { id: 'done', outcome: 'succeeded' }, { id: 'so', outcome: 'unchanged' }, { id: 'gone', outcome: 'skipped', code: 'NOT_FOUND' },
      { id: 'other', outcome: 'skipped', code: 'GOVERNED_BY_OTHER_POLICY' }, { id: 'broken', outcome: 'failed' },
    ],
  });
  beforeEach(() => showToastMock.mockReset());

  it('takes those of the done rows and of the ones no second try can change, and says how many stay', () => {
    const finish = vi.fn(() => 2);
    showBulkResult(answer, labels, { final: ['NOT_FOUND'], finish });
    expect(finish).toHaveBeenCalledExactlyOnceWith(['done', 'so', 'gone'], ['other', 'broken']);
    expect(showToastMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: 'warning', detail: expect.stringMatching(/ · 2 of the 3 that failed are still selected\.$/),
    }));
  });

  it('says nothing of ticks when none is left, or none was refused', () => {
    showBulkResult(answer, labels, { finish: () => 0 });
    expect(showToastMock.mock.lastCall![0].detail).not.toContain('selected');
    showBulkResult(result({ total: 1, succeeded: 1, results: [{ id: 'done', outcome: 'succeeded' }] }), labels, { finish: () => 0 });
    expect(showToastMock).toHaveBeenLastCalledWith({ type: 'success', message: '1 changed' });
  });

  it('names fewer rows under each reason when long names would make the message higher than a phone', () => {
    const skipped = (id: string, code: Code) => ({ id, outcome: 'skipped', code });
    const out = bulkResultMessage(result({
      total: 4, skipped: 4, skippedReasons: { NOT_FOUND: 2, GOVERNED_BY_OTHER_POLICY: 2 },
      results: [skipped('a', 'NOT_FOUND'), skipped('b', 'NOT_FOUND'), skipped('c', 'GOVERNED_BY_OTHER_POLICY'), skipped('d', 'GOVERNED_BY_OTHER_POLICY')],
    }), labels, { nameOf: (id) => `${id}${'x'.repeat(70)}` });
    expect(out.details[0]).toMatch(/\(ax+ and 1 more\)$/);
    expect(out.details[1]).toMatch(/\(cx+ and 1 more\)$/);
  });
});

describe('showBulkResult', () => {
  beforeEach(() => showToastMock.mockReset());

  it('shows one toast with the details as its second line', () => {
    showBulkResult(result({ total: 3, succeeded: 1, failed: 1, skipped: 1, skippedReasons: { NOT_FOUND: 1 } }), labels);
    expect(showToastMock).toHaveBeenCalledTimes(1);
    expect(showToastMock).toHaveBeenCalledWith({
      type: 'warning',
      message: '1 of 3 changed',
      detail: '1 skipped: Not found · 1 could not be changed',
    });
  });

  it('leaves the second line out when there is nothing to list', () => {
    showBulkResult(result({ total: 2, succeeded: 2 }), labels);
    expect(showToastMock).toHaveBeenCalledWith({ type: 'success', message: '2 changed' });
  });
});
