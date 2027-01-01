/** A cost of 0 is a cost; an empty field says that none is known. */
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../../stores/auth', async (original) => ({ ...(await original<object>()), fetchWithAuth: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));
vi.mock('../../common/RichTextEditor', async () => ({ default: (await import('./PlainRichTextFixture')).PlainRichText }));

import { fetchWithAuth } from '../../../stores/auth';
import { draftQuote, leave, mockWidths, openDraft, type } from './draftPagesFixture';

const fetchMock = fetchWithAuth as unknown as Mock;
beforeEach(() => {
  vi.clearAllMocks();
  mockWidths();
  localStorage.clear();
});

describe('a cost of 0 where no cost is known', () => {
  const open = (unitCost: string | null) => {
    const detail = draftQuote();
    return openDraft('quote', fetchMock, { detail: { ...detail, lines: [{ ...detail.lines[0], unitCost }] } });
  };
  it('typed and left, it is sent as 0, once', async () => {
    const page = await open(null);
    type('quote-line-cost-l-1', '0');
    await leave('quote-line-cost-l-1');
    expect(page.sent()).toHaveLength(1);
    expect(page.sent()[0]).toContain('"unitCost":0');
  });
  it.each([[null, ''], ['0.00', '0']])('a stored %s and "%s" in the field: nothing is sent', async (stored, value) => {
    const page = await open(stored);
    type('quote-line-cost-l-1', '5');
    type('quote-line-cost-l-1', value);
    await leave('quote-line-cost-l-1');
    expect(page.sent()).toEqual([]);
  });
});
