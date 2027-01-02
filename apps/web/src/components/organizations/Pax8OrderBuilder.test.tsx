import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Pax8ProvisioningForm } from './Pax8ProvisioningForm';
import {
  PAX8_BILLING_TERM_I18N_KEYS,
  PAX8_ORDER_ACTION_I18N_KEYS,
  PAX8_ORDER_STATUS_I18N_KEYS,
  PAX8_SUBMIT_STATE_I18N_KEYS,
  extractPax8PreflightErrors,
} from './pax8OrderUi';
import Pax8OrderBuilder from './Pax8OrderBuilder';
import type { Pax8OrderBundle } from '../../lib/api/pax8Orders';
import { addPax8OrderLine, getPax8Order, getProductDependencies, getProvisionDetails, listPax8Products, listPax8Subscriptions, preflightPax8Order, submitPax8Order } from '../../lib/api/pax8Orders';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { showToast } from '../shared/Toast';
import es419 from '../../locales/es-419/settings.json';
import { i18n, loadLocale } from '../../lib/i18n';

vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/api/pax8Orders', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api/pax8Orders')>();
  return {
    ...actual,
    preflightPax8Order: vi.fn(),
    submitPax8Order: vi.fn(),
    getProvisionDetails: vi.fn(),
    getProductDependencies: vi.fn(),
    listPax8Products: vi.fn(),
    addPax8OrderLine: vi.fn(),
    getPax8Order: vi.fn(),
    listPax8Subscriptions: vi.fn(),
  };
});

beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(listPax8Products).mockImplementation(async () => new Response(JSON.stringify({ data: [product], pagination: { total: 1 } })));
  await i18n.changeLanguage('en');
});

afterEach(async () => {
  await act(() => i18n.changeLanguage('en'));
});

const product = {
  pax8ProductId: 'prod-1', catalogItemId: 'cat-1', catalogName: 'Microsoft 365', catalogSku: null,
  catalogDescription: null, productName: 'Microsoft 365', vendorSkuId: null,
  billingFrequency: 'monthly', commitmentTermMonths: null,
};

function orderBundle({
  source = 'direct',
  status = 'draft',
  submitStates = ['pending'],
}: {
  source?: 'direct' | 'quote';
  status?: Pax8OrderBundle['order']['status'];
  submitStates?: Pax8OrderBundle['lines'][number]['submitState'][];
} = {}): Pax8OrderBundle {
  return {
    order: {
      id: '44444444-4444-4444-8444-444444444444', integrationId: 'integration-1',
      partnerId: 'partner-1', orgId: 'org-1', pax8CompanyId: 'company-1', status, source,
      sourceQuoteId: source === 'quote' ? 'quote-1' : null, pax8OrderId: null, error: null,
      submittedAt: null, createdAt: '2026-07-14T00:00:00Z', updatedAt: '2026-07-14T00:00:00Z',
    },
    lines: submitStates.map((submitState, index) => ({
      id: `line-${index + 1}`, orderId: '44444444-4444-4444-8444-444444444444',
      action: 'new_subscription', submitState, pax8ProductId: 'prod-1', catalogItemId: 'cat-1',
      billingTerm: 'Monthly', commitmentTermId: null, quantity: '1.00', provisioningDetails: [],
      targetSubscriptionId: null, resultSubscriptionId: null, contractLineId: `contract-${index + 1}`,
      sourceQuoteLineId: source === 'quote' ? `quote-line-${index + 1}` : null, error: null, sortOrder: index,
    })),
  };
}

describe('an order that came from a quote', () => {
  const signIn = (permissions: { resource: string; action: string }[]) =>
    useAuthStore.setState({ user: { id: 'u1', permissions } as never });
  const shown = (more: Partial<Pax8OrderBundle['order']> = {}) => {
    const bundle = orderBundle({ source: 'quote' });
    render(<Pax8OrderBuilder bundle={{ ...bundle, order: { ...bundle.order, ...more } }} products={[product]} onReload={vi.fn()} onBack={vi.fn()} />);
  };
  afterEach(() => useAuthStore.setState({ user: null }));

  it('names the quote and leads to it', () => {
    signIn([{ resource: 'quotes', action: 'read' }]);
    shown({ sourceQuoteNumber: 'Q-2027-0042' });
    expect(screen.getByRole('link', { name: 'Q-2027-0042' })).toHaveAttribute('href', '/billing/quotes/quote-1');
  });

  it('shows the number without a link to a person who may not read quotes', () => {
    signIn([]);
    shown({ sourceQuoteNumber: 'Q-2027-0042' });
    expect(screen.getByText('Q-2027-0042')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Q-2027-0042' })).toBeNull();
  });

  it('says only where it came from when the server gives no number', () => {
    signIn([{ resource: 'quotes', action: 'read' }]);
    shown();
    expect(screen.queryByRole('link')).toBeNull();
  });
});

describe('Pax8 provisioning details', () => {
  it('renders Single-Value fields with exactly the Pax8 possible values', () => {
    render(
      <Pax8ProvisioningForm
        fields={[{
          key: 'region',
          label: 'Region',
          description: null,
          valueType: 'Single-Value',
          possibleValues: ['US', 'CA'],
        }]}
        value={[]}
        onChange={vi.fn()}
      />,
    );

    const select = screen.getByTestId('pax8-provision-region') as HTMLSelectElement;
    expect([...select.options].map((option) => option.value)).toEqual(['US', 'CA']);
    expect(select.required).toBe(false);
  });

  it('clears an optional Single-Value field without adding a synthetic select option', async () => {
    const onChange = vi.fn();
    function Harness() {
      const [value, setValue] = useState<Array<{ key: string; values: string[] }>>([]);
      return <Pax8ProvisioningForm
        fields={[{ key: 'region', label: 'Region', description: null, valueType: 'Single-Value', possibleValues: ['US', 'CA'] }]}
        value={value}
        onChange={(next) => { setValue(next); onChange(next); }}
      />;
    }
    render(<Harness />);

    const select = screen.getByTestId('pax8-provision-region') as HTMLSelectElement;
    await userEvent.selectOptions(select, 'CA');
    expect([...select.options].map((option) => option.value)).toEqual(['US', 'CA']);
    await userEvent.click(screen.getByRole('button', { name: /clear region/i }));

    expect(onChange).toHaveBeenLastCalledWith([]);
    expect(select.value).toBe('');
    expect([...select.options].map((option) => option.value)).toEqual(['US', 'CA']);
  });

  it('keeps every field optional and supports an accessible native multiselect', async () => {
    const onChange = vi.fn();
    function Harness() {
      const [value, setValue] = useState<Array<{ key: string; values: string[] }>>([]);
      return <Pax8ProvisioningForm fields={[
        { key: 'alias', label: 'Alias', description: null, valueType: 'Input', possibleValues: [] },
        { key: 'features', label: 'Features', description: null, valueType: 'Multi-Value', possibleValues: ['A', 'B'] },
      ]} value={value} onChange={(next) => { setValue(next); onChange(next); }} />;
    }
    render(<Harness />);

    expect(screen.getByTestId('pax8-provision-alias')).not.toBeRequired();
    const multi = screen.getByTestId('pax8-provision-features') as HTMLSelectElement;
    expect(multi.multiple).toBe(true);
    expect(multi).not.toBeRequired();
    await userEvent.selectOptions(multi, ['A', 'B']);
    expect(onChange).toHaveBeenCalledWith(expect.arrayContaining([
      { key: 'features', values: ['A', 'B'] },
    ]));
  });
});

describe('Pax8 preflight errors', () => {
  it('preserves raw 422 details and assigns lineItemNumber messages inline', () => {
    const parsed = extractPax8PreflightErrors({
      details: [
        { lineItemNumber: 2, message: 'Tenant domain must be supplied.' },
        { message: 'Company billing contact is incomplete.' },
      ],
    });

    expect(parsed.byLine.get(2)).toEqual(['Tenant domain must be supplied.']);
    expect(parsed.order).toEqual(['Company billing contact is incomplete.']);
  });

  it('renders raw 422 messages against the line and never calls submit', async () => {
    vi.mocked(preflightPax8Order).mockResolvedValue(new Response(JSON.stringify({
      details: [{ lineItemNumber: 1, message: 'Tenant domain must be supplied.' }],
    }), { status: 422, headers: { 'content-type': 'application/json' } }));

    render(<Pax8OrderBuilder
      bundle={{
        order: {
          id: '44444444-4444-4444-8444-444444444444', integrationId: 'integration-1',
          partnerId: 'partner-1', orgId: 'org-1', pax8CompanyId: 'company-1',
          status: 'draft', source: 'quote', sourceQuoteId: 'quote-1', pax8OrderId: null,
          error: null, submittedAt: null, createdAt: '2026-07-14T00:00:00Z', updatedAt: '2026-07-14T00:00:00Z',
        },
        lines: [{
          id: 'line-1', orderId: '44444444-4444-4444-8444-444444444444', action: 'new_subscription', submitState: 'pending',
          pax8ProductId: 'prod-1', catalogItemId: 'cat-1', billingTerm: 'Monthly', commitmentTermId: null,
          quantity: '1.00', provisioningDetails: [], targetSubscriptionId: null, resultSubscriptionId: null,
          contractLineId: 'contract-line-1', sourceQuoteLineId: 'quote-line-1', error: null, sortOrder: 0,
        }],
      }}
      products={[{
        pax8ProductId: 'prod-1', catalogItemId: 'cat-1', catalogName: 'Microsoft 365', catalogSku: null,
        catalogDescription: null, productName: 'Microsoft 365', vendorSkuId: null,
        billingFrequency: 'monthly', commitmentTermMonths: null,
      }]}
      onReload={vi.fn()}
      onBack={vi.fn()}
    />);

    await userEvent.click(screen.getByTestId('pax8-submit'));
    expect(await screen.findByTestId('pax8-line-error-line-1')).toHaveTextContent('Tenant domain must be supplied.');
    expect(submitPax8Order).not.toHaveBeenCalled();
  });

  it('correlates a raw lineItemNumber 2 error to the second sorted line', async () => {
    vi.mocked(preflightPax8Order).mockResolvedValue(new Response(JSON.stringify({
      details: [{ lineItemNumber: 2, message: 'Second line needs a tenant domain.' }],
    }), { status: 422, headers: { 'content-type': 'application/json' } }));

    const line = (id: string, sortOrder: number) => ({
      id, orderId: '44444444-4444-4444-8444-444444444444', action: 'new_subscription' as const,
      submitState: 'pending' as const, pax8ProductId: 'prod-1', catalogItemId: 'cat-1', billingTerm: 'Monthly',
      commitmentTermId: null, quantity: '1.00', provisioningDetails: [], targetSubscriptionId: null,
      resultSubscriptionId: null, contractLineId: `contract-${id}`, sourceQuoteLineId: null,
      error: null, sortOrder,
    });
    render(<Pax8OrderBuilder
      bundle={{
        order: {
          id: '44444444-4444-4444-8444-444444444444', integrationId: 'integration-1',
          partnerId: 'partner-1', orgId: 'org-1', pax8CompanyId: 'company-1', status: 'draft',
          source: 'direct', sourceQuoteId: null, pax8OrderId: null, error: null, submittedAt: null,
          createdAt: '2026-07-14T00:00:00Z', updatedAt: '2026-07-14T00:00:00Z',
        },
        lines: [line('line-1', 0), line('line-2', 1)],
      }}
      products={[{
        pax8ProductId: 'prod-1', catalogItemId: 'cat-1', catalogName: 'Microsoft 365', catalogSku: null,
        catalogDescription: null, productName: 'Microsoft 365', vendorSkuId: null,
        billingFrequency: 'monthly', commitmentTermMonths: null,
      }]}
      onReload={vi.fn()}
      onBack={vi.fn()}
    />);

    await userEvent.click(screen.getByTestId('pax8-submit'));
    expect(await screen.findByTestId('pax8-line-error-line-2')).toHaveTextContent('Second line needs a tenant domain.');
    expect(screen.queryByTestId('pax8-line-error-line-1')).not.toBeInTheDocument();
    expect(submitPax8Order).not.toHaveBeenCalled();
  });
});

describe('Pax8 order mutation affordances', () => {
  it('keeps accepted-quote lines immutable while allowing provisioning edits', async () => {
    vi.mocked(getProvisionDetails).mockResolvedValue(new Response(JSON.stringify({ data: [] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    vi.mocked(getProductDependencies).mockResolvedValue(new Response(JSON.stringify({ data: { commitments: [] } }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    render(<Pax8OrderBuilder bundle={orderBundle({ source: 'quote' })} products={[product]} onReload={vi.fn()} onBack={vi.fn()} />);

    expect(screen.queryByTestId('pax8-product-picker')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /remove line/i })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /edit details/i }));
    expect(await screen.findByTestId('pax8-staged-line-editor')).toBeInTheDocument();
  });

  it('keeps add and remove controls for mutable direct orders', () => {
    render(<Pax8OrderBuilder bundle={orderBundle()} products={[product]} onReload={vi.fn()} onBack={vi.fn()} />);

    expect(screen.getByTestId('pax8-product-picker')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /remove line/i })).toBeEnabled();
  });

  it.each([
    ['a partially-failed parent with a needs-reconcile line', 'partially_failed', ['needs_reconcile']],
    ['a submitting parent with an in-flight line', 'submitting', ['in_flight']],
    ['a submitting order whose lines are all pending', 'submitting', ['pending', 'pending']],
  ] as const)('offers recovery for %s', (_label, status, submitStates) => {
    render(<Pax8OrderBuilder bundle={orderBundle({ status, submitStates: [...submitStates] })} products={[product]} onReload={vi.fn()} onBack={vi.fn()} />);

    expect(screen.getByTestId('pax8-reconcile')).toBeEnabled();
    expect(screen.queryByTestId('pax8-submit')).not.toBeInTheDocument();
  });

  it.each([
    ['draft', ['in_flight']],
    ['awaiting_details', ['needs_reconcile']],
    ['ready', ['needs_reconcile']],
    ['partially_failed', ['in_flight']],
    ['partially_failed', ['failed']],
    ['submitting', ['needs_reconcile']],
  ] as const)('does not offer recovery for malformed %s parent state', (status, submitStates) => {
    render(<Pax8OrderBuilder bundle={orderBundle({ status, submitStates: [...submitStates] })} products={[product]} onReload={vi.fn()} onBack={vi.fn()} />);

    expect(screen.queryByTestId('pax8-reconcile')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pax8-submit')).not.toBeInTheDocument();
  });

  it('allows a safely reset ready order to be resubmitted without reopening authoring', () => {
    render(<Pax8OrderBuilder bundle={orderBundle({ status: 'ready', submitStates: ['pending'] })} products={[product]} onReload={vi.fn()} onBack={vi.fn()} />);

    expect(screen.getByTestId('pax8-submit')).toBeEnabled();
    expect(screen.queryByTestId('pax8-product-picker')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /remove line/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /edit details/i })).not.toBeInTheDocument();
  });

  it('uses a WCAG-AA dark recovery treatment with visible hover and focus states', () => {
    render(<Pax8OrderBuilder bundle={orderBundle({ status: 'submitting', submitStates: ['in_flight'] })} products={[product]} onReload={vi.fn()} onBack={vi.fn()} />);

    expect(screen.getByTestId('pax8-reconcile')).toHaveClass(
      'bg-amber-800', 'text-white', 'hover:bg-amber-900', 'focus-visible:ring-2',
    );
  });

  it('does not offer false recovery for submitting orders with a completed line', () => {
    render(<Pax8OrderBuilder bundle={orderBundle({ status: 'submitting', submitStates: ['pending', 'succeeded'] })} products={[product]} onReload={vi.fn()} onBack={vi.fn()} />);

    expect(screen.queryByTestId('pax8-reconcile')).not.toBeInTheDocument();
    expect(screen.queryByTestId('pax8-submit')).not.toBeInTheDocument();
  });
});

describe('the question before an order is placed', () => {
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const checked = { ok: true, sentToPax8: true };
  const mixed = (): Pax8OrderBundle => {
    const bundle = orderBundle({ submitStates: ['pending', 'pending', 'pending'] });
    const [first, second, third] = bundle.lines;
    return { ...bundle, lines: [
      { ...first!, quantity: '12.00' },
      // As the server stores a change: the subscription, and no product.
      { ...second!, action: 'change_quantity', pax8ProductId: null, billingTerm: null, targetSubscriptionId: 'sub-2', quantity: '5.00' },
      { ...third!, action: 'cancel', pax8ProductId: null, billingTerm: null, targetSubscriptionId: 'sub-3', quantity: null },
    ] as Pax8OrderBundle['lines'] };
  };
  const show = (bundle = orderBundle(), onReload = vi.fn().mockResolvedValue(undefined)) => {
    vi.mocked(getPax8Order).mockImplementation(async () => answer({ data: bundle }));
    const view = render(<Pax8OrderBuilder bundle={bundle} products={[product]} onReload={onReload} onBack={vi.fn()} />);
    return { ...view, onReload };
  };
  const withCancellation = (): Pax8OrderBundle => {
    const bundle = orderBundle({ submitStates: ['pending', 'pending'] });
    return { ...bundle, lines: [bundle.lines[0]!, { ...bundle.lines[1]!, action: 'cancel', pax8ProductId: null, targetSubscriptionId: 'sub-3' }] };
  };

  const ask = async () => {
    await userEvent.click(screen.getByTestId('pax8-submit'));
    return screen.findByTestId('pax8-submit-dialog');
  };

  beforeEach(() => {
    vi.mocked(preflightPax8Order).mockImplementation(async () => answer(checked));
    vi.mocked(submitPax8Order).mockImplementation(async () => answer({ status: 'completed', lines: [] }));
    vi.mocked(listPax8Subscriptions).mockImplementation(async (_orgId, { page }) => answer({
      data: page === 1
        ? [{ id: 's-2', pax8SubscriptionId: 'sub-2', productName: 'Backup seats', unitCost: '3.50', currencyCode: 'USD' }]
        : [{ id: 's-3', pax8SubscriptionId: 'sub-3', productName: 'Mail archive', unitCost: null, currencyCode: null }],
      pagination: { page, limit: 100, total: 101 },
    }));
    useOrgStore.setState({ organizations: [{ id: 'org-1', name: 'Example Dental' }] as never });
  });
  afterEach(() => useOrgStore.setState({ organizations: [] }));

  it('checks first, then names the customer, every product and its number, and places nothing by itself', async () => {
    show(mixed());
    const dialog = await ask();
    expect(preflightPax8Order).toHaveBeenCalledTimes(1);
    expect(submitPax8Order).not.toHaveBeenCalled();
    expect(dialog).toHaveTextContent('Example Dental');
    const rows = within(screen.getByTestId('pax8-submit-lines')).getAllByRole('listitem');
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringMatching(/Microsoft 365.*New subscription.*Monthly.*12/),
      expect.stringMatching(/Backup seats.*Change quantity.*5.*\$3\.50/),
      expect.stringMatching(/Mail archive.*Cancel subscription$/),
    ]);
    // No total is known, and the question says so instead of leaving it out.
    expect(dialog).toHaveTextContent('This page does not know what the whole order costs.');
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(submitPax8Order).not.toHaveBeenCalled();
  });

  it('says what Pax8 did not check', async () => {
    vi.mocked(preflightPax8Order).mockImplementation(async () => answer({ ok: true, sentToPax8: false, reason: 'NO_NEW_SUBSCRIPTIONS' }));
    const bundle = mixed();
    show({ ...bundle, lines: bundle.lines.slice(1) });
    await ask();
    expect(screen.getByTestId('pax8-submit-check')).toHaveTextContent('Pax8 checks only new subscriptions before an order. Changed quantities and cancellations were not checked.');
  });

  it('says that the check passed when all of it was checked', async () => {
    show();
    await ask();
    expect(screen.getByTestId('pax8-submit-check')).toHaveTextContent('Pax8 checked the new subscriptions and found no errors.');
  });

  it('shows a billing term it has no word for as it came', async () => {
    const bundle = orderBundle();
    show({ ...bundle, lines: [{ ...bundle.lines[0]!, billingTerm: 'Biennial' }] });
    await ask();
    expect(screen.getByTestId('pax8-submit-lines')).toHaveTextContent('New subscription · Biennial · Quantity: 1');
  });

  // The check itself writes the mapped company into an order that had none.
  it('asks about an order whose company the check filled in, and places it', async () => {
    const bundle = orderBundle({ source: 'quote', status: 'ready' });
    const unmapped = { ...bundle, order: { ...bundle.order, pax8CompanyId: null } };
    show(unmapped);
    vi.mocked(getPax8Order).mockImplementation(async () => answer({ data: bundle }));
    await ask();
    expect(showToast).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('pax8-submit-confirm'));
    await waitFor(() => expect(submitPax8Order).toHaveBeenCalledTimes(1));
  });

  it('places nothing when the company changed while the question stood open', async () => {
    const { onReload } = show();
    await ask();
    const bundle = orderBundle();
    vi.mocked(getPax8Order).mockImplementation(async () => answer({ data: { ...bundle, order: { ...bundle.order, pax8CompanyId: 'company-2' } } }));
    fireEvent.click(screen.getByTestId('pax8-submit-confirm'));
    await waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));
    expect(submitPax8Order).not.toHaveBeenCalled();
  });

  it('places nothing when the day of a cancellation changed while the question stood open', async () => {
    const bundle = withCancellation();
    show(bundle);
    await ask();
    const [first, second] = bundle.lines;
    vi.mocked(getPax8Order).mockImplementation(async () => answer({ data: { ...bundle, lines: [first!, { ...second!, cancelDate: '2027-02-01' }] } }));
    fireEvent.click(screen.getByTestId('pax8-submit-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: expect.stringMatching(/order has changed since/) }));
    expect(submitPax8Order).not.toHaveBeenCalled();
  });

  describe('the commitment term and the old number', () => {
    const committed = (ids: (string | null)[]): Pax8OrderBundle => {
      const bundle = orderBundle({ submitStates: ids.map(() => 'pending' as const) });
      return { ...bundle, lines: bundle.lines.map((line, index) => ({ ...line, commitmentTermId: ids[index]! })) };
    };

    it('names the commitment term of a new subscription, and reads each product once', async () => {
      vi.mocked(getProductDependencies).mockImplementation(async () => answer({ data: { commitments: [{ id: 'commit-1', term: '1-Year' }, { id: 'commit-3', term: '3-Year' }] } }));
      show(committed(['commit-3', 'commit-1', null]));
      await ask();
      const rows = within(screen.getByTestId('pax8-submit-lines')).getAllByRole('listitem');
      expect(rows[0]).toHaveTextContent('Monthly · Commitment: 3-Year · Quantity: 1');
      expect(rows[1]).toHaveTextContent('Monthly · Commitment: 1-Year · Quantity: 1');
      expect(rows[2]).not.toHaveTextContent('Commitment');
      expect(getProductDependencies).toHaveBeenCalledTimes(1);
    });

    it('shows the ID of a commitment term whose name cannot be read, and still asks', async () => {
      vi.mocked(getProductDependencies).mockImplementation(async () => answer({ error: 'x' }, 502));
      show(committed(['commit-3']));
      await ask();
      expect(screen.getByTestId('pax8-submit-lines')).toHaveTextContent('Commitment: commit-3');
    });

    const withQuantities = (quantities: object) => vi.mocked(listPax8Subscriptions).mockImplementation(async () => answer({
      data: [{ id: 's-2', pax8SubscriptionId: 'sub-2', productName: 'Backup seats', ...quantities }],
      pagination: { page: 1, limit: 100, total: 1 },
    }));
    const changed = () => { const bundle = mixed(); return { ...bundle, lines: [bundle.lines[1]!] }; };

    it.each([
      ['the one at Pax8', { quantity: '8.00', quantityKnown: true, breezeQuantity: '7.00' }, 'Quantity: 5 (before: 8)'],
      ['the one in Breeze when Pax8 sent none', { quantity: '0.00', quantityKnown: false, breezeQuantity: '7.00' }, 'Quantity: 5 (before: 7)'],
      ['none when none is known', { quantity: '0.00', quantityKnown: false, breezeQuantity: null }, 'Quantity: 5'],
    ])('shows the old number beside the new one: %s', async (_name, quantities, text) => {
      withQuantities(quantities);
      show(changed());
      await ask();
      expect(screen.getByTestId('pax8-submit-lines').textContent).toMatch(new RegExp(`${text.replace(/[()]/g, '\\$&')}$`));
    });
  });

  it('places one order for two clicks', async () => {
    let done: (res: Response) => void = () => {};
    vi.mocked(submitPax8Order).mockImplementation(() => new Promise((resolve) => { done = resolve; }));
    const { onReload } = show();
    await ask();
    const confirm = screen.getByTestId('pax8-submit-confirm');
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(submitPax8Order).toHaveBeenCalled());
    fireEvent.click(confirm);
    await act(async () => { done(answer({ status: 'completed', lines: [] })); });
    await waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));
    expect(submitPax8Order).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('pax8-submit-dialog')).toBeNull();
  });

  it('asks once for two clicks on the button', async () => {
    show();
    const button = screen.getByTestId('pax8-submit');
    fireEvent.click(button);
    fireEvent.click(button);
    await screen.findByTestId('pax8-submit-dialog');
    expect(preflightPax8Order).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the connection is lost', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a gateway answers', () => Promise.resolve(new Response('<html>', { status: 504 }))],
    ['the server breaks off', () => Promise.resolve(answer({ error: 'Internal Server Error' }, 500))],
  ])('says that the result is not known when %s, and reads the order again', async (_name, submit) => {
    vi.mocked(submitPax8Order).mockImplementation(submit);
    const { onReload } = show();
    await ask();
    fireEvent.click(screen.getByTestId('pax8-submit-confirm'));
    await waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: expect.stringMatching(/not known whether Pax8 took this order.*orders/) });
    expect(screen.queryByTestId('pax8-submit-dialog')).toBeNull();
  });

  // The server also answers 409 after Pax8 took the order, when it could not write that down.
  it('does not call a conflict failed: it says what the server said and where to look', async () => {
    vi.mocked(submitPax8Order).mockImplementation(async () => answer({ error: 'The order result could not be recorded.' }, 409));
    const { onReload } = show();
    await ask();
    fireEvent.click(screen.getByTestId('pax8-submit-confirm'));
    await waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: expect.stringMatching(/^The order result could not be recorded\. It is not known whether Pax8 took this order/) });
  });

  it.each([
    ['PAX8_NOT_CONNECTED', 'Pax8 is not connected. Connect it under Integrations first. Nothing was ordered.'],
    ['RESTAGE_REQUIRED', 'A quantity change no longer fits the contract in Breeze. Remove it from the order and stage it again. Nothing was ordered.'],
    ['CONTRACT_LINE_CHANGED', 'A subscription in this order is linked to another contract line now. Remove it from the order and stage it again. Nothing was ordered.'],
    ['CONTRACT_LINE_MISSING', 'The contract line of an item in this order no longer exists. Nothing was ordered.'],
    ['BASELINE_NOT_CAPTURED', 'The contract quantity could not be noted before the order. Try again. Nothing was ordered.'],
  ])('says that nothing was ordered when the code %s proves it', async (code, message) => {
    vi.mocked(submitPax8Order).mockImplementation(async () => answer({ error: 'x', code }, 409));
    const { onReload } = show();
    await ask();
    fireEvent.click(screen.getByTestId('pax8-submit-confirm'));
    await waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith({ type: 'error', message });
  });

  it.each([
    ['SUBMIT_RUNNING', /^Another submit of this order is running or did not finish\. It is not known whether/],
    ['NOT_PENDING', /^From the server\. It is not known whether/],
    ['CLAIM_LOST', /^From the server\. It is not known whether/],
    ['A_LATER_CODE', /^From the server\. It is not known whether/],
  ])('keeps "not known" for the code %s', async (code, message) => {
    vi.mocked(submitPax8Order).mockImplementation(async () => answer({ error: 'From the server.', code }, 409));
    show();
    await ask();
    fireEvent.click(screen.getByTestId('pax8-submit-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: expect.stringMatching(message) }));
  });

  it('keeps the reasons on the page when the server refuses the order itself', async () => {
    vi.mocked(submitPax8Order).mockImplementation(async () => answer({ error: 'Map this organization to a Pax8 company before ordering.' }, 422));
    const { onReload } = show();
    await ask();
    fireEvent.click(screen.getByTestId('pax8-submit-confirm'));
    expect(await screen.findByTestId('pax8-order-errors')).toHaveTextContent('Map this organization to a Pax8 company');
    expect(onReload).not.toHaveBeenCalled();
    expect(screen.queryByTestId('pax8-submit-dialog')).toBeNull();
  });

  it('asks nothing about an order that somebody else changed meanwhile, and reads it again', async () => {
    const { onReload } = show();
    vi.mocked(getPax8Order).mockImplementation(async () => answer({ data: withCancellation() }));
    await userEvent.click(screen.getByTestId('pax8-submit'));
    await waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));
    expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: expect.stringMatching(/order has changed since/) });
    expect(screen.queryByTestId('pax8-submit-dialog')).toBeNull();
  });

  it('places nothing when the order changed while the question stood open', async () => {
    const { onReload } = show();
    await ask();
    vi.mocked(getPax8Order).mockImplementation(async () => answer({ data: withCancellation() }));
    fireEvent.click(screen.getByTestId('pax8-submit-confirm'));
    await waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));
    expect(submitPax8Order).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: expect.stringMatching(/order has changed since/) });
  });

  it.each([['submitting', 'in_flight'], ['completed', 'submitted']] as const)('does not say that nothing was ordered when somebody else placed it meanwhile (%s)', async (status, submitState) => {
    const { onReload } = show();
    await ask();
    const bundle = orderBundle();
    vi.mocked(getPax8Order).mockImplementation(async () => answer({
      data: { ...bundle, order: { ...bundle.order, status }, lines: bundle.lines.map((line) => ({ ...line, submitState })) },
    }));
    fireEvent.click(screen.getByTestId('pax8-submit-confirm'));
    await waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));
    expect(submitPax8Order).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: expect.stringMatching(/not known|unknown/i) });
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/Nothing was ordered/) }));
  });

  it('places nothing when the order cannot be read before it is placed', async () => {
    show();
    await ask();
    vi.mocked(getPax8Order).mockImplementation(async () => answer({ error: 'x' }, 500));
    fireEvent.click(screen.getByTestId('pax8-submit-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringMatching(/Nothing was ordered/) })));
    expect(submitPax8Order).not.toHaveBeenCalled();
    expect(screen.getByTestId('pax8-submit-dialog')).toBeInTheDocument();
  });

  describe('the lines of the draft itself', () => {
    const cell = (line: number) => within(screen.getByTestId(`pax8-order-line-line-${line}`)).getAllByRole('cell')[0]!;

    it('name the product of a subscription that is changed or cancelled, read once', async () => {
      const bundle = mixed();
      const view = show(bundle);
      await waitFor(() => expect(cell(3)).toHaveTextContent('Mail archive'));
      expect(cell(2)).toHaveTextContent('Backup seats');
      expect(cell(1)).toHaveTextContent('Microsoft 365');
      // The order read again, with the same subscriptions.
      view.rerender(<Pax8OrderBuilder bundle={{ ...bundle }} products={[product]} onReload={vi.fn()} onBack={vi.fn()} />);
      expect(cell(3)).toHaveTextContent('Mail archive');
      expect(listPax8Subscriptions).toHaveBeenCalledTimes(2); // its two pages
    });

    it.each([
      ['the read fails', () => answer({ error: 'x' }, 500)],
      ['the subscription has no name', () => answer({ data: [{ id: 's-3', pax8SubscriptionId: 'sub-3', productName: null }], pagination: { total: 1 } })],
    ])('keep the number when %s, and say nothing more', async (_why, response) => {
      vi.mocked(listPax8Subscriptions).mockImplementation(async () => response());
      show(mixed());
      await waitFor(() => expect(listPax8Subscriptions).toHaveBeenCalled());
      await act(async () => {});
      expect(cell(3)).toHaveTextContent(/^sub-3$/);
      expect(showToast).not.toHaveBeenCalled();
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('ask for nothing when the order only holds new subscriptions', async () => {
      show();
      await act(async () => {});
      expect(listPax8Subscriptions).not.toHaveBeenCalled();
    });

    it('take a name that arrives after another draft was opened for its own line only', async () => {
      let late: (res: Response) => void = () => {};
      vi.mocked(listPax8Subscriptions).mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
      const first = withCancellation();
      const view = show(first);
      const other = { order: { ...first.order, id: 'order-2' }, lines: [{ ...first.lines[1]!, id: 'line-9', targetSubscriptionId: 'sub-2' }] };
      view.rerender(<Pax8OrderBuilder bundle={other} products={[product]} onReload={vi.fn()} onBack={vi.fn()} />);
      await waitFor(() => expect(cell(9)).toHaveTextContent('Backup seats'));
      await act(async () => late(answer({ data: [{ id: 's-3', pax8SubscriptionId: 'sub-3', productName: 'Mail archive' }], pagination: { total: 1 } })));
      expect(cell(9)).toHaveTextContent('Backup seats');
    });
  });

  it('says so when it has only the ID of a subscription', async () => {
    vi.mocked(listPax8Subscriptions).mockImplementation(async () => answer({ error: 'x' }, 500));
    show(mixed());
    expect(await ask()).toHaveTextContent('A subscription whose name is not known is listed with its Pax8 ID.');
    expect(screen.getByTestId('pax8-submit-lines')).toHaveTextContent('sub-3');
  });

  it('keeps the button focusable while it checks, so that the focus returns to it', async () => {
    let done: (res: Response) => void = () => {};
    vi.mocked(preflightPax8Order).mockImplementation(() => new Promise((resolve) => { done = resolve; }));
    show();
    const button = screen.getByTestId('pax8-submit');
    await userEvent.click(button);
    expect(button).not.toBeDisabled();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    await act(async () => { done(answer(checked)); });
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(button).toHaveFocus());
  });

  it('closes the question when the order was read again meanwhile: what was checked is not what would be sent', async () => {
    const { rerender } = show();
    await ask();
    rerender(<Pax8OrderBuilder bundle={orderBundle({ submitStates: ['pending', 'pending'] })} products={[product]} onReload={vi.fn()} onBack={vi.fn()} />);
    expect(screen.queryByTestId('pax8-submit-dialog')).toBeNull();
  });

  it('asks nothing after a failed check', async () => {
    vi.mocked(preflightPax8Order).mockImplementation(async () => answer({ error: 'Pax8 is not connected' }, 409));
    show();
    await userEvent.click(screen.getByTestId('pax8-submit'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(screen.queryByTestId('pax8-submit-dialog')).toBeNull();
    expect(screen.getByTestId('pax8-submit')).toBeEnabled();
  });

  it('still asks, without a name, when the organization is not in the list', async () => {
    useOrgStore.setState({ organizations: [] });
    show();
    expect(await ask()).toHaveTextContent('for this organization');
  });
});

describe('Pax8 product choice on an order', () => {
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

  it('orders a product that only the search finds, and keeps its name while another search runs', async () => {
    const far = { ...product, pax8ProductId: 'prod-far', catalogItemId: 'cat-far', catalogName: 'Zeta Backup', catalogSku: 'ZB-1' };
    vi.mocked(listPax8Products).mockImplementation(async (query) => json(query?.search === 'zeta'
      ? { data: [far], pagination: { total: 1 } } : { data: [product], pagination: { total: 230 } }));
    vi.mocked(getProvisionDetails).mockImplementation(async () => json({ data: [] }));
    vi.mocked(getProductDependencies).mockImplementation(async () => json({ data: { commitments: [] } }));
    vi.mocked(addPax8OrderLine).mockImplementation(async () => json({ data: { id: 'line-9' } }));
    render(<Pax8OrderBuilder bundle={orderBundle({ submitStates: [] })} products={[]} onReload={vi.fn()} onBack={vi.fn()} />);

    await userEvent.click(screen.getByTestId('pax8-product-picker-trigger'));
    await userEvent.type(screen.getByTestId('pax8-product-picker-search'), 'zeta');
    await userEvent.click(await screen.findByTestId('pax8-product-picker-option-prod-far'));
    expect(screen.getByTestId('pax8-product-picker-trigger')).toHaveTextContent('Zeta Backup · ZB-1');

    // Opened again, the list is the first page once more: the choice is not on it.
    await userEvent.click(screen.getByTestId('pax8-product-picker-trigger'));
    await screen.findByTestId('pax8-product-picker-option-prod-1');
    expect(screen.getByTestId('pax8-product-picker-trigger')).toHaveTextContent('Zeta Backup · ZB-1');
    await userEvent.click(await screen.findByTestId('pax8-add-product'));
    expect(addPax8OrderLine).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      pax8ProductId: 'prod-far', catalogItemId: 'cat-far',
    }));
  });
});

describe('Pax8 wire-enum localization', () => {
  it('maps every wire value to a translated key without changing the request values', () => {
    expect(Object.keys(PAX8_ORDER_STATUS_I18N_KEYS)).toEqual([
      'draft', 'awaiting_details', 'ready', 'submitting', 'completed', 'partially_failed', 'failed', 'cancelled',
    ]);
    expect(Object.keys(PAX8_ORDER_ACTION_I18N_KEYS)).toEqual(['new_subscription', 'change_quantity', 'cancel']);
    expect(Object.keys(PAX8_SUBMIT_STATE_I18N_KEYS)).toEqual(['pending', 'in_flight', 'succeeded', 'failed', 'needs_reconcile']);
    expect(Object.keys(PAX8_BILLING_TERM_I18N_KEYS)).toEqual(['Monthly', 'Annual', '2-Year', '3-Year', 'One-Time', 'Trial', 'Activation']);

    const translated = es419.pax8.enums;
    expect(translated.orderStatus.awaitingDetails).toBe('Esperando detalles');
    expect(translated.lineAction.newSubscription).toBe('Nueva suscripción');
    expect(translated.submitState.inFlight).toBe('En curso');
    expect(translated.billingTerm.oneTime).toBe('Pago único');
    expect(PAX8_BILLING_TERM_I18N_KEYS['One-Time']).toBe('pax8.enums.billingTerm.oneTime');
  });

  it('renders localized labels while retaining exact Pax8 billing values', async () => {
    await loadLocale('es-419');
    await act(() => i18n.changeLanguage('es-419'));
    render(<Pax8OrderBuilder
      bundle={orderBundle({ status: 'awaiting_details', submitStates: ['in_flight'] })}
      products={[product]}
      onReload={vi.fn()}
      onBack={vi.fn()}
    />);

    expect(screen.getByText('Esperando detalles')).toBeInTheDocument();
    expect(screen.getByText('Nueva suscripción')).toBeInTheDocument();
    expect(screen.getByText('En curso')).toBeInTheDocument();
    const terms = screen.getByRole('combobox', { name: 'Plazo de facturación' }) as HTMLSelectElement;
    expect([...terms.options].map((option) => option.value)).toEqual([
      'Monthly', 'Annual', '2-Year', '3-Year', 'One-Time', 'Trial', 'Activation',
    ]);
    expect([...terms.options].map((option) => option.text)).toContain('Pago único');
  });
});
