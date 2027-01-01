import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { AiOfferingDto } from '@breeze/shared';
import { jsonRes, CONN } from './testFixtures';
import { NO_SURFACE_TURNS, OFF, RATES, offeringRow as row } from './offeringFixtures';

const fetchWithAuth = vi.fn();
vi.mock('../../../stores/auth', () => ({ fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));
const showToast = vi.fn();
vi.mock('../../shared/Toast', () => ({ showToast: (...a: unknown[]) => showToast(...a) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import { UnsavedFormsContext } from '../unsavedForms';
import OfferingDrawer from './OfferingDrawer';

const SUPPORT_FAST: AiOfferingDto['optionSupport'] = { effort: [], thinkingDisplay: [], speed: ['standard', 'fast'], inferenceGeo: [] };
const body = () => JSON.parse(fetchWithAuth.mock.calls[0][1].body);

beforeEach(() => { fetchWithAuth.mockReset(); showToast.mockReset(); });

/** What happened, in order; the read of the list never ends. */
const inOrder = () => {
  const steps: string[] = [];
  showToast.mockImplementation((toast: { type: string }) => { steps.push(toast.type); });
  return {
    steps,
    onClose: vi.fn(() => { steps.push('closed'); }),
    onSaved: vi.fn(() => { steps.push('read'); return new Promise<void>(() => {}); }),
  };
};

describe('OfferingDrawer', () => {
  describe('failed verification reason (#14453)', () => {
    const failed = (summary: string) => row({ id: OFF, connectionId: CONN, funding: 'partner_key',
      verification: { state: 'failed', at: '2026-10-01T00:00:00.000Z', harnessVersion: '1', summary, surfaces: NO_SURFACE_TURNS } });

    it('shows a long upstream reason in full, wrapped and not truncated', () => {
      const reason = `direct_tool_use: request failed: ${'Function tools with reasoning_effort are not supported. '.repeat(20)}END_OF_REASON`;
      expect(reason.length).toBeGreaterThan(900);
      render(<OfferingDrawer offering={failed(reason)} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
      const el = screen.getByTestId('ai-offering-verify-reason');
      expect(el.textContent).toBe(reason);
      expect(el.className).not.toMatch(/truncate|line-clamp/);
      expect(el.className).toMatch(/break-words|whitespace-pre-wrap/);
      expect(screen.queryByTestId('ai-offering-verify-responses-hint')).toBeNull();
    });

    it('turns the Responses API marker into a translated hint', () => {
      render(<OfferingDrawer offering={failed('direct_tool_use: [responses_api_required] The endpoint returned HTTP 400: nope')} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
      expect(screen.getByTestId('ai-offering-verify-responses-hint').textContent).toMatch(/Responses API/);
      expect(screen.getByTestId('ai-offering-verify-reason').textContent).not.toContain('[responses_api_required]');
      expect(screen.getByTestId('ai-offering-verify-reason').textContent).toContain('The endpoint returned HTTP 400: nope');
    });

    it('shows nothing for a verified or unverified model', () => {
      render(<OfferingDrawer offering={row({ id: OFF, connectionId: CONN, funding: 'partner_key',
        verification: { state: 'verified', at: null, harnessVersion: '1', summary: null, surfaces: NO_SURFACE_TURNS } })} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
      expect(screen.queryByTestId('ai-offering-verify-reason')).toBeNull();
    });
  });

  it('sends only changed fields with expectedUpdatedAt', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ id: OFF, updatedAt: '2026-10-02T00:00:00.000Z' }));
    render(<OfferingDrawer offering={row({ id: OFF, updatedAt: '2026-10-01T00:00:00.000Z' })} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.click(screen.getByTestId('ai-offering-premium'));
    fireEvent.click(screen.getByTestId('ai-offering-save'));
    await waitFor(() => expect(body()).toEqual({ expectedUpdatedAt: '2026-10-01T00:00:00.000Z', requiredPermission: 'ai_models:premium' }));
    expect(fetchWithAuth.mock.calls[0][0]).toBe(`/ai/models/offerings/${OFF}`);
    expect(fetchWithAuth.mock.calls[0][1].method).toBe('PATCH');
  });

  it('locks name and price inputs on an env-managed offering and explains why', () => {
    render(<OfferingDrawer offering={row({ id: OFF, connectionId: CONN, funding: 'partner_key', pricesEditable: true, priceSource: 'offering', rates: RATES, ownPrices: RATES })}
      offerings={[]} envManaged onClose={vi.fn()} onSaved={vi.fn()} />);
    expect((screen.getByTestId('ai-offering-display-name') as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByTestId('ai-offering-price-input')).toBeNull();
    expect(screen.getByTestId('ai-offering-env-managed').textContent).toMatch(/MCP_LLM_/);
    expect(screen.getByTestId('ai-offering-price-readonly')).toBeTruthy();
  });

  it('disables Save until something changed', () => {
    render(<OfferingDrawer offering={row()} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect((screen.getByTestId('ai-offering-save') as HTMLButtonElement).disabled).toBe(true);
  });

  it('hides price inputs on a platform offering and shows the source', () => {
    render(<OfferingDrawer offering={row({ id: OFF, pricesEditable: false, priceSource: 'platform' })} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.queryByTestId('ai-offering-price-input')).toBeNull();
    expect(screen.getByTestId('ai-offering-drawer').textContent).toMatch(/Breeze platform/);
  });

  it('edits prices on an own-priced offering and sends all four', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ id: OFF, updatedAt: 'x' }));
    render(<OfferingDrawer offering={row({ id: OFF, connectionId: CONN, funding: 'partner_key', pricesEditable: true, priceSource: 'offering', rates: RATES, ownPrices: RATES })} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.change(screen.getByTestId('ai-offering-price-input'), { target: { value: '4' } });
    fireEvent.click(screen.getByTestId('ai-offering-save'));
    await waitFor(() => expect(body().prices).toEqual({ ...RATES, inputCentsPerM: 400 }));
  });

  it('shows and takes prices in dollars, as the list does, and saves the exact cents', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ id: OFF, updatedAt: 'x' }));
    const stored = { inputCentsPerM: 300, outputCentsPerM: 1500, cacheReadCentsPerM: 1.4425, cacheWriteCentsPerM: 375 };
    render(<OfferingDrawer offering={row({ id: OFF, connectionId: CONN, funding: 'partner_key', pricesEditable: true, priceSource: 'offering', rates: stored, ownPrices: stored })} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByLabelText('Input')).toHaveValue('3');
    expect(screen.getByLabelText('Cache read')).toHaveValue('0.014425');
    expect(screen.getByTestId('ai-offering-drawer')).toHaveTextContent('US dollars per 1M tokens');
    fireEvent.change(screen.getByTestId('ai-offering-price-output'), { target: { value: '1.15' } });
    fireEvent.click(screen.getByTestId('ai-offering-save'));
    await waitFor(() => expect(body().prices).toEqual({ ...stored, outputCentsPerM: 115 }));
  });

  it('refuses a price above what the server takes, before it is sent', () => {
    render(<OfferingDrawer offering={row({ id: OFF, pricesEditable: true, ownPrices: RATES, priceSource: 'offering' })} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.change(screen.getByTestId('ai-offering-price-output'), { target: { value: '10001' } });
    fireEvent.click(screen.getByTestId('ai-offering-save'));
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it.each(['ai-offering-cancel', 'ai-offering-drawer-close'])('asks before typed changes are dropped (%s)', (control) => {
    const onClose = vi.fn();
    const register = vi.fn();
    render(<UnsavedFormsContext.Provider value={register}><OfferingDrawer offering={row({ id: OFF })} offerings={[]} onClose={onClose} onSaved={vi.fn()} /></UnsavedFormsContext.Provider>);
    fireEvent.change(screen.getByTestId('ai-offering-display-name'), { target: { value: 'My name' } });
    // The page asks too, when the section is left while the drawer is open.
    expect(register).toHaveBeenLastCalledWith(expect.any(String), true);
    fireEvent.click(screen.getByTestId(control));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('settings-discard-dialog')).toHaveTextContent('Discard unsaved changes?');
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes at once when nothing was changed', () => {
    const onClose = vi.fn();
    render(<OfferingDrawer offering={row({ id: OFF })} offerings={[]} onClose={onClose} onSaved={vi.fn()} />);
    fireEvent.click(screen.getByTestId('ai-offering-cancel'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  describe('stored defaults', () => {
    const support = { effort: ['low', 'medium', 'high'], thinkingDisplay: ['omitted', 'summarized'], speed: ['standard', 'fast'], inferenceGeo: [] } as AiOfferingDto['optionSupport'];

    it.each<[string, AiOfferingDto['defaultOptions']]>([
      ['with the keys in another order', { speed: 'standard', effort: 'high' }],
      ['with an option this drawer does not show', { budgetThinking: 'on', effort: 'high' }],
    ])('%s are not a change: Escape closes at once', (_case, defaultOptions) => {
      const onClose = vi.fn();
      render(<OfferingDrawer offering={row({ id: OFF, optionSupport: support, defaultOptions })} offerings={[]} onClose={onClose} onSaved={vi.fn()} />);
      expect(screen.getByTestId('ai-offering-save')).toBeDisabled();
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('an option this drawer does not show goes along when another default is saved', async () => {
      fetchWithAuth.mockResolvedValueOnce(jsonRes({ id: OFF, updatedAt: 'x' }));
      render(<OfferingDrawer offering={row({ id: OFF, optionSupport: support, defaultOptions: { budgetThinking: 'on', effort: 'high' } })} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
      fireEvent.change(screen.getByTestId('ai-offering-default-effort'), { target: { value: 'low' } });
      fireEvent.click(screen.getByTestId('ai-offering-save'));
      await waitFor(() => expect(body().defaultOptions).toEqual({ budgetThinking: 'on', effort: 'low' }));
    });
  });

  describe('exact prices', () => {
    const exact = { inputCentsPerM: 1.234567, outputCentsPerM: 0.000001, cacheReadCentsPerM: 0, cacheWriteCentsPerM: 375 };
    const open = () => render(<OfferingDrawer offering={row({ id: OFF, connectionId: CONN, funding: 'partner_key', pricesEditable: true, priceSource: 'offering', rates: exact, ownPrices: exact })} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    const price = (field: string, value: string) => fireEvent.change(screen.getByTestId(`ai-offering-price-${field}`), { target: { value } });

    it('a rename does not send prices that nobody touched', async () => {
      fetchWithAuth.mockResolvedValueOnce(jsonRes({ id: OFF, updatedAt: 'x' }));
      open();
      expect(screen.getByTestId('ai-offering-save')).toBeDisabled();
      fireEvent.change(screen.getByTestId('ai-offering-display-name'), { target: { value: 'Renamed' } });
      fireEvent.click(screen.getByTestId('ai-offering-save'));
      await waitFor(() => expect(body()).toEqual({ expectedUpdatedAt: '2026-10-01T00:00:00.000Z', displayName: 'Renamed' }));
    });

    it('one changed price leaves the other three exactly as stored', async () => {
      fetchWithAuth.mockResolvedValueOnce(jsonRes({ id: OFF, updatedAt: 'x' }));
      open();
      price('cacheWrite', '2,50');
      fireEvent.click(screen.getByTestId('ai-offering-save'));
      await waitFor(() => expect(body().prices).toEqual({ ...exact, cacheWriteCentsPerM: 250 }));
    });

    it('says how to type a price beside the prices when a thousands separator is typed', () => {
      open();
      price('input', '10,000');
      expect(screen.getByRole('alert')).toHaveTextContent('type 10000 for ten thousand');
      fireEvent.click(screen.getByTestId('ai-offering-save'));
      expect(fetchWithAuth).not.toHaveBeenCalled();
    });

    it('refuses a price above 0 that would be stored as free', () => {
      open();
      price('input', '0.000000001');
      expect(screen.getByRole('alert')).toHaveTextContent('at least 0.00000001');
      fireEvent.click(screen.getByTestId('ai-offering-save'));
      expect(fetchWithAuth).not.toHaveBeenCalled();
    });
  });

  it('blocks a partly filled price set', () => {
    render(<OfferingDrawer offering={row({ id: OFF, pricesEditable: true, ownPrices: RATES, priceSource: 'offering' })} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.change(screen.getByTestId('ai-offering-price-output'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('ai-offering-save'));
    expect(fetchWithAuth).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('offers only same-connection enabled offerings as the refusal fallback', () => {
    const others = [
      row({ id: 'o2', connectionId: null, enabled: true, displayName: 'Same' }),
      row({ id: 'o3', connectionId: CONN, enabled: true, displayName: 'Other conn' }),
      row({ id: 'o4', connectionId: null, enabled: false, displayName: 'Off' }),
      row({ id: OFF, connectionId: null, enabled: true, displayName: 'Self' }),
    ];
    render(<OfferingDrawer offering={row({ id: OFF, connectionId: null })} offerings={others} onClose={vi.fn()} onSaved={vi.fn()} />);
    const opts = [...(screen.getByTestId('ai-offering-refusal-fallback') as HTMLSelectElement).options].map((o) => o.textContent);
    expect(opts).toEqual(['None', 'Same']);
  });

  it('a rename keeps stored option restrictions (no allowedOptions in the patch)', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ id: OFF, updatedAt: '2026-10-02T00:00:00.000Z' }));
    render(<OfferingDrawer offering={row({ id: OFF, updatedAt: '2026-10-01T00:00:00.000Z', fastRates: RATES,
      optionSupport: { effort: ['low'], thinkingDisplay: ['summarized'], speed: ['standard', 'fast'], inferenceGeo: [] },
      allowedOptions: { speed: ['standard'], thinkingDisplay: ['summarized'] } })} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.change(screen.getByTestId('ai-offering-display-name'), { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByTestId('ai-offering-save'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    expect(body()).toEqual({ expectedUpdatedAt: '2026-10-01T00:00:00.000Z', displayName: 'Renamed' });
  });

  it('merges an effort edit into the stored allow-list, preserving speed and thinkingDisplay', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ id: OFF, updatedAt: 'x' }));
    render(<OfferingDrawer offering={row({ id: OFF, fastRates: RATES,
      optionSupport: { effort: ['low', 'high'], thinkingDisplay: ['summarized'], speed: ['standard', 'fast'], inferenceGeo: [] },
      allowedOptions: { speed: ['standard'], thinkingDisplay: ['summarized'] } })} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.click(screen.getByTestId('ai-offering-allowed-effort-high'));
    fireEvent.click(screen.getByTestId('ai-offering-save'));
    await waitFor(() => expect(body().allowedOptions).toEqual({ speed: ['standard'], thinkingDisplay: ['summarized'], effort: ['low'] }));
  });

  it('allowing Fast on a platform offering also requires the premium permission', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ id: OFF, updatedAt: 'x' }));
    render(<OfferingDrawer offering={row({ id: OFF, funding: 'platform', fastRates: RATES, optionSupport: SUPPORT_FAST, allowedOptions: { speed: ['standard'] } })} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.click(screen.getByTestId('ai-offering-allow-fast'));
    const premium = screen.getByTestId('ai-offering-premium') as HTMLInputElement;
    expect([premium.checked, premium.disabled]).toEqual([true, true]);
    fireEvent.click(screen.getByTestId('ai-offering-save'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    // Fast allowed = unrestricted speed, so the stored speed list is dropped (allowedOptions → null).
    expect(body()).toEqual({ expectedUpdatedAt: '2026-10-01T00:00:00.000Z', allowedOptions: null, requiredPermission: 'ai_models:premium' });
  });

  it('a legacy fast-capable platform row (no stored restriction or permission) opens with Save disabled', () => {
    render(<OfferingDrawer offering={row({ id: OFF, funding: 'platform', fastRates: RATES, optionSupport: SUPPORT_FAST, allowedOptions: null, requiredPermission: null })} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect((screen.getByTestId('ai-offering-save') as HTMLButtonElement).disabled).toBe(true);
  });

  it('renaming a legacy fast-capable platform row sends only the name (never adds requiredPermission)', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ id: OFF, updatedAt: 'x' }));
    render(<OfferingDrawer offering={row({ id: OFF, funding: 'platform', fastRates: RATES, optionSupport: SUPPORT_FAST, allowedOptions: null, requiredPermission: null })} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.change(screen.getByTestId('ai-offering-display-name'), { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByTestId('ai-offering-save'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    expect(body()).toEqual({ expectedUpdatedAt: '2026-10-01T00:00:00.000Z', displayName: 'Renamed' });
  });

  it('lists Fast only when the model has a fast rate', () => {
    render(<OfferingDrawer offering={row({ id: OFF, fastRates: null, optionSupport: SUPPORT_FAST })} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect([...(screen.getByTestId('ai-offering-default-speed') as HTMLSelectElement).options].map((o) => o.value)).not.toContain('fast');
    expect(screen.queryByTestId('ai-offering-allow-fast')).toBeNull();
  });

  it('lists Fast with its rate once allowed', () => {
    render(<OfferingDrawer offering={row({ id: OFF, fastRates: RATES, optionSupport: SUPPORT_FAST, allowedOptions: { speed: ['standard'] } })} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    const speed = screen.getByTestId('ai-offering-default-speed') as HTMLSelectElement;
    expect([...speed.options].map((o) => o.value)).not.toContain('fast');
    fireEvent.click(screen.getByTestId('ai-offering-allow-fast'));
    const fast = [...speed.options].find((o) => o.value === 'fast');
    expect(fast?.textContent).toMatch(/\$3\.00/);
  });

  it('a stale write toasts, reloads and closes', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ error: 'stale', code: 'stale_write' }, 409));
    const onClose = vi.fn();
    const onSaved = vi.fn();
    render(<OfferingDrawer offering={row({ id: OFF })} offerings={[]} onClose={onClose} onSaved={onSaved} />);
    fireEvent.click(screen.getByTestId('ai-offering-premium'));
    fireEvent.click(screen.getByTestId('ai-offering-save'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onSaved).toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('surfaces the approvals:decide 403 and stays open', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ error: 'x', code: 'APPROVALS_DECIDE_REQUIRED' }, 403));
    const onClose = vi.fn();
    render(<OfferingDrawer offering={row({ id: OFF })} offerings={[]} onClose={onClose} onSaved={vi.fn()} />);
    fireEvent.click(screen.getByTestId('ai-offering-premium'));
    fireEvent.click(screen.getByTestId('ai-offering-save'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/approvals:decide/) })));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('verify queues a model check for the offering connection via runAction and toasts', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ queued: true, connectionId: CONN }, 202));
    const onClose = vi.fn();
    render(<OfferingDrawer offering={row({ id: OFF, connectionId: CONN, funding: 'partner_key' })} offerings={[]} onClose={onClose} onSaved={vi.fn()} />);
    fireEvent.click(screen.getByTestId('ai-offering-verify'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith(`/ai/models/offerings/${OFF}/verify`, expect.objectContaining({ method: 'POST' })));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: expect.stringMatching(/check queued/i) })));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('verify failure toasts and stays open', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ error: 'Model not found', code: 'not_found' }, 404));
    const onClose = vi.fn();
    render(<OfferingDrawer offering={row({ id: OFF, connectionId: CONN, funding: 'partner_key' })} offerings={[]} onClose={onClose} onSaved={vi.fn()} />);
    fireEvent.click(screen.getByTestId('ai-offering-verify'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('hides verify for platform offerings (the operator verifies those)', () => {
    render(<OfferingDrawer offering={row({ id: OFF, connectionId: null, funding: 'platform' })} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.queryByTestId('ai-offering-verify')).toBeNull();
  });

  it('explains the tool-calling test for a gateway offering only', () => {
    const gw = row({ id: OFF, connectionId: CONN, funding: 'partner_key', verification: { state: 'unverified', at: null, harnessVersion: null, summary: null, surfaces: NO_SURFACE_TURNS } });
    const { unmount } = render(<OfferingDrawer offering={gw} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByTestId('ai-offering-verify-hint').textContent).toMatch(/tool-calling test/i);
    // The cost note (verifyCost) owns the token figure; the hint must not contradict it.
    expect(screen.getByTestId('ai-offering-verify-hint').textContent).not.toMatch(/few thousand|\d[\d,]*\s*tokens/i);
    unmount();
    render(<OfferingDrawer offering={row({ id: OFF, connectionId: CONN, funding: 'partner_key' })} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.queryByTestId('ai-offering-verify-hint')).toBeNull();
  });
  describe('remove model (#8510)', () => {
    const manualRow = (over: Partial<AiOfferingDto> = {}) =>
      row({ id: OFF, source: 'manual', connectionId: CONN, funding: 'partner_key', ...over });

    it('offers Remove only for a hand-added model', () => {
      const { unmount } = render(<OfferingDrawer offering={manualRow()} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
      expect(screen.getByTestId('ai-offering-remove')).toBeTruthy();
      unmount();
      render(<OfferingDrawer offering={manualRow({ source: 'discovered' })} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
      expect(screen.queryByTestId('ai-offering-remove')).toBeNull();
    });

    it('hides Remove on an env-managed connection (the API refuses it)', () => {
      render(<OfferingDrawer offering={manualRow()} offerings={[]} envManaged onClose={vi.fn()} onSaved={vi.fn()} />);
      expect(screen.queryByTestId('ai-offering-remove')).toBeNull();
    });

    it('confirms, DELETEs the offering, then refreshes and closes', async () => {
      fetchWithAuth.mockResolvedValueOnce(jsonRes({ deleted: true, id: OFF }));
      const onSaved = vi.fn();
      const onClose = vi.fn();
      render(<OfferingDrawer offering={manualRow()} offerings={[]} onClose={onClose} onSaved={onSaved} />);
      fireEvent.click(screen.getByTestId('ai-offering-remove'));
      expect(fetchWithAuth).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId('ai-offering-remove-confirm'));
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(fetchWithAuth.mock.calls[0][0]).toBe(`/ai/models/offerings/${OFF}`);
      expect(fetchWithAuth.mock.calls[0][1].method).toBe('DELETE');
      expect(onSaved).toHaveBeenCalled();
    });

    it('keeps the drawer open and shows the server reason when the model is still in use', async () => {
      fetchWithAuth.mockResolvedValueOnce(jsonRes(
        { error: 'This model is still used by a feature, a fallback list or an agent. Remove it from those first.', code: 'offering_in_use' },
        409,
      ));
      const onClose = vi.fn();
      const onSaved = vi.fn();
      render(<OfferingDrawer offering={manualRow()} offerings={[]} onClose={onClose} onSaved={onSaved} />);
      fireEvent.click(screen.getByTestId('ai-offering-remove'));
      fireEvent.click(screen.getByTestId('ai-offering-remove-confirm'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
        type: 'error', message: expect.stringContaining('still used'),
      })));
      expect(onClose).not.toHaveBeenCalled();
      expect(onSaved).not.toHaveBeenCalled();
    });

    it('reloads and closes when the model was already removed elsewhere (404)', async () => {
      fetchWithAuth.mockResolvedValueOnce(jsonRes({ error: 'Model not found.', code: 'not_found' }, 404));
      const onSaved = vi.fn();
      const onClose = vi.fn();
      render(<OfferingDrawer offering={manualRow()} offerings={[]} onClose={onClose} onSaved={onSaved} />);
      fireEvent.click(screen.getByTestId('ai-offering-remove'));
      fireEvent.click(screen.getByTestId('ai-offering-remove-confirm'));
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(onSaved).toHaveBeenCalled();
    });

    it('hides Remove for platform and catalog models', () => {
      for (const source of ['platform', 'catalog'] as const) {
        const { unmount } = render(<OfferingDrawer offering={manualRow({ source })} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
        expect(screen.queryByTestId('ai-offering-remove')).toBeNull();
        unmount();
      }
    });
  });

  // The Drawer primitive adds no body padding or scroll: the caller owns both,
  // and the footer must sit outside the scroll area so Save is never clipped.
  it('pads and scrolls its body, with the actions in a footer outside it', () => {
    render(<OfferingDrawer offering={row()} offerings={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    const body = screen.getByTestId('ai-offering-drawer-body');
    expect(body.className).toMatch(/\boverflow-y-auto\b/);
    expect(body.className).toMatch(/\bpx-5\b/);
    const footer = screen.getByTestId('ai-offering-drawer-footer');
    expect(body.contains(footer)).toBe(false);
    expect(footer.contains(screen.getByTestId('ai-offering-save'))).toBe(true);
  });
});

describe('the drawer does not wait for the list', () => {
  const save = () => {
    fireEvent.click(screen.getByTestId('ai-offering-premium'));
    fireEvent.click(screen.getByTestId('ai-offering-save'));
  };
  const remove = () => {
    fireEvent.click(screen.getByTestId('ai-offering-remove'));
    fireEvent.click(screen.getByTestId('ai-offering-remove-confirm'));
  };
  // A refusal is said by runAction, which the drawer hears of afterwards.
  it.each([
    ['saved', save, jsonRes({ id: OFF }), ['closed', 'success', 'read']],
    ['removed', remove, jsonRes({ deleted: true, id: OFF }), ['closed', 'success', 'read']],
    ['changed by someone else', save, jsonRes({ error: 'stale', code: 'stale_write' }, 409), ['error', 'closed', 'read']],
    ['removed by someone else', remove, jsonRes({ error: 'gone', code: 'not_found' }, 404), ['error', 'closed', 'read']],
  ])('%s', async (_what, act, answer, order) => {
    fetchWithAuth.mockResolvedValueOnce(answer);
    const { steps, onClose, onSaved } = inOrder();
    render(<OfferingDrawer offering={row({ id: OFF, connectionId: CONN, funding: 'partner_key', source: 'manual' })} offerings={[]} onClose={onClose} onSaved={onSaved} />);
    act();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    await waitFor(() => expect(steps).toEqual(order));
  });
});
