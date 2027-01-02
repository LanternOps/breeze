import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act, within } from '@testing-library/react';

const fetchWithAuth = vi.fn();
const authToken = vi.hoisted(() => ({ value: null as string | null }));
const grants = vi.hoisted(() => ({ value: [{ resource: 'catalog', action: 'read' }] as Array<{ resource: string; action: string }> | undefined }));
const tokenFor = (scope: string) => `h.${btoa(JSON.stringify({ scope }))}.s`;
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign(
    (sel: (s: unknown) => unknown) => sel({ user: { permissions: grants.value }, tokens: authToken.value ? { accessToken: authToken.value } : null }),
    { getState: () => ({ tokens: authToken.value ? { accessToken: authToken.value } : null }) },
  ),
}));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (...a: unknown[]) => showToast(...a) }));

import TicketPartsCard from './TicketPartsCard';
import { useOrgStore, type Organization } from '../../stores/orgStore';
import { secondLook } from '../../lib/outcomeCheck';

// The second look comes at once here; its wait has its own test (lib/outcomeCheck.test.ts).
secondLook.afterMs = 0;

const parts = [{ id: 'p-1', ticketId: 'tk-1', description: 'SSD 1TB', partNumber: null, vendor: null, quantity: '2.00', unitPrice: '99.00', costBasis: '60.00', isBillable: true, billingStatus: 'not_billed', notes: null, currencyCode: 'EUR' }];
const jsonRes = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => ({ data }) }) as Response;

/** The organizations, read again, say that the one of the ticket is billed in `code`. */
const organizationIn = (code: string) => {
  const answer = fetchWithAuth.getMockImplementation()!;
  fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => (url.startsWith('/orgs/organizations')
    ? Promise.resolve(jsonRes([{ id: 'org-1', name: 'Acme', currencyCode: code }])) : answer(url, init)));
};

beforeEach(() => {
  grants.value = [{ resource: 'catalog', action: 'read' }];
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string) =>
    url === '/tickets/tk-1/parts' ? jsonRes(parts) : jsonRes({}));
});

describe('TicketPartsCard', () => {
  it('lists parts with line totals and margin', async () => {
    render(<TicketPartsCard ticketId="tk-1" />);
    const row = await screen.findByTestId('ticket-part-p-1');
    expect(row.textContent).toContain('SSD 1TB');
    expect(row.textContent).toContain('2 × €99.00');
    expect(row.textContent).toContain('€198.00');
    expect(row.textContent).toContain('€78.00');
    expect(row.textContent).not.toContain('$');
  });

  it('formats each part in its own stamped currency', async () => {
    fetchWithAuth.mockImplementation(async (url: string) =>
      url === '/tickets/tk-1/parts'
        ? jsonRes([
            ...parts,
            { ...parts[0], id: 'p-2', description: 'Cable', quantity: '3.00', unitPrice: '1000.00', costBasis: null, currencyCode: 'JPY' },
          ])
        : jsonRes({}));
    render(<TicketPartsCard ticketId="tk-1" />);
    const jpy = await screen.findByTestId('ticket-part-p-2');
    expect(jpy.textContent).toContain('3 × ¥1,000');
    expect(jpy.textContent).toContain('¥3,000');
    expect(jpy.textContent).not.toContain('$');
    expect(screen.getByTestId('ticket-part-p-1').textContent).toContain('€198.00');
  });

  it('formats line total, unit price and margin in the currency each row carries', async () => {
    fetchWithAuth.mockImplementation(async (url: string) =>
      url === '/tickets/tk-1/parts' ? jsonRes(parts.map((p) => ({ ...p, currencyCode: 'GBP' }))) : jsonRes({}));
    render(<TicketPartsCard ticketId="tk-1" />);
    const row = await screen.findByTestId('ticket-part-p-1');
    expect(row.textContent).toContain('2 × £99.00');
    expect(row.textContent).toContain('£198.00');
    expect(row.textContent).toContain('£78.00');
  });

  it('writes the quantity as the price, in the language of the reader', async () => {
    localStorage.setItem('breeze.locale', 'de-DE');
    try {
      fetchWithAuth.mockImplementation(async () => jsonRes([{ ...parts[0], quantity: '1.50' }]));
      render(<TicketPartsCard ticketId="tk-1" />);
      expect(await screen.findByTestId('ticket-part-p-1')).toHaveTextContent('1,5 ×');
      fireEvent.click(screen.getByTestId('ticket-part-delete-p-1'));
      expect(await screen.findByTestId('ticket-part-delete-dialog')).toHaveTextContent(/1,5/);
    } finally { localStorage.removeItem('breeze.locale'); }
  });

  it('adds a part', async () => {
    render(<TicketPartsCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-parts-add-toggle'));
    fireEvent.change(screen.getByTestId('ticket-parts-form-description'), { target: { value: 'RAM 16GB' } });
    fireEvent.change(screen.getByTestId('ticket-parts-form-quantity'), { target: { value: '1' } });
    fireEvent.change(screen.getByTestId('ticket-parts-form-unit-price'), { target: { value: '45.50' } });
    fireEvent.click(screen.getByTestId('ticket-parts-form-submit'));
    await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find((args) => args[0] === '/tickets/tk-1/parts' && (args[1] as RequestInit)?.method === 'POST');
      expect(call).toBeTruthy();
      expect(JSON.parse((call![1] as RequestInit).body as string)).toMatchObject({ description: 'RAM 16GB', quantity: 1, unitPrice: 45.5 });
    });
  });

  it('says what is missing instead of doing nothing (F6)', async () => {
    render(<TicketPartsCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-parts-add-toggle'));
    expect(screen.queryByTestId('ticket-parts-form-description-problem')).toBeNull();
    fireEvent.click(screen.getByTestId('ticket-parts-form-submit'));
    expect(screen.getByTestId('ticket-parts-form-description-problem')).toHaveTextContent('Enter a description.');
    expect(screen.getByTestId('ticket-parts-form-quantity-problem')).toHaveTextContent('Enter a quantity above 0.');
    // An empty price is missing, not zero: a part without a price must not land on an invoice for nothing.
    expect(screen.getByTestId('ticket-parts-form-unit-price-problem')).toHaveTextContent('Enter a unit price of 0 or more.');
    fireEvent.change(screen.getByTestId('ticket-parts-form-cost-basis'), { target: { value: '-1' } });
    expect(screen.getByTestId('ticket-parts-form-cost-basis-problem')).toHaveTextContent('Enter a cost of 0 or more');
    expect(fetchWithAuth.mock.calls.some((a) => (a[1] as RequestInit)?.method === 'POST')).toBe(false);
  });

  it('two quick presses add one part; an explicit price of 0 is allowed', async () => {
    render(<TicketPartsCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-parts-add-toggle'));
    fireEvent.change(screen.getByTestId('ticket-parts-form-description'), { target: { value: 'Cable' } });
    fireEvent.change(screen.getByTestId('ticket-parts-form-quantity'), { target: { value: '1' } });
    fireEvent.change(screen.getByTestId('ticket-parts-form-unit-price'), { target: { value: '0' } });
    act(() => { const b = screen.getByTestId('ticket-parts-form-submit'); b.click(); b.click(); });
    await waitFor(() => expect(screen.queryByTestId('ticket-parts-form')).toBeNull());
    expect(fetchWithAuth.mock.calls.filter((a) => (a[1] as RequestInit)?.method === 'POST')).toHaveLength(1);
  });

  describe('no answer', () => {
    const cable = (over = {}) => ({ ...parts[0], id: 'p-9', description: 'Cable', quantity: '1.00', unitPrice: '5.00', costBasis: null, createdAt: new Date().toISOString(), ...over });
    let after: () => Promise<Response>;
    let sent: RequestInit[];
    let pressed: boolean;
    const reads = () => fetchWithAuth.mock.calls.filter((a) => a[0] === '/tickets/tk-1/parts' && !(a[1] as RequestInit)?.method).length;
    beforeEach(() => {
      showToast.mockReset();
      sent = []; pressed = false;
      after = async () => jsonRes(parts);
      fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
        if (init?.method) { pressed = true; sent.push(init); throw new TypeError('Failed to fetch'); }
        if (url === '/tickets/tk-1/parts') return pressed ? after() : jsonRes(parts);
        return jsonRes({});
      });
    });
    const add = async () => {
      const view = render(<TicketPartsCard ticketId="tk-1" />);
      await screen.findByTestId('ticket-part-p-1');
      fireEvent.click(screen.getByTestId('ticket-parts-add-toggle'));
      fireEvent.change(screen.getByTestId('ticket-parts-form-description'), { target: { value: 'Cable' } });
      fireEvent.change(screen.getByTestId('ticket-parts-form-quantity'), { target: { value: '1' } });
      fireEvent.change(screen.getByTestId('ticket-parts-form-unit-price'), { target: { value: '5' } });
      fireEvent.click(screen.getByTestId('ticket-parts-form-submit'));
      return view;
    };

    it('the part is on the ticket: added, the form closes and the list shows it', async () => {
      after = async () => jsonRes([...parts, cable()]);
      await add();
      screen.getByTestId('ticket-parts-form-submit').focus();
      await waitFor(() => expect(screen.queryByTestId('ticket-parts-form')).toBeNull());
      expect(screen.getByTestId('ticket-parts-add-toggle')).toHaveFocus();
      expect(showToast.mock.calls).toEqual([[{ type: 'success', message: 'Part added' }]]);
      expect(screen.getByTestId('ticket-part-p-9')).toBeInTheDocument();
      expect(sent).toHaveLength(1);
    });

    it.each([
      ['nothing new', []],
      ['another price', [cable({ unitPrice: '6.00' })]],
      ['the same part from before that this page had not read', [cable({ createdAt: '2026-01-01T00:00:00.000Z' })]],
    ])('the ticket has %s: it was not saved, said once; the form stays', async (_name, more) => {
      after = async () => jsonRes([...parts, ...more]);
      await add();
      await waitFor(() => expect(showToast).toHaveBeenCalled());
      expect(showToast.mock.calls).toEqual([[{ type: 'error', message: 'No answer came back. The list was read again, and this is not in it yet.' }]]);
      expect(screen.getByTestId('ticket-parts-form-description')).toHaveValue('Cable');
      await waitFor(() => expect(screen.getByTestId('ticket-parts-form-submit')).not.toHaveAttribute('aria-disabled', 'true'));
    });

    it.each([
      ['the new price: updated', '120.00', 'success'],
      ['the old price: not saved', '99.00', 'error'],
    ])('a change, and the part has %s', async (_name, unitPrice, type) => {
      after = async () => jsonRes([{ ...parts[0], unitPrice }]);
      render(<TicketPartsCard ticketId="tk-1" />);
      fireEvent.click(await screen.findByTestId('ticket-part-edit-p-1'));
      fireEvent.change(screen.getByTestId('ticket-parts-form-unit-price'), { target: { value: '120' } });
      fireEvent.click(screen.getByTestId('ticket-parts-form-submit'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type })));
      expect(showToast).toHaveBeenCalledTimes(1);
    });

    it('a change of the catalog link alone that was not saved is not called saved', async () => {
      const linked = { ...parts[0], catalogItemId: 'cat-1' };
      fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
        if (init?.method) throw new TypeError('Failed to fetch');
        return url === '/tickets/tk-1/parts' ? jsonRes([linked]) : jsonRes({});
      });
      render(<TicketPartsCard ticketId="tk-1" />);
      fireEvent.click(await screen.findByTestId('ticket-part-edit-p-1'));
      fireEvent.click(screen.getByTestId('ticket-parts-form-unlink'));
      fireEvent.click(screen.getByTestId('ticket-parts-form-submit'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
      expect(showToast).toHaveBeenCalledTimes(1);
    });

    it('the fields, the list and "Add part" wait meanwhile; the focus goes to Save, and back to the field', async () => {
      after = async () => { throw new TypeError('Failed to fetch'); };
      render(<TicketPartsCard ticketId="tk-1" />);
      await screen.findByTestId('ticket-part-p-1');
      fireEvent.click(screen.getByTestId('ticket-parts-add-toggle'));
      const field = (name: string) => screen.getByTestId(`ticket-parts-form-${name}`);
      fireEvent.change(field('description'), { target: { value: 'Cable' } });
      fireEvent.change(field('quantity'), { target: { value: '1' } });
      fireEvent.change(field('unit-price'), { target: { value: '5' } });
      field('unit-price').focus();
      fireEvent.click(field('submit'));
      await screen.findByTestId('ticket-parts-not-known');
      for (const name of ['description', 'quantity', 'unit-price', 'cost-basis', 'billable']) expect(field(name)).toBeDisabled();
      expect(field('submit')).toHaveFocus();
      expect(field('cancel')).toBeEnabled();
      // Another part would take the form from the one that is looked for.
      for (const id of ['ticket-part-edit-p-1', 'ticket-parts-add-toggle']) {
        expect(screen.getByTestId(id)).toHaveAttribute('aria-disabled', 'true');
        fireEvent.click(screen.getByTestId(id));
      }
      expect(field('description')).toHaveValue('Cable');
      after = async () => jsonRes(parts);
      fireEvent.click(await screen.findByTestId('ticket-parts-check-again'));
      await waitFor(() => expect(field('description')).toBeEnabled());
      expect(field('unit-price')).toHaveFocus();
    });

    it('while the parts cannot be read Save waits with the reason; Retry reads again', async () => {
      after = async () => { throw new TypeError('Failed to fetch'); };
      await add();
      expect(await screen.findByTestId('ticket-parts-not-known')).toHaveTextContent('not known whether this was saved');
      const button = screen.getByTestId('ticket-parts-form-submit');
      expect(button).toBeEnabled();
      expect(button).toHaveAttribute('aria-disabled', 'true');
      expect(button).toHaveAccessibleDescription(/not known whether this was saved/);
      fireEvent.click(button);
      expect(sent).toHaveLength(1);
      const before = reads();
      after = async () => jsonRes([...parts, cable()]);
      fireEvent.click(screen.getByTestId('ticket-parts-check-again'));
      await waitFor(() => expect(screen.queryByTestId('ticket-parts-form')).toBeNull());
      expect(reads()).toBe(before + 1);
    });

    it('Cancel ends the wait, and a new part can be added; the next ticket shows nothing of it', async () => {
      after = async () => { throw new TypeError('Failed to fetch'); };
      const view = await add();
      await screen.findByTestId('ticket-parts-not-known');
      fireEvent.click(screen.getByTestId('ticket-parts-form-cancel'));
      await act(async () => {});
      expect(showToast).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId('ticket-parts-add-toggle'));
      expect(screen.queryByTestId('ticket-parts-not-known')).toBeNull();
      expect(screen.getByTestId('ticket-parts-form-submit')).not.toHaveAttribute('aria-disabled', 'true');
      fireEvent.change(screen.getByTestId('ticket-parts-form-description'), { target: { value: 'Cable' } });
      fireEvent.change(screen.getByTestId('ticket-parts-form-quantity'), { target: { value: '1' } });
      fireEvent.change(screen.getByTestId('ticket-parts-form-unit-price'), { target: { value: '5' } });
      fireEvent.click(screen.getByTestId('ticket-parts-form-submit'));
      await screen.findByTestId('ticket-parts-not-known');
      view.rerender(<TicketPartsCard ticketId="tk-2" />);
      await waitFor(() => expect(showToast.mock.calls).toEqual([[{ type: 'warning', message: expect.stringContaining('not known whether this was saved') }]]));
      expect(screen.queryByTestId('ticket-parts-not-known')).toBeNull();
    });
  });

  it('requires confirmation before deleting — first Delete click does not call the API', async () => {
    render(<TicketPartsCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-part-delete-p-1'));
    // The question names the part; no DELETE request yet
    expect(await screen.findByTestId('ticket-part-delete-dialog')).toHaveTextContent(parts[0].description);
    expect(
      fetchWithAuth.mock.calls.some(
        (args) => args[0] === '/tickets/parts/p-1' && (args[1] as RequestInit)?.method === 'DELETE',
      ),
    ).toBe(false);
  });

  it('deletes a part via /tickets/parts/:id after confirming', async () => {
    render(<TicketPartsCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-part-delete-p-1'));
    fireEvent.click(await screen.findByTestId('ticket-part-delete-confirm'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/tickets/parts/p-1', expect.objectContaining({ method: 'DELETE' })));
  });

  it('a delete without an answer says that the result is not known and reads the parts again', async () => {
    let reads = 0;
    let deletes = 0;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') { deletes += 1; throw new TypeError('Failed to fetch'); }
      if (url === '/tickets/tk-1/parts') { reads += 1; return jsonRes(parts); }
      return jsonRes({});
    });
    render(<TicketPartsCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-part-delete-p-1'));
    const confirm = await screen.findByTestId('ticket-part-delete-confirm');
    act(() => { confirm.click(); confirm.click(); });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('not known') })));
    await waitFor(() => expect(reads).toBe(2));
    expect(deletes).toBe(1);
    expect(screen.getByTestId('ticket-part-p-1')).toBeInTheDocument();
  });

  it('cancel dismisses the confirm without deleting', async () => {
    render(<TicketPartsCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-part-delete-p-1'));
    await screen.findByTestId('ticket-part-delete-dialog');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('ticket-part-delete-dialog')).toBeNull());
    expect(
      fetchWithAuth.mock.calls.some(
        (args) => args[0] === '/tickets/parts/p-1' && (args[1] as RequestInit)?.method === 'DELETE',
      ),
    ).toBe(false);
    // Delete button is back
    expect(screen.getByTestId('ticket-part-delete-p-1')).toBeTruthy();
  });

  it('edits a part — preserves costBasis as number, omits sparse fields', async () => {
    render(<TicketPartsCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-part-edit-p-1'));
    fireEvent.change(screen.getByTestId('ticket-parts-form-description'), { target: { value: 'SSD 2TB' } });
    fireEvent.click(screen.getByTestId('ticket-parts-form-submit'));
    await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find(
        (args) => args[0] === '/tickets/parts/p-1' && (args[1] as RequestInit)?.method === 'PATCH',
      );
      expect(call).toBeTruthy();
      const body = JSON.parse((call![1] as RequestInit).body as string) as Record<string, unknown>;
      expect(body.costBasis).toBe(60);
      expect(Object.keys(body)).not.toContain('partNumber');
      expect(Object.keys(body)).not.toContain('vendor');
      expect(Object.keys(body)).not.toContain('notes');
    });
  });

  // Review #5 (#3776): a billed part may still have its description edited, but
  // the API 409s (PART_BILLED) when any locked field is PRESENT in the body.
  it('edits a billed part with a description-only PATCH body and disables the locked inputs', async () => {
    const billed = [{ ...parts[0], id: 'p-b', billingStatus: 'billed' }];
    fetchWithAuth.mockImplementation(async (url: string) => (url === '/tickets/tk-1/parts' ? jsonRes(billed) : jsonRes({})));
    render(<TicketPartsCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-part-edit-p-b'));
    for (const id of ['ticket-parts-form-quantity', 'ticket-parts-form-unit-price', 'ticket-parts-form-cost-basis', 'ticket-parts-form-billable']) {
      expect((screen.getByTestId(id) as HTMLInputElement).disabled).toBe(true);
    }
    fireEvent.change(screen.getByTestId('ticket-parts-form-description'), { target: { value: 'SSD 1TB (Samsung)' } });
    fireEvent.click(screen.getByTestId('ticket-parts-form-submit'));
    await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find(
        (args) => args[0] === '/tickets/parts/p-b' && (args[1] as RequestInit)?.method === 'PATCH',
      );
      expect(call).toBeTruthy();
      expect(JSON.parse((call![1] as RequestInit).body as string)).toEqual({ description: 'SSD 1TB (Samsung)' });
    });
  });

  // BQ-7: a PATCH 404 means the part was deleted underneath the tech. Saving
  // must not leave a ghost row stuck in edit mode — exit edit mode and
  // refetch so the row disappears from the list.
  it('exits edit mode and refetches when saving a 404d (deleted) part', async () => {
    let listCalls = 0;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/tickets/parts/p-1' && init?.method === 'PATCH') {
        return { ok: false, status: 404, json: async () => ({ error: 'not found' }) } as Response;
      }
      if (url === '/tickets/tk-1/parts') {
        listCalls += 1;
        return jsonRes(listCalls === 1 ? parts : []);
      }
      return jsonRes({});
    });
    render(<TicketPartsCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-part-edit-p-1'));
    fireEvent.change(screen.getByTestId('ticket-parts-form-description'), { target: { value: 'SSD 2TB' } });
    fireEvent.click(screen.getByTestId('ticket-parts-form-submit'));
    await waitFor(() => expect(screen.queryByTestId('ticket-parts-form')).toBeNull());
    await waitFor(() => expect(listCalls).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(screen.queryByTestId('ticket-part-p-1')).toBeNull());
  });

  // BQ-7: same pattern for delete — a 404 (already gone) must not leave the
  // confirm affordance stuck on a ghost row.
  it('exits confirm mode and refetches when deleting a 404d (already-deleted) part', async () => {
    let listCalls = 0;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/tickets/parts/p-1' && init?.method === 'DELETE') {
        return { ok: false, status: 404, json: async () => ({ error: 'not found' }) } as Response;
      }
      if (url === '/tickets/tk-1/parts') {
        listCalls += 1;
        return jsonRes(listCalls === 1 ? parts : []);
      }
      return jsonRes({});
    });
    render(<TicketPartsCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-part-delete-p-1'));
    fireEvent.click(await screen.findByTestId('ticket-part-delete-confirm'));
    await waitFor(() => expect(screen.queryByTestId('ticket-part-delete-dialog')).toBeNull());
    await waitFor(() => expect(listCalls).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(screen.queryByTestId('ticket-part-p-1')).toBeNull());
  });

  it('adds a part from the catalog — prefills fields and links catalogItemId (#1368)', async () => {
    const catItem = {
      id: 'cat-1', partnerId: 'p1', itemType: 'hardware', name: 'NVMe 1TB', sku: 'NV-1', description: null,
      // The prefill must come from the price book row in the org currency.
      billingType: 'one_time', costBasis: '90.00', costCurrency: 'USD', markupPercent: null, unitOfMeasure: 'each',
      taxable: false, taxCategory: null, isBundle: false, isActive: true, createdAt: '', updatedAt: '',
      prices: [{ currencyCode: 'USD', unitPrice: '150.00' }],
    };
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url === '/tickets/tk-1/parts') return jsonRes(parts);
      if (url.startsWith('/catalog')) return jsonRes([catItem]);
      return jsonRes({});
    });

    organizationIn('USD');
    render(<TicketPartsCard ticketId="tk-1" orgId="org-1" currencyCode="USD" />);
    fireEvent.click(await screen.findByTestId('ticket-parts-add-toggle'));

    fireEvent.change(await screen.findByTestId('ticket-parts-catalog-picker-input'), { target: { value: 'NVMe' } });
    fireEvent.click(await screen.findByTestId('ticket-parts-catalog-picker-option-cat-1'));

    expect(screen.getByTestId('ticket-parts-form-description')).toHaveValue('NVMe 1TB');
    expect(screen.getByTestId('ticket-parts-form-unit-price')).toHaveValue(150);
    expect(screen.getByTestId('ticket-parts-form-cost-basis')).toHaveValue(90);
    expect(screen.getByTestId('ticket-parts-form-linked')).toHaveTextContent('NVMe 1TB');

    fireEvent.change(screen.getByTestId('ticket-parts-form-quantity'), { target: { value: '1' } });
    fireEvent.click(screen.getByTestId('ticket-parts-form-submit'));
    await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find(
        (args) => args[0] === '/tickets/tk-1/parts' && (args[1] as RequestInit)?.method === 'POST',
      );
      expect(call).toBeTruthy();
      expect(JSON.parse((call![1] as RequestInit).body as string)).toMatchObject({
        description: 'NVMe 1TB', unitPrice: 150, catalogItemId: 'cat-1',
      });
    });
  });

  it('links a catalog item that only the search finds, beyond the loaded ones', async () => {
    const catItem = (id: string, name: string) => ({
      id, partnerId: 'p', itemType: 'hardware', name, sku: null, description: null, isBundle: false, isActive: true,
      costBasis: null, costCurrency: null, prices: [{ currencyCode: 'USD', unitPrice: '80.00' }],
    });
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith('/catalog')) return jsonRes(url.includes('search=') ? [catItem('cat-900', 'Zebra scanner')] : [catItem('cat-1', 'NVMe 1TB')]);
      return url === '/tickets/tk-1/parts' ? jsonRes(parts) : jsonRes({});
    });
    organizationIn('USD');
    render(<TicketPartsCard ticketId="tk-1" orgId="org-1" currencyCode="USD" />);
    fireEvent.click(await screen.findByTestId('ticket-parts-add-toggle'));
    fireEvent.change(await screen.findByTestId('ticket-parts-catalog-picker-input'), { target: { value: 'Zebra' } });
    fireEvent.click(await screen.findByTestId('ticket-parts-catalog-picker-option-cat-900'));
    expect(await screen.findByTestId('ticket-parts-form-linked')).toHaveTextContent('Zebra scanner');
    expect(screen.getByTestId('ticket-parts-form-unit-price')).toHaveValue(80);
  });

  it('says that the catalog could not be read, and reads it again on Retry', async () => {
    let failing = true;
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.startsWith('/catalog')) return failing ? jsonRes(null, 500) : jsonRes([{ id: 'cat-1', name: 'NVMe', isActive: true, isBundle: false, prices: [] }]);
      return url === '/tickets/tk-1/parts' ? jsonRes(parts) : jsonRes({});
    });
    render(<TicketPartsCard ticketId="tk-1" orgId="org-1" currencyCode="USD" />);
    fireEvent.click(await screen.findByTestId('ticket-parts-add-toggle'));
    const error = await screen.findByTestId('ticket-parts-catalog-error');
    failing = false;
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('ticket-parts-catalog-picker-input')).toBeInTheDocument();
  });

  it('shows a stored link beyond the loaded items by name, and can remove it', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => {
      // The price book comes beside the item, not in it.
      if (url === '/catalog/cat-900') return jsonRes({ item: { id: 'cat-900', name: 'Zebra scanner' }, prices: [{ currencyCode: 'EUR', unitPrice: '80.00' }] });
      if (url.startsWith('/catalog')) return jsonRes([]);
      return url === '/tickets/tk-1/parts' ? jsonRes([{ ...parts[0], catalogItemId: 'cat-900' }]) : jsonRes({});
    });
    render(<TicketPartsCard ticketId="tk-1" orgId="org-1" currencyCode="USD" />);
    fireEvent.click(await screen.findByTestId('ticket-part-edit-p-1'));
    await waitFor(() => expect(screen.getByTestId('ticket-parts-form-linked')).toHaveTextContent('Zebra scanner'));
    fireEvent.change(screen.getByTestId('ticket-parts-form-unit-price'), { target: { value: '' } });
    expect(screen.getByTestId('ticket-parts-form-price-note')).toBeEmptyDOMElement();
    fireEvent.click(screen.getByTestId('ticket-parts-form-unlink'));
    expect(screen.queryByTestId('ticket-parts-form-linked')).toBeNull();
  });

  it('unlinks a catalog selection, keeping the prefilled fields free-text', async () => {
    const catItem = {
      id: 'cat-1', partnerId: 'p1', itemType: 'hardware', name: 'NVMe 1TB', sku: 'NV-1', description: null,
      billingType: 'one_time', unitPrice: '150.00', costBasis: '90.00', markupPercent: null, unitOfMeasure: 'each',
      taxable: false, taxCategory: null, isBundle: false, isActive: true, createdAt: '', updatedAt: '',
    };
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url === '/tickets/tk-1/parts') return jsonRes(parts);
      if (url.startsWith('/catalog')) return jsonRes([catItem]);
      return jsonRes({});
    });

    render(<TicketPartsCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-parts-add-toggle'));
    fireEvent.change(await screen.findByTestId('ticket-parts-catalog-picker-input'), { target: { value: 'NVMe' } });
    fireEvent.click(await screen.findByTestId('ticket-parts-catalog-picker-option-cat-1'));

    fireEvent.click(screen.getByTestId('ticket-parts-form-unlink'));
    expect(screen.queryByTestId('ticket-parts-form-linked')).toBeNull();
    expect(screen.getByTestId('ticket-parts-form-description')).toHaveValue('NVMe 1TB');

    fireEvent.change(screen.getByTestId('ticket-parts-form-quantity'), { target: { value: '1' } });
    // The item carries no price in this ticket's currency: it has to be entered.
    fireEvent.change(screen.getByTestId('ticket-parts-form-unit-price'), { target: { value: '150' } });
    fireEvent.click(screen.getByTestId('ticket-parts-form-submit'));
    await waitFor(() => {
      const call = fetchWithAuth.mock.calls.find(
        (args) => args[0] === '/tickets/tk-1/parts' && (args[1] as RequestInit)?.method === 'POST',
      );
      expect(JSON.parse((call![1] as RequestInit).body as string).catalogItemId).toBeNull();
    });
  });

  describe('currency-aware catalog prefill (#3775)', () => {
    const catItem = (over: Record<string, unknown> = {}) => ({
      id: 'cat-1', partnerId: 'p1', itemType: 'hardware', name: 'NVMe 1TB', sku: 'NV-1', description: null,
      billingType: 'one_time', unitPrice: '999.00', costBasis: '90.00', costCurrency: 'USD', markupPercent: null, unitOfMeasure: 'each',
      taxable: false, taxCategory: null, isBundle: false, isActive: true, createdAt: '', updatedAt: '',
      prices: [{ currencyCode: 'EUR', unitPrice: '120.00' }, { currencyCode: 'USD', unitPrice: '150.00' }],
      ...over,
    });
    const pick = async (currencyCode?: string) => {
      if (currencyCode) organizationIn(currencyCode);
      render(<TicketPartsCard ticketId="tk-1" orgId="org-1" currencyCode={currencyCode} />);
      fireEvent.click(await screen.findByTestId('ticket-parts-add-toggle'));
      fireEvent.change(await screen.findByTestId('ticket-parts-catalog-picker-input'), { target: { value: 'NVMe' } });
      fireEvent.click(await screen.findByTestId('ticket-parts-catalog-picker-option-cat-1'));
    };

    it('prefills the EUR price and leaves cost blank when the cost is in USD', async () => {
      fetchWithAuth.mockImplementation(async (url: string) =>
        url.startsWith('/catalog') ? jsonRes([catItem()]) : url === '/tickets/tk-1/parts' ? jsonRes(parts) : jsonRes({}));
      await pick('EUR');
      expect(screen.getByTestId('ticket-parts-form-unit-price')).toHaveValue(120);
      expect(screen.getByTestId('ticket-parts-form-cost-basis')).toHaveValue(null);
    });

    it('leaves the price blank when the book has no row in the org currency', async () => {
      fetchWithAuth.mockImplementation(async (url: string) =>
        url.startsWith('/catalog') ? jsonRes([catItem({ prices: [{ currencyCode: 'USD', unitPrice: '150.00' }] })]) : url === '/tickets/tk-1/parts' ? jsonRes(parts) : jsonRes({}));
      await pick('EUR');
      expect(screen.getByTestId('ticket-parts-form-unit-price')).toHaveValue(null);
      expect(screen.getByTestId('ticket-parts-form-description')).toHaveValue('NVMe 1TB');
    });

    it('leaves price and cost blank when no currency is known', async () => {
      fetchWithAuth.mockImplementation(async (url: string) =>
        url.startsWith('/catalog') ? jsonRes([catItem()]) : url === '/tickets/tk-1/parts' ? jsonRes(parts) : jsonRes({}));
      await pick(undefined);
      expect(screen.getByTestId('ticket-parts-form-unit-price')).toHaveValue(null);
      expect(screen.getByTestId('ticket-parts-form-cost-basis')).toHaveValue(null);
    });
  });

  it('a billed part says so, and is not offered for deletion', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => (url === '/tickets/tk-1/parts'
      ? jsonRes([{ ...parts[0], id: 'p-b', billingStatus: 'billed' }, parts[0]]) : jsonRes({})));
    render(<TicketPartsCard ticketId="tk-1" />);
    expect(await screen.findByTestId('ticket-part-invoiced-p-b')).toHaveTextContent('Invoiced');
    expect(screen.queryByTestId('ticket-part-delete-p-b')).toBeNull();
    // Its description can still be changed.
    expect(screen.getByTestId('ticket-part-edit-p-b')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-part-invoiced-p-1')).toBeNull();
    expect(screen.getByTestId('ticket-part-delete-p-1')).toBeInTheDocument();
  });

  it('a billed part says so also to a person who may only read', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => (url === '/tickets/tk-1/parts'
      ? jsonRes([{ ...parts[0], id: 'p-b', billingStatus: 'billed' }]) : jsonRes({})));
    render(<TicketPartsCard ticketId="tk-1" canWrite={false} />);
    expect(await screen.findByTestId('ticket-part-invoiced-p-b')).toBeInTheDocument();
  });

  // #10073: a merged tombstone answers every part write with 409 TICKET_MERGED.
  describe('read-only (merged tombstone)', () => {
    it('lists parts but offers no add, edit or delete', async () => {
      render(<TicketPartsCard ticketId="tk-1" readOnly />);
      expect((await screen.findByTestId('ticket-part-p-1')).textContent).toContain('SSD 1TB');
      expect(screen.getByTestId('ticket-parts-add-toggle')).toBeDisabled();
      expect(screen.queryByTestId('ticket-part-edit-p-1')).toBeNull();
      expect(screen.queryByTestId('ticket-part-delete-p-1')).toBeNull();
      fireEvent.click(screen.getByTestId('ticket-parts-add-toggle'));
      expect(screen.queryByTestId('ticket-parts-form')).toBeNull();
    });

    it('closes an open part form when the ticket becomes read-only', async () => {
      const { rerender } = render(<TicketPartsCard ticketId="tk-1" />);
      fireEvent.click(await screen.findByTestId('ticket-parts-add-toggle'));
      expect(screen.getByTestId('ticket-parts-form')).toBeInTheDocument();
      rerender(<TicketPartsCard ticketId="tk-1" readOnly />);
      expect(screen.queryByTestId('ticket-parts-form')).toBeNull();
    });
  });
});

describe('TicketPartsCard scope gating (#13578)', () => {
  afterEach(() => { authToken.value = null; });

  it('organization scope: requests neither parts nor catalog and renders nothing', async () => {
    authToken.value = tokenFor('organization');
    const { container } = render(<TicketPartsCard ticketId="tk-1" />);
    await act(async () => { await Promise.resolve(); });
    expect(fetchWithAuth).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="ticket-parts-card"]')).toBeNull();
  });

  it('partner scope: requests the parts, and the catalog with the form', async () => {
    authToken.value = tokenFor('partner');
    render(<TicketPartsCard ticketId="tk-1" />);
    await screen.findByTestId('ticket-part-p-1');
    const urls = () => fetchWithAuth.mock.calls.map((c) => String(c[0]));
    expect(urls()).toContain('/tickets/tk-1/parts');
    fireEvent.click(screen.getByTestId('ticket-parts-add-toggle'));
    await waitFor(() => expect(urls().some((u) => u.startsWith('/catalog'))).toBe(true));
  });
});

// #14905: "No parts." is an answer, so only a read that succeeded may give it.
describe('TicketPartsCard failed reads', () => {
  const failed = (status: number) => ({ ok: false, status, json: async () => ({ error: 'x' }) }) as Response;
  const partsRoute = (answer: (ticketId: string) => Response | Promise<Response>) => {
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      const m = /^\/tickets\/([^/]+)\/parts$/.exec(url);
      return m && !init?.method ? answer(m[1]) : jsonRes({});
    });
  };

  it.each([
    ['a 500', () => failed(500)],
    ['a 403', () => failed(403)],
    ['a network failure', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a body without a list', () => jsonRes(null)],
  ])('shows an error with Retry, never "No parts.", after %s', async (_name, answer) => {
    partsRoute(answer as () => Response | Promise<Response>);
    const onCountChange = vi.fn();
    render(<TicketPartsCard ticketId="tk-1" onCountChange={onCountChange} />);
    expect(await screen.findByTestId('ticket-parts-error')).toHaveTextContent('Parts could not be loaded.');
    expect(screen.queryByTestId('ticket-parts-empty')).toBeNull();
    expect(onCountChange).not.toHaveBeenCalledWith(expect.any(Number));

    partsRoute(() => jsonRes([]));
    fireEvent.click(screen.getByTestId('ticket-parts-retry'));
    expect(await screen.findByTestId('ticket-parts-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-parts-error')).toBeNull();
    await waitFor(() => expect(onCountChange).toHaveBeenLastCalledWith(0));
  });

  it('does not say "No parts." while the first read is still running', async () => {
    partsRoute(() => new Promise<Response>(() => {}));
    render(<TicketPartsCard ticketId="tk-1" />);
    await act(async () => {});
    expect(screen.queryByTestId('ticket-parts-empty')).toBeNull();
    expect(screen.getByTestId('ticket-parts-loading')).toBeInTheDocument();
  });

  it('switching to a ticket whose read fails leaves neither the parts nor the count of the earlier one', async () => {
    partsRoute((id) => (id === 'tk-1' ? jsonRes(parts) : failed(500)));
    const onCountChange = vi.fn();
    const { rerender } = render(<TicketPartsCard ticketId="tk-1" onCountChange={onCountChange} />);
    await screen.findByTestId('ticket-part-p-1');
    await waitFor(() => expect(onCountChange).toHaveBeenLastCalledWith(1));
    rerender(<TicketPartsCard ticketId="tk-2" onCountChange={onCountChange} />);
    expect(screen.queryByTestId('ticket-part-p-1')).toBeNull();
    expect(await screen.findByTestId('ticket-parts-error')).toBeInTheDocument();
    await waitFor(() => expect(onCountChange).toHaveBeenLastCalledWith(null));
  });

  it('a late answer for the earlier ticket changes nothing', async () => {
    let resolveOld: (r: Response) => void = () => {};
    partsRoute((id) => (id === 'tk-1' ? new Promise<Response>((r) => { resolveOld = r; }) : jsonRes([])));
    const { rerender } = render(<TicketPartsCard ticketId="tk-1" />);
    rerender(<TicketPartsCard ticketId="tk-2" />);
    await screen.findByTestId('ticket-parts-empty');
    await act(async () => { resolveOld(jsonRes(parts)); });
    expect(screen.queryByTestId('ticket-part-p-1')).toBeNull();
    expect(screen.getByTestId('ticket-parts-empty')).toBeInTheDocument();
  });

  it('an older read that fails after a newer one succeeded changes nothing', async () => {
    let failOld: (r: Response) => void = () => {};
    partsRoute(() => failed(500));
    render(<TicketPartsCard ticketId="tk-1" />);
    const retry = await screen.findByTestId('ticket-parts-retry');
    partsRoute(() => new Promise<Response>((r) => { failOld = r; }));
    fireEvent.click(retry);
    partsRoute(() => jsonRes(parts));
    fireEvent.click(retry);
    await screen.findByTestId('ticket-part-p-1');
    await act(async () => { failOld(failed(500)); });
    expect(screen.queryByTestId('ticket-parts-error')).toBeNull();
  });

  it('a delete that settles after a ticket switch does not discard the read of the new ticket', async () => {
    let finishDelete: (r: Response) => void = () => {};
    let answerNew: (r: Response) => void = () => {};
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') return new Promise<Response>((r) => { finishDelete = r; });
      if (url === '/tickets/tk-1/parts') return jsonRes(parts);
      if (url === '/tickets/tk-2/parts') return new Promise<Response>((r) => { answerNew = r; });
      return jsonRes({});
    });
    const { rerender } = render(<TicketPartsCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-part-delete-p-1'));
    fireEvent.click(screen.getByTestId('ticket-part-delete-confirm'));
    rerender(<TicketPartsCard ticketId="tk-2" />);
    await act(async () => { finishDelete(jsonRes({})); });
    await act(async () => { answerNew(jsonRes([{ ...parts[0], id: 'p-new' }])); });
    expect(await screen.findByTestId('ticket-part-p-new')).toBeInTheDocument();
  });

  it('a failed refresh after a change keeps the list and says it is not current', async () => {
    partsRoute(() => jsonRes([...parts, { ...parts[0], id: 'p-2', description: 'Cable' }]));
    render(<TicketPartsCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-part-delete-p-1'));
    partsRoute(() => failed(500));
    fireEvent.click(screen.getByTestId('ticket-part-delete-confirm'));
    expect(await screen.findByTestId('ticket-parts-error')).toHaveTextContent('could not be refreshed');
    expect(screen.getByTestId('ticket-part-p-2')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-part-p-1')).toBeNull();
  });
});

describe('TicketPartsCard reads the catalog when it is to be chosen from', () => {
  const item = { id: 'cat-1', name: 'NVMe 1TB', isActive: true, isBundle: false, itemType: 'hardware', sku: null, costBasis: null, costCurrency: null, prices: [{ currencyCode: 'USD', unitPrice: '150.00' }] };
  const calls = (path: string) => fetchWithAuth.mock.calls.filter(([url]) => String(url).startsWith(path)).map(([url]) => String(url));
  const lists = () => calls('/catalog?');
  let part: Record<string, unknown>;
  let catalog: () => Response | Promise<Response>;
  beforeEach(() => {
    part = parts[0]!;
    catalog = () => jsonRes([item]);
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url === '/catalog/cat-1') return jsonRes({ item });
      if (url.startsWith('/catalog')) return catalog();
      return url === '/tickets/tk-1/parts' ? jsonRes([part]) : jsonRes([]);
    });
  });

  it('not before the form opens, and once for all its openings; it says so and leaves the keyboard alone', async () => {
    let arrive: (r: Response) => void = () => {};
    catalog = () => new Promise<Response>((resolve) => { arrive = resolve; });
    render(<TicketPartsCard ticketId="tk-1" orgId="org-1" currencyCode="USD" />);
    await screen.findByTestId('ticket-part-p-1');
    await act(async () => {});
    expect(lists()).toHaveLength(0);
    fireEvent.click(screen.getByTestId('ticket-parts-add-toggle'));
    const description = screen.getByTestId('ticket-parts-form-description');
    description.focus();
    expect(screen.getByTestId('ticket-parts-catalog-reading')).toHaveTextContent('Loading…');
    expect(screen.getByTestId('ticket-parts-catalog-reading')).toHaveAttribute('role', 'status');
    await act(async () => { arrive(jsonRes([item])); });
    expect(screen.getByTestId('ticket-parts-catalog-picker')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-parts-catalog-reading')).toBeEmptyDOMElement();
    expect(description).toHaveFocus();
    fireEvent.click(screen.getByTestId('ticket-parts-form-cancel'));
    fireEvent.click(screen.getByTestId('ticket-parts-add-toggle'));
    expect(screen.getByTestId('ticket-parts-catalog-picker')).toBeInTheDocument();
    expect(lists()).toHaveLength(1);
  });

  it('a second press while it is read asks once', async () => {
    catalog = () => new Promise<Response>(() => {});
    render(<TicketPartsCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-parts-add-toggle'));
    fireEvent.click(screen.getByTestId('ticket-parts-form-cancel'));
    fireEvent.click(screen.getByTestId('ticket-parts-add-toggle'));
    expect(lists()).toHaveLength(1);
  });

  it('a linked part reads its own item alone; the list comes when the link is removed', async () => {
    part = { ...parts[0], catalogItemId: 'cat-1' };
    render(<TicketPartsCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-part-edit-p-1'));
    await waitFor(() => expect(screen.getByTestId('ticket-parts-form-linked')).toHaveTextContent('NVMe 1TB'));
    expect(lists()).toHaveLength(0);
    fireEvent.click(screen.getByTestId('ticket-parts-form-unlink'));
    expect(await screen.findByTestId('ticket-parts-catalog-picker')).toBeInTheDocument();
    expect(lists()).toHaveLength(1);
  });

  it('an invoiced part, whose link cannot change, reads nothing', async () => {
    part = { ...parts[0], catalogItemId: 'cat-1', billingStatus: 'billed' };
    render(<TicketPartsCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-part-edit-p-1'));
    await act(async () => {});
    expect(calls('/catalog')).toHaveLength(0);
  });

  it('the organizations are read with it: the currency may have changed. The chosen one stays', async () => {
    useOrgStore.setState({ currentOrgId: 'org-gone', allOrgs: false, organizations: [{ id: 'org-gone', name: 'Gone' }, { id: 'org-1', name: 'Acme', currencyCode: 'USD' }] as Organization[] });
    organizationIn('EUR');
    render(<TicketPartsCard ticketId="tk-1" orgId="org-1" currencyCode="USD" />);
    fireEvent.click(await screen.findByTestId('ticket-parts-add-toggle'));
    expect(await screen.findByTestId('ticket-parts-catalog-picker')).toBeInTheDocument();
    expect(useOrgStore.getState().isLoading).toBe(false);
    expect(useOrgStore.getState()).toMatchObject({ currentOrgId: 'org-gone', organizations: [{ id: 'org-gone' }, { id: 'org-1', currencyCode: 'EUR' }] });
  });

  it('the price of a picked item is the one in the currency that was changed to meanwhile', async () => {
    useOrgStore.setState({ organizations: [{ id: 'org-1', name: 'Acme', currencyCode: 'USD' }] as Organization[] });
    const answer = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string) => url.startsWith('/orgs/organizations') ? Promise.resolve(jsonRes([{ id: 'org-1', name: 'Acme', currencyCode: 'EUR' }])) : answer(url));
    catalog = () => jsonRes([{ ...item, prices: [...item.prices, { currencyCode: 'EUR', unitPrice: '120.00' }] }]);
    const Host = () => <TicketPartsCard ticketId="tk-1" orgId="org-1" currencyCode={useOrgStore((state) => state.organizations[0]?.currencyCode)} />;
    render(<Host />);
    fireEvent.click(await screen.findByTestId('ticket-parts-add-toggle'));
    fireEvent.change(await screen.findByTestId('ticket-parts-catalog-picker-input'), { target: { value: 'NVMe' } });
    fireEvent.click(await screen.findByTestId('ticket-parts-catalog-picker-option-cat-1'));
    expect(screen.getByTestId('ticket-parts-form-unit-price')).toHaveValue(120);
  });

  it.each([403, 500])('a currency that could not be read again (%i) gives no price: the person types it, and the choice stays', async (status) => {
    const answer = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string) => url.startsWith('/orgs/organizations') ? Promise.resolve(jsonRes(null, status)) : answer(url));
    catalog = () => jsonRes([{ ...item, costBasis: '90.00', costCurrency: 'USD' }]);
    render(<TicketPartsCard ticketId="tk-1" orgId="org-1" currencyCode="USD" />);
    fireEvent.click(await screen.findByTestId('ticket-parts-add-toggle'));
    fireEvent.change(await screen.findByTestId('ticket-parts-catalog-picker-input'), { target: { value: 'NVMe' } });
    const choice = await screen.findByTestId('ticket-parts-catalog-picker-option-cat-1');
    expect(choice).not.toHaveTextContent('150');
    fireEvent.click(choice);
    expect(screen.getByTestId('ticket-parts-form-description')).toHaveValue('NVMe 1TB');
    expect(screen.getByTestId('ticket-parts-form-unit-price')).toHaveValue(null);
    expect(screen.getByTestId('ticket-parts-form-cost-basis')).toHaveValue(null);
    expect(screen.queryByTestId('ticket-parts-catalog-error')).toBeNull();
  });
});

describe('TicketPartsCard reads the currency at each opening for a new part', () => {
  const item = { id: 'cat-1', name: 'NVMe 1TB', isActive: true, isBundle: false, itemType: 'hardware', sku: null, costBasis: '60.00', costCurrency: 'EUR', prices: [{ currencyCode: 'EUR', unitPrice: '120.00' }, { currencyCode: 'USD', unitPrice: '100.00' }] };
  const calls = (path: string) => fetchWithAuth.mock.calls.filter(([url]) => String(url).startsWith(path)).length;
  const price = () => screen.getByTestId('ticket-parts-form-unit-price');
  const cost = () => screen.getByTestId('ticket-parts-form-cost-basis');
  const note = () => screen.getByTestId('ticket-parts-form-price-note');
  let organizations: () => Response | Promise<Response>;
  const inCurrency = (code: string, id = 'org-1') => () => jsonRes([{ id, name: 'Acme', currencyCode: code }]);
  beforeEach(() => {
    organizations = inCurrency('EUR');
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method) return jsonRes({});
      if (url.startsWith('/catalog')) return jsonRes([item]);
      if (url.startsWith('/orgs/organizations')) return organizations();
      return jsonRes(/^\/tickets\/tk-\d\/parts$/.test(url) ? parts : []);
    });
  });
  const openForm = async () => {
    fireEvent.click(await screen.findByTestId('ticket-parts-add-toggle'));
    await screen.findByTestId('ticket-parts-catalog-picker');
    await act(async () => {});
  };
  const pick = async () => {
    fireEvent.change(await screen.findByTestId('ticket-parts-catalog-picker-input'), { target: { value: 'NVMe' } });
    fireEvent.click(await screen.findByTestId('ticket-parts-catalog-picker-option-cat-1'));
  };
  /** The organizations answer when the test says so. */
  const heldOrganizations = () => {
    let arrive: (r: Response) => void = () => {};
    organizations = () => new Promise<Response>((resolve) => { arrive = resolve; });
    return (r: Response) => act(async () => { arrive(r); });
  };

  it('a change in another tab between two openings counts, and the catalog is read once', async () => {
    render(<TicketPartsCard ticketId="tk-1" orgId="org-1" currencyCode="EUR" />);
    await openForm();
    await pick();
    expect(price()).toHaveValue(120);
    fireEvent.click(screen.getByTestId('ticket-parts-form-cancel'));
    organizations = inCurrency('USD');
    await openForm();
    await pick();
    expect(price()).toHaveValue(100);
    expect(calls('/orgs/organizations')).toBe(2);
    expect(fetchWithAuth.mock.calls.filter(([url]) => String(url).startsWith('/catalog?') && !String(url).includes('search=')).length).toBe(1);
  });

  it('another ticket of another organization takes the currency of that one', async () => {
    const all = () => jsonRes([{ id: 'org-1', name: 'Acme', currencyCode: 'EUR' }, { id: 'org-2', name: 'Globex', currencyCode: 'USD' }]);
    organizations = all;
    const { rerender } = render(<TicketPartsCard ticketId="tk-1" orgId="org-1" currencyCode="EUR" />);
    await openForm();
    // The page knows an older currency of it.
    rerender(<TicketPartsCard ticketId="tk-2" orgId="org-2" currencyCode="EUR" />);
    await openForm();
    await pick();
    expect(price()).toHaveValue(100);
  });

  it('a failed read is said beside the price, and the next opening with a good one gives prices', async () => {
    organizations = () => jsonRes(null, 500);
    render(<TicketPartsCard ticketId="tk-1" orgId="org-1" currencyCode="EUR" />);
    await openForm();
    expect(note()).toHaveTextContent('The currency could not be read, so enter the price by hand.');
    expect(note()).toHaveAttribute('role', 'status');
    await pick();
    expect(price()).toHaveValue(null);
    expect(price()).toHaveAccessibleDescription(/could not be read/);
    fireEvent.click(screen.getByTestId('ticket-parts-form-cancel'));
    organizations = inCurrency('EUR');
    await openForm();
    expect(note()).toBeEmptyDOMElement();
    await pick();
    expect(price()).toHaveValue(120);
  });

  it('an answer without the organization of the ticket gives no price, whatever the page knows of it', async () => {
    organizations = inCurrency('EUR', 'org-9');
    render(<TicketPartsCard ticketId="tk-1" orgId="org-1" currencyCode="EUR" />);
    await openForm();
    await pick();
    expect(price()).toHaveValue(null);
    expect(note()).toHaveTextContent('The currency could not be read');
  });

  it('a pick while it is read is filled when it has ended', async () => {
    const arrive = heldOrganizations();
    render(<TicketPartsCard ticketId="tk-1" orgId="org-1" currencyCode="USD" />);
    await openForm();
    await pick();
    expect(price()).toHaveValue(null);
    expect(note()).toHaveTextContent('Loading…');
    await arrive(inCurrency('EUR')());
    expect(price()).toHaveValue(120);
    expect(cost()).toHaveValue(60);
    expect(note()).toBeEmptyDOMElement();
  });

  it('what was typed meanwhile stays', async () => {
    const arrive = heldOrganizations();
    render(<TicketPartsCard ticketId="tk-1" orgId="org-1" currencyCode="EUR" />);
    await openForm();
    await pick();
    fireEvent.change(price(), { target: { value: '5' } });
    await arrive(inCurrency('EUR')());
    expect(price()).toHaveValue(5);
    expect(cost()).toHaveValue(60);
  });

  it('Save waits for a cost that is still to come, and a typed one is not waited for', async () => {
    const posted = () => fetchWithAuth.mock.calls.filter(([, init]) => (init as RequestInit)?.method === 'POST');
    const arrive = heldOrganizations();
    render(<TicketPartsCard ticketId="tk-1" orgId="org-1" currencyCode="EUR" />);
    await openForm();
    await pick();
    fireEvent.change(screen.getByTestId('ticket-parts-form-quantity'), { target: { value: '1' } });
    fireEvent.change(price(), { target: { value: '5' } });
    const save = screen.getByTestId('ticket-parts-form-submit');
    expect(note()).toHaveTextContent('Loading…');
    expect(save).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(save);
    expect(posted()).toHaveLength(0);
    fireEvent.change(cost(), { target: { value: '7' } });
    expect(save).not.toHaveAttribute('aria-disabled');
    await arrive(inCurrency('EUR')());
    expect(cost()).toHaveValue(7);
    fireEvent.click(save);
    await waitFor(() => expect(posted()).toHaveLength(1));
    expect(JSON.parse((posted()[0]![1] as RequestInit).body as string)).toMatchObject({ unitPrice: 5, costBasis: 7 });
  });

  it('a ticket moved to another organization closes the form: its price was in the currency of the former one', async () => {
    const { rerender } = render(<TicketPartsCard ticketId="tk-1" orgId="org-1" currencyCode="EUR" />);
    await openForm();
    await pick();
    expect(price()).toHaveValue(120);
    rerender(<TicketPartsCard ticketId="tk-1" orgId="org-2" currencyCode="USD" />);
    expect(screen.queryByTestId('ticket-parts-form')).toBeNull();
  });

  it.each([
    ['the link removed', () => fireEvent.click(screen.getByTestId('ticket-parts-form-unlink'))],
    ['another part edited', () => fireEvent.click(screen.getByTestId('ticket-part-edit-p-1'))],
  ])('a late answer fills nothing after %s', async (_name, meanwhile) => {
    const arrive = heldOrganizations();
    render(<TicketPartsCard ticketId="tk-1" orgId="org-1" currencyCode="EUR" />);
    await openForm();
    await pick();
    meanwhile();
    const before = (price() as HTMLInputElement).value;
    await arrive(inCurrency('EUR')());
    expect((price() as HTMLInputElement).value).toBe(before);
  });

  it('a part that is edited has its currency and reads no organizations', async () => {
    render(<TicketPartsCard ticketId="tk-1" orgId="org-1" currencyCode="EUR" />);
    fireEvent.click(await screen.findByTestId('ticket-part-edit-p-1'));
    await screen.findByTestId('ticket-parts-catalog-picker');
    expect(calls('/orgs/organizations')).toBe(0);
  });
});

describe('TicketPartsCard changes a part in the currency of the part', () => {
  // The organization is billed in EUR by now; the part keeps the USD it was added with.
  const both = { id: 'cat-1', name: 'NVMe 1TB', isActive: true, isBundle: false, itemType: 'hardware', sku: null, costBasis: '60.00', costCurrency: 'USD', prices: [{ currencyCode: 'EUR', unitPrice: '120.00' }, { currencyCode: 'USD', unitPrice: '100.00' }] };
  const price = () => screen.getByTestId('ticket-parts-form-unit-price');
  let item: Record<string, unknown>;
  beforeEach(() => {
    item = both;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method) return jsonRes({});
      if (url.startsWith('/catalog')) return jsonRes([item]);
      if (url === '/tickets/tk-1/parts') return jsonRes([{ ...parts[0], currencyCode: 'USD', catalogItemId: 'cat-0' }, { ...parts[0], id: 'p-2' }]);
      return jsonRes(url.startsWith('/orgs/organizations') ? [{ id: 'org-1', name: 'Acme', currencyCode: 'EUR' }] : []);
    });
  });
  const pickAnother = async () => {
    render(<TicketPartsCard ticketId="tk-1" orgId="org-1" currencyCode="EUR" />);
    fireEvent.click(await screen.findByTestId('ticket-part-edit-p-1'));
    fireEvent.click(screen.getByTestId('ticket-parts-form-unlink'));
    fireEvent.change(await screen.findByTestId('ticket-parts-catalog-picker-input'), { target: { value: 'NVMe' } });
    const option = await screen.findByTestId('ticket-parts-catalog-picker-option-cat-1');
    const offered = option.textContent;
    fireEvent.click(option);
    return offered;
  };

  it('a picked item gives its price and cost in that currency, and the form shows the currency', async () => {
    expect(await pickAnother()).toContain('$100.00');
    expect(price()).toHaveValue(100);
    expect(screen.getByTestId('ticket-parts-form-cost-basis')).toHaveValue(60);
    expect(screen.getByTestId('ticket-parts-form-currency')).toHaveTextContent('USD');
    expect(price()).toHaveAccessibleDescription('USD');
  });

  it('an item without a price in it leaves the price blank and says so; Save says what is missing', async () => {
    item = { ...both, prices: [{ currencyCode: 'EUR', unitPrice: '120.00' }] };
    expect(await pickAnother()).toContain('No USD price');
    expect(price()).toHaveValue(null);
    expect(screen.getByTestId('ticket-parts-form-price-note')).toHaveTextContent('No USD price');
    fireEvent.click(screen.getByTestId('ticket-parts-form-submit'));
    expect(screen.getByTestId('ticket-parts-form-unit-price-problem')).toHaveTextContent('Enter a unit price');
    expect(fetchWithAuth.mock.calls.some(([, init]) => (init as RequestInit)?.method)).toBe(false);
    fireEvent.change(price(), { target: { value: '7' } });
    expect(screen.getByTestId('ticket-parts-form-price-note')).toBeEmptyDOMElement();
  });

  it('shows no currency beside the price of a part in the currency of the organization, or of a new one', async () => {
    render(<TicketPartsCard ticketId="tk-1" orgId="org-1" currencyCode="EUR" />);
    fireEvent.click(await screen.findByTestId('ticket-part-edit-p-2'));
    expect(screen.queryByTestId('ticket-parts-form-currency')).toBeNull();
    fireEvent.click(screen.getByTestId('ticket-part-edit-p-1'));
    expect(screen.getByTestId('ticket-parts-form-currency')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('ticket-parts-add-toggle'));
    expect(screen.queryByTestId('ticket-parts-form-currency')).toBeNull();
  });
});

describe('TicketPartsCard for a person who may not read the catalog (#14905)', () => {
  const catalogCalls = () => fetchWithAuth.mock.calls.filter(([url]) => String(url).startsWith('/catalog'));
  beforeEach(() => {
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).startsWith('/catalog')) return jsonRes({ error: 'denied' }, 403);
      if (init?.method) return jsonRes({});
      return url === '/tickets/tk-1/parts' ? jsonRes(parts.map((p) => ({ ...p, catalogItemId: 'item-9' }))) : jsonRes({});
    });
  });

  it.each([['lacks the permission', []], ['has permissions that are not known yet', undefined]])(
    'who %s types the part by hand, without an error', async (_name, value) => {
      grants.value = value;
      render(<TicketPartsCard ticketId="tk-1" />);
      fireEvent.click(await screen.findByTestId('ticket-parts-add-toggle'));
      expect(screen.queryByTestId('ticket-parts-catalog-error')).toBeNull();
      expect(screen.queryByTestId('ticket-parts-catalog-picker')).toBeNull();
      fireEvent.change(screen.getByTestId('ticket-parts-form-description'), { target: { value: 'Cable' } });
      fireEvent.change(screen.getByTestId('ticket-parts-form-quantity'), { target: { value: '1' } });
      fireEvent.change(screen.getByTestId('ticket-parts-form-unit-price'), { target: { value: '5' } });
      fireEvent.click(screen.getByTestId('ticket-parts-form-submit'));
      await waitFor(() => expect(screen.queryByTestId('ticket-parts-form')).toBeNull());
      expect(catalogCalls()).toHaveLength(0);
    });

  it('a stored link stays, is said, and can be removed', async () => {
    grants.value = [];
    render(<TicketPartsCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-part-edit-p-1'));
    expect(screen.getByTestId('ticket-parts-form-linked')).toBeInTheDocument();
    expect(catalogCalls()).toHaveLength(0);
    fireEvent.click(screen.getByTestId('ticket-parts-form-unlink'));
    expect(screen.queryByTestId('ticket-parts-form-linked')).toBeNull();
    expect(screen.queryByTestId('ticket-parts-catalog-error')).toBeNull();
  });
});
