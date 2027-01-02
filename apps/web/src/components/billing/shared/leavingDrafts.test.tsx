/**
 * Leaving the page of a draft quote or invoice, over the real `lib/unsavedWork`: what is lost is
 * asked about first, and what is saved, or on its way, is not.
 */
import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock, type MockInstance } from 'vitest';

const navigate = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock('astro:transitions/client', () => ({ navigate }));
vi.mock('../../../stores/auth', async (original) => ({ ...(await original<object>()), fetchWithAuth: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));
vi.mock('../../common/RichTextEditor', async () => ({ default: (await import('./PlainRichTextFixture')).PlainRichText }));

import { applyOrgSwitch } from '../../../lib/orgSwitch';
import { fetchWithAuth } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { BLUR_SAVED, draftQuote, field, leave, mockWidths, openDraft, settle, type } from './draftPagesFixture';

const fetchMock = fetchWithAuth as unknown as Mock;
let confirm: MockInstance<typeof window.confirm>;
const select = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  mockWidths();
  localStorage.clear();
  navigate.mockResolvedValue(undefined);
  // The person stays, so that one page can be left more than once.
  confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  useOrgStore.setState({ selectOrganization: select as never });
});
afterEach(() => { confirm.mockRestore(); });

/** A click as a person makes it: the field that had the focus is left first. */
async function clickLink(from?: string) {
  const link = screen.getAllByRole('link').find((a) => /^\/billing\/(quotes|invoices)$/.test(a.getAttribute('href') ?? ''))!;
  const went = vi.fn((e: Event) => e.preventDefault());
  link.addEventListener('click', went);
  if (from) fireEvent.blur(field(from));
  fireEvent.click(link);
  link.removeEventListener('click', went);
  await settle();
  return went.mock.calls.length > 0;
}
async function goBack() {
  await act(async () => {
    const stepped = new Promise((done) => { window.addEventListener('popstate', done, { once: true, capture: true }); });
    window.history.back();
    await stepped;
    await new Promise((done) => { setTimeout(done, 0); });
  });
}
const closeTab = () => {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

describe.each(['quote', 'invoice'] as const)('a %s with an edit that could not be saved', (kind) => {
  const testId = kind === 'quote' ? 'quote-line-name-l-1' : 'invoice-line-name-l-1';
  const path = kind === 'quote' ? '/billing/quotes/q-1' : '/billing/invoices/inv-1';
  const question = kind === 'quote'
    ? 'This quote has an edit that is not saved. Leave this page and discard it?'
    : 'This invoice has an edit that is not saved. Leave this page and discard it?';
  const fail = async () => {
    const page = await openDraft(kind, fetchMock, { answer: 'refused' });
    type(testId, 'Advice');
    await leave(testId);
    return page;
  };

  it('is asked about at a link, and stays with the text', async () => {
    await fail();
    expect(await clickLink()).toBe(false);
    expect(confirm.mock.calls).toEqual([[question]]);
    expect(field(testId)).toHaveValue('Advice');
  });

  it('goes at a link once the person says so, and is asked about once', async () => {
    await fail();
    confirm.mockReturnValue(true);
    expect(await clickLink()).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('is asked about at Back, and the address stays', async () => {
    await fail();
    await goBack();
    expect(confirm.mock.calls).toEqual([[question]]);
    expect(window.location.pathname).toBe(path);
    expect(field(testId)).toHaveValue('Advice');
  });

  it('is asked about before another organization is chosen, and the organization stays', async () => {
    await fail();
    await act(async () => { await applyOrgSwitch('org-2', 'Switched'); });
    expect(confirm.mock.calls).toEqual([[question]]);
    expect(select).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('is asked about by the browser when the tab is closed', async () => {
    await fail();
    expect(closeTab()).toBe(true);
  });

  it('is asked about from the Preview tab too, and switching tabs asks nothing', async () => {
    await fail();
    fireEvent.click(screen.getByTestId(`${kind}-tab-preview`));
    await settle();
    expect(confirm).not.toHaveBeenCalled();
    expect(closeTab()).toBe(true);
  });

  it('is not asked about once it was saved after all', async () => {
    const page = await fail();
    page.server.answer = 'ok';
    await leave(testId);
    expect(closeTab()).toBe(false);
    expect(await clickLink()).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe.each(BLUR_SAVED)('of a %s: %s', (kind, _name, testId, value, part) => {
  it('asks while it has the focus and was not sent', async () => {
    const page = await openDraft(kind, fetchMock);
    expect(closeTab()).toBe(false);
    type(testId, value);
    expect(closeTab()).toBe(true);
    await goBack();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(page.sent()).toEqual([]);
  });

  it('left by a click on a link is sent once, and nothing is asked', async () => {
    const page = await openDraft(kind, fetchMock, { answer: 'waits' });
    type(testId, value);
    expect(await clickLink(testId)).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    await page.answer('ok');
    // Saved: the page has not read it again yet, or reads the same as before. Neither is unsaved work.
    expect(closeTab()).toBe(false);
    page.unmount();
    await settle();
    expect(page.sent()).toHaveLength(1);
    expect(page.sent()[0]).toContain(part);
  });

  it('asks again when the save on its way fails and the page is still there', async () => {
    const page = await openDraft(kind, fetchMock, { answer: 'waits' });
    type(testId, value);
    await leave(testId);
    expect(closeTab()).toBe(false);
    await page.answer('refused');
    expect(closeTab()).toBe(true);
  });

  it('asks nothing when the old value was typed back in', async () => {
    await openDraft(kind, fetchMock);
    const old = field(testId).value;
    type(testId, value);
    type(testId, old);
    expect(closeTab()).toBe(false);
  });
});

describe('what was typed and never added', () => {
  /** What opens the form, the field, what is typed, and what it starts with. */
  const FORMS: ['quote' | 'invoice', string, string[], string, string, string][] = [
    ['quote', 'a new line', [], 'quote-ghost-name-b-items', 'Cable', ''],
    ['quote', 'the description of a new line', ['quote-block-add-line-toggle-b-items'], 'quote-manual-desc-b-items', 'Cable', ''],
    ['quote', 'the quantity of a new line', ['quote-block-add-line-toggle-b-items'], 'quote-manual-qty-b-items', '4', '1'],
    ['quote', 'the price of a new line', ['quote-block-add-line-toggle-b-items'], 'quote-manual-price-b-items', '9.50', '0.00'],
    ['quote', 'a new heading', [], 'quote-block-heading-text', 'Next steps', ''],
    ['invoice', 'the name of a new line', ['invoice-add-mode-manual'], 'invoice-manual-name', 'Cable', ''],
    ['invoice', 'the description of a new line', ['invoice-add-mode-manual'], 'invoice-manual-desc', 'Cable', ''],
    ['invoice', 'the quantity of a new line', ['invoice-add-mode-manual'], 'invoice-manual-qty', '4', '1'],
    ['invoice', 'the price of a new line', ['invoice-add-mode-manual'], 'invoice-manual-price', '9.50', '0.00'],
  ];
  it.each(FORMS)('of a %s: %s counts as work, and an untouched form does not', async (kind, _name, opens, testId, value, start) => {
    const page = await openDraft(kind, fetchMock);
    opens.forEach((id) => fireEvent.click(screen.getByTestId(id)));
    expect(closeTab()).toBe(false);
    type(testId, '  ');
    type(testId, start);
    expect(closeTab()).toBe(false);
    type(testId, value);
    await leave(testId);
    expect(closeTab()).toBe(true);
    expect(page.sent()).toEqual([]);
  });

  it('a choice alone is not work', async () => {
    await openDraft('quote', fetchMock);
    fireEvent.click(screen.getByTestId('quote-block-add-line-toggle-b-items'));
    fireEvent.click(screen.getByTestId('quote-manual-taxable-b-items'));
    fireEvent.change(screen.getByTestId('quote-manual-recurrence-b-items'), { target: { value: 'monthly' } });
    fireEvent.click(screen.getByTestId('quote-block-add-line-toggle-b-items'));
    expect(closeTab()).toBe(false);
  });

  it('is not asked about while it is being added, and not after', async () => {
    const page = await openDraft('quote', fetchMock, { answer: 'waits' });
    type('quote-ghost-name-b-items', 'Cable');
    fireEvent.keyDown(field('quote-ghost-name-b-items'), { key: 'Enter' });
    expect(closeTab()).toBe(false);
    await page.answer('ok');
    expect(closeTab()).toBe(false);
    expect(page.sent()).toHaveLength(1);
  });

  it('is asked about again when it could not be added', async () => {
    await openDraft('quote', fetchMock, { answer: 'refused' });
    type('quote-ghost-name-b-items', 'Cable');
    fireEvent.keyDown(field('quote-ghost-name-b-items'), { key: 'Enter' });
    await settle();
    expect(closeTab()).toBe(true);
  });
});

describe('what the page sends by itself, or ended by itself', () => {
  it('a line that was removed waits for its Undo, and leaving asks nothing and sends it once', async () => {
    const page = await openDraft('invoice', fetchMock);
    fireEvent.click(screen.getByTestId('invoice-line-remove-l-1'));
    const sure = screen.queryByTestId('invoice-line-remove-confirm');
    if (sure) fireEvent.click(sure);
    await settle();
    expect(page.sent()).toEqual([]);
    expect(await clickLink()).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    page.unmount();
    await settle();
    expect(page.sent()).toEqual(['DELETE /invoices/inv-1/lines/l-1']);
  });

  it.each([
    ['quote', 'quote-ghost-name-b-items', 'quote-delete-open', 'quote-delete-confirm', '/billing/quotes'],
    ['invoice', 'invoice-notes', 'invoice-delete-open', 'invoice-delete-confirm', '/billing/invoices'],
  ] as const)('a %s that is deleted goes to the list, and nobody is asked about its text', async (kind, testId, opens, sure, list) => {
    const page = await openDraft(kind, fetchMock, { answer: 'refused' });
    type(testId, 'Half a thought');
    await leave(testId);
    expect(closeTab()).toBe(true);
    page.server.answer = 'ok';
    const menu = screen.queryByTestId('quote-actions-menu');
    if (menu) fireEvent.click(menu);
    fireEvent.click(screen.getByTestId(opens));
    fireEvent.click(await screen.findByTestId(sure));
    await settle();
    await settle();
    expect(confirm).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith(list, expect.anything());
  });

  it('a deletion that the server refused still asks', async () => {
    await openDraft('invoice', fetchMock, { answer: 'refused' });
    type('invoice-notes', 'Half a thought');
    await leave('invoice-notes');
    fireEvent.click(screen.getByTestId('invoice-delete-open'));
    fireEvent.click(await screen.findByTestId('invoice-delete-confirm'));
    await settle();
    expect(closeTab()).toBe(true);
  });

  it('an invoice that was issued asks nothing, also when it could not be read again', async () => {
    const page = await openDraft('invoice', fetchMock);
    fireEvent.click(screen.getByTestId('invoice-add-mode-manual'));
    type('invoice-manual-name', 'Cable');
    expect(closeTab()).toBe(true);
    fireEvent.click(screen.getByTestId('invoice-issue'));
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => (init?.method ? answer(url, init) : Promise.reject(new Error('offline'))));
    fireEvent.click(await screen.findByTestId('invoice-issue-confirm'));
    await settle();
    await settle();
    expect(page.sent()).toEqual(['POST /invoices/inv-1/issue']);
    expect(screen.getByTestId('invoice-stale')).toBeInTheDocument();
    expect(closeTab()).toBe(false);
  });

  it('a page that is a draft no more has no work left', async () => {
    const page = await openDraft('quote', fetchMock, { answer: 'refused' });
    type('quote-title', 'Old laptops');
    await leave('quote-title');
    expect(closeTab()).toBe(true);
    page.server.detail = draftQuote({ status: 'sent', sentAt: '2026-06-02T00:00:00Z' });
    page.server.answer = 'ok';
    // The next save reads the quote again.
    type('quote-terms', 'Net 14');
    await leave('quote-terms');
    await settle();
    expect(screen.queryByTestId('quote-editor')).toBeNull();
    expect(closeTab()).toBe(false);
  });
});

describe('the other editors of a draft quote', () => {
  const withBlocks = (block: object, line?: object) => {
    const detail = draftQuote();
    return {
      ...detail,
      blocks: [...detail.blocks, { id: 'b-more', quoteId: 'q-1', sortOrder: 3, ...block }] as unknown[],
      lines: line ? [{ ...detail.lines[0], ...line }] : detail.lines,
    };
  };
  const TABLE = { blockType: 'table', content: { columns: [{ label: 'Plan', align: 'left' }], rows: [{ cells: ['Gold'] }], zebra: false, headerStyle: 'plain' } };
  const CALLOUT = { blockType: 'callout', content: { title: 'Note', html: '<p>Mind this</p>', variant: 'info' } };

  it.each([
    ['a table', TABLE, 'quote-block-table-b-more', 'caption', 'Prices of May'],
    ['a callout', CALLOUT, 'quote-block-callout-b-more', 'title', 'Attention'],
  ])('%s: opening its form is not work, a change is, and Cancel drops it', async (_name, block, base, part, value) => {
    const page = await openDraft('quote', fetchMock, { detail: withBlocks(block), answer: 'waits' });
    fireEvent.click(screen.getByTestId(`${base}-edit`));
    expect(closeTab()).toBe(false);
    type(`${base}-edit-form-${part}`, value);
    expect(closeTab()).toBe(true);
    fireEvent.click(screen.getByTestId(`${base}-edit-cancel`));
    expect(closeTab()).toBe(false);

    fireEvent.click(screen.getByTestId(`${base}-edit`));
    type(`${base}-edit-form-${part}`, value);
    fireEvent.click(screen.getByTestId(`${base}-edit-save`));
    expect(closeTab()).toBe(false);
    await page.answer('refused');
    expect(closeTab()).toBe(true);
  });

  it('the values of a contract are work until they are saved', async () => {
    const block = {
      blockType: 'contract',
      content: {
        templateName: 'MSA', versionNumber: 1, sourceType: 'authored', renderedHtml: '<p>12 months</p>', fileUrl: null,
        authoring: {
          templateId: 'tpl-1', templateVersionId: 'ver-1', variableValues: { term: '12 months' }, declaredVariables: [{ name: 'term', kind: 'manual' }],
          latestPublishedVersionId: 'ver-1', latestPublishedVersionNumber: 1,
        },
      },
    };
    const page = await openDraft('quote', fetchMock, { detail: withBlocks(block), answer: 'waits' });
    expect(closeTab()).toBe(false);
    type('quote-block-contract-var-b-more-term', '24 months');
    expect(closeTab()).toBe(true);
    fireEvent.click(screen.getByTestId('quote-block-contract-save-b-more'));
    expect(closeTab()).toBe(false);
    await page.answer('refused');
    expect(closeTab()).toBe(true);
    fireEvent.click(screen.getByTestId('quote-block-contract-save-b-more'));
    await page.answer('ok');
    expect(closeTab()).toBe(false);
  });

  it('the allowance of a line for a set of devices is work until it is saved', async () => {
    const page = await openDraft('quote', fetchMock, {
      answer: 'waits',
      detail: withBlocks({ blockType: 'heading', content: { text: 'End', level: 2 } }, {
        recurrence: 'monthly', contractLineType: 'per_device_role', deviceRoles: ['server'], includedQuantity: '25.00', overageMode: 'bill', overageUnitPrice: '12.00',
      }),
    });
    const allowance = () => within(screen.getByTestId('quote-line-device-set-allowance-l-1'));
    expect(closeTab()).toBe(false);
    fireEvent.change(allowance().getByRole('spinbutton', { name: 'Included quantity' }), { target: { value: '30' } });
    expect(closeTab()).toBe(true);
    fireEvent.click(allowance().getByRole('button'));
    expect(closeTab()).toBe(false);
    await page.answer('refused');
    expect(closeTab()).toBe(true);
  });
});

describe('a choice that the server refused', () => {
  it('"No cost" on a line without a cost: marked, asked about, and sent again when the field is left', async () => {
    const detail = draftQuote();
    const page = await openDraft('quote', fetchMock, { answer: 'refused', detail: { ...detail, lines: [{ ...detail.lines[0], unitCost: null }] } });
    expect(closeTab()).toBe(false);
    fireEvent.click(screen.getByTestId('quote-line-nocost-l-1'));
    await settle();
    expect(field('quote-line-cost-l-1')).toHaveAccessibleDescription(/unsaved/i);
    expect(closeTab()).toBe(true);
    page.server.answer = 'ok';
    await leave('quote-line-cost-l-1');
    expect(page.sent()).toHaveLength(2);
    expect(page.sent()[1]).toContain('"unitCost":0');
    expect(closeTab()).toBe(false);
  });

  it.each([
    ['the cover page switched off', 'quote-cover-page-enabled'],
    ['the contents list switched on', 'quote-contents-enabled'],
  ])('%s: marked and asked about, until it is saved', async (_name, testId) => {
    const page = await openDraft('quote', fetchMock, { answer: 'waits' });
    fireEvent.click(screen.getByTestId(testId));
    expect(closeTab()).toBe(false);
    expect(screen.queryByTestId('quote-cover-page-unsaved')).toBeNull();
    await page.answer('refused');
    expect(screen.getByTestId('quote-cover-page-unsaved')).toBeInTheDocument();
    expect(closeTab()).toBe(true);
    fireEvent.click(screen.getByTestId(testId));
    await page.answer('ok');
    expect(screen.queryByTestId('quote-cover-page-unsaved')).toBeNull();
    expect(closeTab()).toBe(false);
  });

  it('a refused deposit percent stays in its field, and the totals keep the deposit that is stored', async () => {
    await openDraft('quote', fetchMock, { answer: 'refused' });
    const due = () => screen.getByTestId('deposit-due-figure').textContent;
    expect(due()).toContain('30.00');
    type('deposit-percent-input', '50');
    expect(due()).toContain('50.00');
    await leave('deposit-percent-input');
    expect(field('deposit-percent-input')).toHaveValue(50);
    expect(due()).toContain('30.00');
  });

  it('a deposit percent that is sent again through the kind of deposit is not unsaved meanwhile', async () => {
    const page = await openDraft('quote', fetchMock, { answer: 'refused', detail: draftQuote({ depositType: 'none', depositPercent: null }) });
    fireEvent.change(screen.getByTestId('quote-deposit-type'), { target: { value: 'percent' } });
    type('deposit-percent-input', '50');
    await leave('deposit-percent-input');
    expect(closeTab()).toBe(true);
    page.server.answer = 'waits';
    fireEvent.change(screen.getByTestId('quote-deposit-type'), { target: { value: 'none' } });
    await page.answer('ok');
    fireEvent.change(screen.getByTestId('quote-deposit-type'), { target: { value: 'percent' } });
    expect(closeTab()).toBe(false);
  });

  it('the allowance of a line that could not be removed is asked about', async () => {
    const detail = draftQuote();
    await openDraft('quote', fetchMock, {
      answer: 'refused',
      detail: { ...detail, lines: [{ ...detail.lines[0], recurrence: 'monthly', contractLineType: 'per_device_role', deviceRoles: ['server'], includedQuantity: '25.00', overageMode: 'flag', overageUnitPrice: null }] },
    });
    const box = () => within(screen.getByTestId('quote-line-device-set-allowance-l-1')).getByRole('checkbox');
    fireEvent.click(box());
    await settle();
    expect(box()).not.toBeChecked();
    expect(closeTab()).toBe(true);
  });
});

describe('a quote that leaves the page as something else than a draft', () => {
  const halfTyped = async () => {
    const page = await openDraft('quote', fetchMock);
    type('quote-ghost-name-b-items', 'Cable');
    expect(closeTab()).toBe(true);
    return page;
  };

  it('sent: a send that waits for its Undo leaves a draft and still asks, one that went out does not', async () => {
    const page = await halfTyped();
    const sendAt = new Date(Date.now() + 60_000).toISOString();
    page.server.detail = draftQuote({ sendScheduledAt: sendAt });
    const answer = fetchMock.getMockImplementation()!;
    let offline = false;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (!init?.method || init.method === 'GET') return offline ? Promise.reject(new Error('offline')) : answer(url, init);
      const data = init.method === 'DELETE' ? { canceled: true } : { sendScheduledAt: sendAt };
      return Promise.resolve({ ok: true, status: 200, statusText: '', json: async () => ({ data }) });
    });
    fireEvent.click(screen.getByTestId('quote-send'));
    fireEvent.change(await screen.findByTestId('quote-send-to'), { target: { value: 'buyer@example.com' } });
    fireEvent.click(screen.getByTestId('quote-send-confirm'));
    const now = await screen.findByTestId('quote-send-now');
    expect(closeTab()).toBe(true);

    offline = true;
    fireEvent.click(now);
    expect(await screen.findByTestId('quote-stale')).toBeInTheDocument();
    expect(page.sent().at(-1)).toMatch(/^POST \/quotes\/q-1\/send/);
    expect(closeTab()).toBe(false);
  });

  it('accepted for the customer: nothing is asked, also at the links of the notice about other contracts', async () => {
    await halfTyped();
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => (init?.method
      ? Promise.resolve({ ok: true, status: 200, statusText: '', json: async () => ({ data: { contractIds: ['c-2'], overlappingContracts: [{ id: 'c-1', name: 'Care', status: 'active' }] } }) })
      : Promise.reject(new Error('offline'))));
    const more = screen.queryByTestId('quote-actions-menu');
    if (more) fireEvent.click(more);
    fireEvent.click(screen.getByTestId('quote-accept-on-behalf'));
    fireEvent.change(await screen.findByTestId('accept-on-behalf-signer-name'), { target: { value: 'A Signer' } });
    fireEvent.change(screen.getByTestId('accept-on-behalf-reference'), { target: { value: 'PO 7' } });
    fireEvent.click(screen.getByTestId('accept-on-behalf-submit'));
    const other = await screen.findByTestId('quote-accept-overlap-existing-c-1');
    other.addEventListener('click', (e) => e.preventDefault());
    fireEvent.click(other);
    expect(confirm).not.toHaveBeenCalled();
    expect(closeTab()).toBe(false);
  });
});
