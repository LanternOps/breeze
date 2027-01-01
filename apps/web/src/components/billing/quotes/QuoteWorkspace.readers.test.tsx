/** A draft quote for a person who may read quotes and not change them: no field, menu or handle that the server would refuse. */
import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../stores/auth', async (original) => ({ ...(await original<object>()), fetchWithAuth: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));

import QuoteWorkspace from './QuoteWorkspace';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;

const line = (id: string, over: Record<string, unknown> = {}) => ({
  id, quoteId: 'q-1', blockId: 'b-items', catalogItemId: null, name: 'Consulting', description: 'On site', quantity: '1.00',
  unitPrice: '100.00', unitCost: '40.00', taxable: true, customerVisible: true, recurrence: 'one_time', lineTotal: '100.00', sortOrder: 0, ...over,
});
const block = (id: string, blockType: string, content: Record<string, unknown>, sortOrder: number) => ({ id, quoteId: 'q-1', blockType, sortOrder, content });

/** One section of each kind, a cover page and a deposit: everything that the editor can draw. */
const draft = (over: Record<string, unknown> = {}, rest: Record<string, unknown> = {}) => ({
  quote: {
    id: 'q-1', quoteNumber: 'Q-2026-0001', partnerId: 'p-1', orgId: 'org-1', siteId: null, title: 'New laptops',
    status: 'draft', currencyCode: 'USD', issueDate: null, expiryDate: '2026-12-01', subtotal: '200.00',
    taxRate: null, taxTotal: '0.00', total: '200.00', oneTimeTotal: '200.00', monthlyRecurringTotal: '0.00',
    annualRecurringTotal: '0.00', depositType: 'percent', depositPercent: '30.00', billToName: null, introNotes: 'Hello', terms: 'Footer',
    termsAndConditions: 'Net 30', sellerSnapshot: null, acceptedAt: null, declinedAt: null,
    coverPage: { enabled: true, title: 'Proposal', showPreparedBy: true },
    convertedAt: null, convertedInvoiceId: null, sentAt: null, viewedAt: null,
    createdBy: null, createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z', ...over,
  },
  blocks: [
    block('b-head', 'heading', { text: 'Scope', level: 2 }, 0),
    block('b-rich', 'rich_text', { html: '<p>Work</p>' }, 1),
    block('b-items', 'line_items', { label: 'Hardware' }, 2),
    block('b-table', 'table', { columns: [{ label: 'A' }], rows: [{ cells: ['1'] }] }, 3),
    block('b-call', 'callout', { variant: 'info', html: '<p>Note</p>' }, 4),
  ],
  lines: [line('ql-1'), line('ql-2', { sortOrder: 1 }), line('ql-3', { blockId: null, sortOrder: 2 })],
  billTo: { name: 'Acme Dental' },
  ...rest,
});

const grant = (...permissions: string[]) =>
  useAuthStore.setState({
    user: { id: 'u1', permissions: permissions.map((p) => ({ resource: p.split(':')[0]!, action: p.split(':')[1]! })) } as never,
  });

async function open(detail = draft()) {
  window.history.replaceState(null, '', '/billing/quotes/q-1');
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/quotes/q-1') return json({ data: detail });
    if (url.startsWith('/catalog')) return json({ data: [] });
    return json({ data: {} });
  });
  render(<QuoteWorkspace id="q-1" />);
  await screen.findByTestId('quote-workspace-status');
}

/** What can take text, a choice or a drag right now. */
const editable = () =>
  [...screen.getByTestId('quote-workspace').querySelectorAll<HTMLElement>('input, textarea, select, [contenteditable="true"], [draggable="true"]')]
    .filter((el) => !(el as HTMLInputElement).disabled)
    .map((el) => el.dataset.testid ?? el.outerHTML.slice(0, 80));

beforeEach(() => {
  vi.clearAllMocks();
  // jsdom measures every width as 0, and the tab strip would fold its tabs away.
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(2000);
  localStorage.clear();
  useOrgStore.setState({ organizations: [] as never });
});

describe('a draft quote without the permission to change it', () => {
  beforeEach(() => grant('quotes:read'));

  it('shows the title as the heading, and no field for it', async () => {
    await open();
    expect(screen.getByRole('heading', { level: 1, name: 'New laptops' })).toBeVisible();
    expect(screen.getByRole('heading', { level: 1 })).not.toHaveClass('sr-only');
    expect(screen.queryByTestId('quote-title')).toBeNull();
  });

  it('shows the customer as text, and nothing to pick another one with', async () => {
    await open();
    expect(screen.getByTestId('quote-workspace-scope')).toHaveTextContent('Acme Dental');
    expect(screen.queryByTestId('quote-header-customer')).toBeNull();
    expect(screen.queryByTestId('quote-customer-trigger')).toBeNull();
  });

  it('prefers the name that stands on the quote over the one of the customer today', async () => {
    await open(draft({ billToName: 'Acme (on the quote)' }));
    expect(screen.getByTestId('quote-workspace-scope')).toHaveTextContent('Acme (on the quote)');
  });

  it('offers no field, choice or handle anywhere on the page', async () => {
    await open();
    expect(editable()).toEqual([]);
  });

  it('keeps the switch for cost and margin, which only changes what is shown', async () => {
    await open();
    expect(screen.getByTestId('quote-editor-toggle-internal')).toBeEnabled();
  });

  it('offers only buttons that read or fold', async () => {
    await open();
    const buttons = within(screen.getByTestId('quote-editor')).getAllByRole('button').map((b) => b.dataset.testid ?? '');
    const reads = /^quote-(block-collapse-|outline-item-|line-internal-toggle-|line-desc-clamp-)/;
    expect(buttons.filter((id) => !reads.test(id))).toEqual([]);
  });
});

it('with the permission the header holds the title field and the customer switcher, and names the customer once', async () => {
  grant('quotes:read', 'quotes:write');
  await open();
  expect(screen.getByTestId('quote-title')).toHaveValue('New laptops');
  expect(screen.getByTestId('quote-customer-trigger')).toBeEnabled();
  expect(screen.queryByTestId('quote-workspace-scope')).toBeNull();
});
