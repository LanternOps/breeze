/** A save that failed stays visible at its field after the toast is gone, and leaving the field again sends it again. */
import { act, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../../stores/auth', async (original) => ({ ...(await original<object>()), fetchWithAuth: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));
vi.mock('../../common/RichTextEditor', async () => ({ default: (await import('./PlainRichTextFixture')).PlainRichText }));

import { fetchWithAuth } from '../../../stores/auth';
import { BLUR_SAVED, draftQuote, field, leave, mockWidths, openDraft, settle, type } from './draftPagesFixture';

const fetchMock = fetchWithAuth as unknown as Mock;
/** The badge beside a field, or the hint that a screen reader gets in a dense table. The total of a line has a mark of its own. */
const cues = () => screen.queryAllByText('Unsaved').filter((el) => !el.dataset.testid?.startsWith('quote-line-total-'));
/** These stand under a heading line that holds their badge. */
const UNDER_A_HEADING = ['quote-block-rich-editor-b-rich', 'quote-expiry-date', 'quote-intro-notes', 'quote-terms', 'quote-footer', 'invoice-notes', 'invoice-terms'];

beforeEach(() => {
  vi.clearAllMocks();
  mockWidths();
  localStorage.clear();
});

describe('a field that could not be saved', () => {
  it.each(BLUR_SAVED)('of a %s: %s says "Unsaved" once, and is sent again when it is left again', async (kind, _name, testId, value, part) => {
    const page = await openDraft(kind, fetchMock, { answer: 'refused' });
    expect(cues()).toHaveLength(0);

    type(testId, value);
    await leave(testId);
    expect(page.sent()).toHaveLength(1);
    expect(page.sent()[0]).toContain(part);
    expect(cues()).toHaveLength(1);
    // What was typed stays, and so does the field: it can be reached again.
    expect(field(testId)).toBeEnabled();
    expect(field(testId).className + field(testId).parentElement!.className).toContain('border-warning-strong');
    // The field itself says so to the person who comes back to it.
    if (!UNDER_A_HEADING.includes(testId)) expect(field(testId)).toHaveAccessibleDescription(/Unsaved/);

    page.server.answer = 'ok';
    act(() => field(testId).focus());
    act(() => field(testId).blur());
    await settle();
    expect(page.sent()).toHaveLength(2);
    expect(page.sent()[1]).toBe(page.sent()[0]);
  });
});

it('a saved field of the header, the cover page and the deposit says nothing', async () => {
  const page = await openDraft('quote', fetchMock);
  for (const [testId, value] of [['quote-title', 'Old laptops'], ['quote-cover-page-title', 'Offer'], ['deposit-percent-input', '50']] as const) {
    type(testId, value);
    await leave(testId);
  }
  expect(page.sent()).toHaveLength(3);
  expect(cues()).toHaveLength(0);
});

describe('the deposit percent', () => {
  it('that the server refuses stays in the field, with its type', async () => {
    await openDraft('quote', fetchMock, { answer: 'refused' });
    type('deposit-percent-input', '50');
    await leave('deposit-percent-input');
    expect(field('deposit-percent-input')).toHaveValue(50);
    expect(field('quote-deposit-type')).toHaveValue('percent');
  });

  it('stays too when it was the first one, and the quote had no deposit before', async () => {
    await openDraft('quote', fetchMock, { answer: 'refused', detail: draftQuote({ depositType: 'none', depositPercent: null }) });
    type('quote-deposit-type', 'percent');
    type('deposit-percent-input', '50');
    await leave('deposit-percent-input');
    expect(field('deposit-percent-input')).toHaveValue(50);
    expect(cues()).toHaveLength(1);
  });

  it('that is out of range says why, and not that it is unsaved as well', async () => {
    const page = await openDraft('quote', fetchMock);
    type('deposit-percent-input', '150');
    await leave('deposit-percent-input');
    expect(page.sent()).toEqual([]);
    expect(screen.getByTestId('deposit-percent-error')).toBeVisible();
    expect(cues()).toHaveLength(0);
  });
});
