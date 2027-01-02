/**
 * Send and Issue wait for what the server refused: the document still has the old value, and the
 * page shows the new one. Both name the field, and bring it into view.
 */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../../stores/auth', async (original) => ({ ...(await original<object>()), fetchWithAuth: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));
vi.mock('../../common/RichTextEditor', async () => ({ default: (await import('./PlainRichTextFixture')).PlainRichText }));

import { fetchWithAuth } from '../../../stores/auth';
import { showToast } from '../../shared/Toast';
import { BLUR_SAVED, draftQuote, field, leave, mockWidths, openDraft, settle, type } from './draftPagesFixture';

const fetchMock = fetchWithAuth as unknown as Mock;
const toast = vi.mocked(showToast);
type Kind = 'quote' | 'invoice';
const BUTTON = { quote: 'quote-send', invoice: 'invoice-issue' } as const;
const hint = (kind: Kind, why: 'unsaved' | 'saving') => screen.queryByTestId(kind === 'quote' ? `quote-send-${why}-hint` : `invoice-issue-${why}-hint`);
/** The composer of a quote, or the question of an invoice. */
const opened = (kind: Kind) => screen.queryByTestId(kind === 'quote' ? 'quote-send-confirm' : 'invoice-issue-confirm');

beforeEach(() => {
  vi.clearAllMocks();
  mockWidths();
  localStorage.clear();
});

/** How the page calls each field that saves when it is left. */
const NAMES: Record<string, string> = {
  'quote-title': 'Quote title',
  'quote-cover-page-title': 'Cover title',
  'quote-cover-page-prepared-for': 'Prepared for',
  'deposit-percent-input': 'Percent',
  'quote-block-heading-input-b-head': 'Heading text',
  'quote-block-rich-editor-b-rich': 'Rich text content',
  'quote-block-table-label-input-b-items': 'Pricing table label',
  'quote-expiry-date': 'Valid until',
  'quote-intro-notes': 'Intro notes',
  'quote-terms': 'Terms & Conditions (plain text)',
  'quote-footer': 'Footer line (every page)',
  'quote-line-name-l-1': 'Line Advice: Name',
  'quote-line-desc-l-1': 'Line Consulting: Line description',
  'quote-line-qty-l-1': 'Line Consulting: Quantity',
  'quote-line-price-l-1': 'Line Consulting: Unit price',
  'quote-line-cost-l-1': 'Line Consulting: Cost',
  'quote-line-sku-l-1': 'Line Consulting: SKU',
  'quote-line-partnumber-l-1': 'Line Consulting: PN',
  'invoice-notes': 'Notes',
  'invoice-terms': 'Terms & Conditions',
  'invoice-line-name-l-1': 'Line Advice: Name',
  'invoice-line-desc-l-1': 'Line Consulting: Line description',
  'invoice-line-qty-l-1': 'Line Consulting: Quantity',
  'invoice-line-price-l-1': 'Line Consulting: Unit price',
};

/** The button is pressed: nothing opens, the field is named, and it gets the focus. */
async function expectHeld(kind: Kind, name: string, at?: () => HTMLElement) {
  expect(hint(kind, 'unsaved')).toHaveTextContent(`“${name}”`);
  toast.mockClear();
  fireEvent.click(screen.getByTestId(BUTTON[kind]));
  expect(opened(kind)).toBeNull();
  expect(toast).toHaveBeenCalledTimes(1);
  expect(toast.mock.calls[0][0]).toMatchObject({ type: 'warning', message: expect.stringContaining(`“${name}”`) });
  await waitFor(() => expect(document.activeElement).not.toBe(document.body));
  if (at) expect(at().contains(document.activeElement)).toBe(true);
}
const expectFree = async (kind: Kind) => {
  expect(hint(kind, 'unsaved')).toBeNull();
  fireEvent.click(screen.getByTestId(BUTTON[kind]));
  await waitFor(() => expect(opened(kind)).not.toBeNull());
};

describe.each(BLUR_SAVED)('of a %s: %s', (kind, _name, testId, value) => {
  it('refused: the button names it and brings it into view', async () => {
    await openDraft(kind, fetchMock, { answer: 'refused' });
    type(testId, value);
    await leave(testId);
    await expectHeld(kind, NAMES[testId], () => field(testId));
  });

  it('refused, and the old value typed back in: the button is free, and nothing more is sent', async () => {
    const page = await openDraft(kind, fetchMock, { answer: 'refused' });
    const old = field(testId).value;
    type(testId, value);
    await leave(testId);
    const sent = page.sent().length;
    type(testId, old);
    expect(hint(kind, 'unsaved')).toBeNull();
    expect(page.sent()).toHaveLength(sent);
  });

  it('refused, and saved at the second try: the button is free', async () => {
    const page = await openDraft(kind, fetchMock, { answer: 'refused' });
    type(testId, value);
    await leave(testId);
    page.server.answer = 'ok';
    await leave(testId);
    await expectFree(kind);
  });

  it('typed and not left: not held, and on its way it is "saving"', async () => {
    const page = await openDraft(kind, fetchMock, { answer: 'waits' });
    type(testId, value);
    expect(hint(kind, 'unsaved')).toBeNull();
    await leave(testId);
    expect(hint(kind, 'unsaved')).toBeNull();
    expect(hint(kind, 'saving')).not.toBeNull();
    await page.answer('ok');
  });
});

describe('a number out of range is on the screen and not in the quote', () => {
  it.each([
    ['quote-line-qty-l-1', '0', 'Line Consulting: Quantity'],
    ['quote-line-price-l-1', '1.234', 'Line Consulting: Unit price'],
    ['quote-line-cost-l-1', '1.234', 'Line Consulting: Cost'],
    ['deposit-percent-input', '150', 'Percent'],
    ['deposit-percent-input', '', 'Percent'],
  ])('%s with "%s" holds Send, and nothing is sent', async (testId, value, name) => {
    const page = await openDraft('quote', fetchMock);
    type(testId, value);
    expect(hint('quote', 'unsaved')).toBeNull();
    await leave(testId);
    await expectHeld('quote', name, () => field(testId));
    expect(page.sent()).toEqual([]);
  });
});

describe('a number out of range in an invoice goes back to the stored one', () => {
  it.each([['invoice-line-qty-l-1', '0'], ['invoice-line-price-l-1', '1.234']])('%s with "%s": nothing wrong stays on the screen, and Issue is free', async (testId, value) => {
    const page = await openDraft('invoice', fetchMock);
    const old = field(testId).value;
    type(testId, value);
    await leave(testId);
    expect(field(testId).value).toBe(old);
    expect(page.sent()).toEqual([]);
    await expectFree('invoice');
  });
});

describe('what has its own Save, and choices', () => {
  const withBlock = (block: object, line: object = {}) => {
    const detail = draftQuote();
    return { ...detail, blocks: [...detail.blocks, { id: 'b-more', quoteId: 'q-1', sortOrder: 3, ...block }] as unknown[], lines: [{ ...detail.lines[0], ...line }] };
  };

  it.each([
    ['Table', { blockType: 'table', content: { columns: [{ label: 'Plan', align: 'left' }], rows: [{ cells: ['Gold'] }], zebra: false, headerStyle: 'plain' } }, 'quote-block-table-b-more', 'caption'],
    ['Callout', { blockType: 'callout', content: { title: 'Note', html: '<p>Mind this</p>', variant: 'info' } }, 'quote-block-callout-b-more', 'title'],
  ])('a %s that could not be saved holds Send until it is saved or canceled', async (name, block, base, part) => {
    await openDraft('quote', fetchMock, { answer: 'refused', detail: withBlock(block) });
    fireEvent.click(screen.getByTestId(`${base}-edit`));
    type(`${base}-edit-form-${part}`, 'Prices of May');
    expect(hint('quote', 'unsaved')).toBeNull();
    fireEvent.click(screen.getByTestId(`${base}-edit-save`));
    await settle();
    await expectHeld('quote', name, () => screen.getByTestId(`${base}-edit-form`));
    fireEvent.click(screen.getByTestId(`${base}-edit-cancel`));
    expect(hint('quote', 'unsaved')).toBeNull();
    // Opened again, it starts without the refusal.
    fireEvent.click(screen.getByTestId(`${base}-edit`));
    type(`${base}-edit-form-${part}`, 'Prices of June');
    expect(hint('quote', 'unsaved')).toBeNull();
  });

  it('a value of a contract that could not be saved holds Send, and so does one that must not be empty', async () => {
    const page = await openDraft('quote', fetchMock, {
      answer: 'refused',
      detail: withBlock({
        blockType: 'contract',
        content: {
          templateName: 'MSA', versionNumber: 1, sourceType: 'authored', renderedHtml: '<p>12 months</p>', fileUrl: null,
          authoring: {
            templateId: 'tpl-1', templateVersionId: 'ver-1', variableValues: { kind: 'Gold', term: '12 months' },
            declaredVariables: [{ name: 'kind', kind: 'manual', label: 'Plan' }, { name: 'term', kind: 'manual', label: 'Initial term' }],
            latestPublishedVersionId: 'ver-1', latestPublishedVersionNumber: 1,
          },
        },
      }),
    });
    const term = 'quote-block-contract-var-b-more-term';
    type(term, '24 months');
    fireEvent.click(screen.getByTestId('quote-block-contract-save-b-more'));
    await settle();
    await expectHeld('quote', 'Initial term', () => field(term));
    type(term, '12 months');
    expect(hint('quote', 'unsaved')).toBeNull();
    const sent = page.sent().length;
    type(term, '');
    fireEvent.click(screen.getByTestId('quote-block-contract-save-b-more'));
    await settle();
    expect(page.sent()).toHaveLength(sent);
    await expectHeld('quote', 'Initial term', () => field(term));
  });

  const DEVICES = {
    recurrence: 'monthly', contractLineType: 'per_device_role', deviceRoles: ['server'], includedQuantity: '25.00', overageMode: 'bill', overageUnitPrice: '12.00',
  };
  const allowance = () => within(screen.getByTestId('quote-line-device-set-allowance-l-1'));
  const included = () => allowance().getByRole('spinbutton', { name: 'Included quantity' });
  const openDevices = () => openDraft('quote', fetchMock, { answer: 'refused', detail: withBlock({ blockType: 'heading', content: { text: 'End', level: 2 } }, DEVICES) });

  it.each([
    ['another number', () => fireEvent.change(included(), { target: { value: '30' } })],
    ['another rule above it', () => fireEvent.click(allowance().getByRole('radio', { name: 'Report for review' }))],
  ])('the allowance of a line, %s: refused, it holds Send', async (_name, change) => {
    await openDevices();
    change();
    expect(hint('quote', 'unsaved')).toBeNull();
    fireEvent.click(allowance().getByRole('button'));
    await settle();
    await expectHeld('quote', 'Line Consulting: Quantity allowance', () => screen.getByTestId('quote-line-device-set-allowance-l-1'));
  });

  it('an allowance that could not be removed holds Send, and ticked again it does not', async () => {
    await openDevices();
    fireEvent.click(allowance().getByRole('checkbox'));
    await settle();
    await expectHeld('quote', 'Line Consulting: Quantity allowance');
    fireEvent.click(allowance().getByRole('checkbox'));
    expect(hint('quote', 'unsaved')).toBeNull();
  });

  it('an allowance out of range holds Send, and the old number with other decimals does not', async () => {
    await openDevices();
    fireEvent.change(included(), { target: { value: '0' } });
    fireEvent.blur(included());
    await expectHeld('quote', 'Line Consulting: Quantity allowance');
    fireEvent.change(included(), { target: { value: '25' } });
    fireEvent.change(allowance().getByRole('spinbutton', { name: 'Overage price' }), { target: { value: '12' } });
    expect(hint('quote', 'unsaved')).toBeNull();
  });

  it('"No cost" that was refused holds Send', async () => {
    await openDraft('quote', fetchMock, { answer: 'refused', detail: withBlock({ blockType: 'heading', content: { text: 'End', level: 2 } }, { unitCost: null }) });
    fireEvent.click(screen.getByTestId('quote-line-nocost-l-1'));
    await settle();
    await expectHeld('quote', 'Line Consulting: Cost', () => field('quote-line-cost-l-1'));
  });

  it.each([
    ['quote-cover-page-enabled', 'Show a cover page'],
    ['quote-contents-enabled', 'Add a contents list to the PDF'],
    ['quote-cover-page-show-prepared-by', 'Show “prepared by” (your company)'],
  ])('%s that was refused holds Send', async (testId, name) => {
    await openDraft('quote', fetchMock, { answer: 'refused' });
    fireEvent.click(screen.getByTestId(testId));
    await settle();
    await expectHeld('quote', name, () => field(testId));
  });
});

describe('where the button is pressed', () => {
  const refuse = async (testId: string, value: string) => {
    const page = await openDraft('quote', fetchMock, { answer: 'refused' });
    type(testId, value);
    await leave(testId);
    return page;
  };

  it('from the Preview tab: the Editor opens at the field', async () => {
    await refuse('quote-line-price-l-1', '120');
    fireEvent.click(screen.getByTestId('quote-tab-preview'));
    await settle();
    await expectHeld('quote', NAMES['quote-line-price-l-1'], () => field('quote-line-price-l-1'));
    expect(screen.getByTestId('quote-tab-editor')).toHaveAttribute('aria-selected', 'true');
  });

  it('of an invoice, from the Preview tab: the Editor opens at the field', async () => {
    await openDraft('invoice', fetchMock, { answer: 'refused' });
    type('invoice-line-price-l-1', '120');
    await leave('invoice-line-price-l-1');
    fireEvent.click(screen.getByTestId('invoice-tab-preview'));
    await settle();
    await expectHeld('invoice', NAMES['invoice-line-price-l-1'], () => field('invoice-line-price-l-1'));
    expect(screen.getByTestId('invoice-tab-editor')).toHaveAttribute('aria-selected', 'true');
  });

  it('the section of the field is folded: it opens', async () => {
    await refuse('quote-line-desc-l-1', 'Remote');
    fireEvent.click(screen.getByTestId('quote-block-collapse-b-items'));
    expect(field('quote-line-desc-l-1').closest('[inert]')).not.toBeNull();
    await expectHeld('quote', NAMES['quote-line-desc-l-1'], () => field('quote-line-desc-l-1'));
    expect(field('quote-line-desc-l-1').closest('[inert]')).toBeNull();
  });

  it('the costs are hidden: they are shown again', async () => {
    const page = await openDraft('quote', fetchMock, { answer: 'refused' });
    const costs = screen.getByTestId('quote-editor-toggle-internal');
    fireEvent.click(costs);
    type('quote-line-cost-l-1', '70');
    await leave('quote-line-cost-l-1');
    expect(page.sent()).toHaveLength(1);
    fireEvent.click(costs);
    expect(screen.getByTestId('quote-line-internal-l-1')).toHaveClass('hidden');
    await expectHeld('quote', NAMES['quote-line-cost-l-1'], () => field('quote-line-cost-l-1'));
    expect(screen.getByTestId('quote-line-internal-l-1')).not.toHaveClass('hidden');
  });

  it('"Accept on behalf" is held too, and says which field', async () => {
    await refuse('quote-line-price-l-1', '120');
    const accept = screen.getByTestId('quote-accept-on-behalf');
    expect(accept).toBeDisabled();
    expect(accept).toHaveAccessibleDescription(/“Line Consulting: Unit price”/);
  });

  it('a second refused field is named once the first one is saved', async () => {
    const page = await refuse('quote-line-price-l-1', '120');
    type('quote-terms', 'Net 14');
    await leave('quote-terms');
    expect(hint('quote', 'unsaved')).toHaveTextContent('Unit price');
    page.server.answer = 'ok';
    await leave('quote-line-price-l-1');
    // Terms without an answer are read once more, and Send says "saving" until then.
    await waitFor(() => expect(hint('quote', 'unsaved')).toHaveTextContent('Terms & Conditions'));
  });

  it.each([['quote', 'quote-ghost-name-b-items'], ['quote', 'quote-block-heading-text'], ['invoice', 'invoice-manual-name']] as const)(
    'of a %s: %s that was typed and never added does not hold it', async (kind, testId) => {
      await openDraft(kind, fetchMock);
      if (kind === 'invoice') fireEvent.click(screen.getByTestId('invoice-add-mode-manual'));
      type(testId, 'Cable');
      await leave(testId);
      await expectFree(kind);
    });
});
