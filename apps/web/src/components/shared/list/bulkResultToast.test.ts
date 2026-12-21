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
