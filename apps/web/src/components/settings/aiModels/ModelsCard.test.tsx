import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { jsonRes, CONN, GW, GATEWAY_CONNECTION } from './testFixtures';
import { NO_SURFACE_TURNS, OFF, PM, RATES, offeringRow as row, synthRow, snapWith as snap } from './offeringFixtures';

const fetchWithAuth = vi.fn();
vi.mock('../../../stores/auth', () => ({ fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));
const showToast = vi.fn();
vi.mock('../../shared/Toast', () => ({ showToast: (...a: unknown[]) => showToast(...a) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import ModelsCard from './ModelsCard';

beforeEach(() => { fetchWithAuth.mockReset(); showToast.mockReset(); });

describe('ModelsCard', () => {
  it('adds and enables a not-yet-added platform model in one call, toasting the rate', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ id: OFF, enabled: true, updatedAt: '2026-10-01T00:00:00.000Z' }));
    const onChanged = vi.fn();
    render(<ModelsCard snapshot={snap([synthRow({ platformModelId: PM, rates: RATES })])} onChanged={onChanged} />);
    fireEvent.click(screen.getByTestId(`ai-offering-enable-pm-${PM}`));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith(`/ai/models/offerings/platform/${PM}`, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ enabled: true }),
    })));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: expect.stringMatching(/\$3\.00.*\$15\.00/) })));
    expect(onChanged).toHaveBeenCalled();
  });

  it('disables the switch with the reason when the enable gate blocks it', () => {
    render(<ModelsCard snapshot={snap([row({ id: OFF, enableBlocker: 'plan_required' })])} onChanged={vi.fn()} />);
    const toggle = screen.getByTestId(`ai-offering-enable-${OFF}`);
    expect(toggle).toHaveAttribute('aria-disabled', 'true');
    expect(toggle).toHaveAccessibleDescription(/plan/i);
    fireEvent.click(toggle);
    expect(toggle).not.toBeChecked();
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('explains a residency blocker', () => {
    render(<ModelsCard snapshot={snap([row({ id: OFF, enableBlocker: 'residency_unavailable' })])} onChanged={vi.fn()} />);
    expect(screen.getByTestId(`ai-offering-blocker-${OFF}`).textContent).toMatch(/region/i);
  });

  it('a connection problem warns but does not block the switch', () => {
    render(<ModelsCard snapshot={snap([row({ id: OFF, connectionId: CONN, funding: 'partner_key', enableBlocker: 'connection_unavailable' })])} onChanged={vi.fn()} />);
    expect(screen.getByTestId(`ai-offering-enable-${OFF}`)).not.toHaveAttribute('aria-disabled');
    expect(screen.getByTestId(`ai-offering-blocker-${OFF}`)).toBeTruthy();
  });

  it('an already-enabled row stays switch-off-able even if it became blocked', () => {
    render(<ModelsCard snapshot={snap([row({ id: OFF, enabled: true, enableBlocker: 'plan_required' })])} onChanged={vi.fn()} />);
    expect(screen.getByTestId(`ai-offering-enable-${OFF}`)).not.toHaveAttribute('aria-disabled');
  });

  it('disable confirm lists affected surfaces and only then sends force', async () => {
    render(<ModelsCard snapshot={snap([row({ id: OFF, enabled: true, defaultFor: [{ surface: 'chat', level: 'partner', orgId: null }, { surface: 'helper', level: 'org', orgId: 'o1' }] })])} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByTestId(`ai-offering-enable-${OFF}`));
    const dialog = await screen.findByTestId('ai-offering-disable-confirm');
    const surfaces = within(dialog).getByTestId('ai-offering-disable-confirm-surfaces').textContent ?? '';
    expect(surfaces).toMatch(/Chat/);
    expect(surfaces).toMatch(/Breeze Assist/);
    expect(fetchWithAuth).not.toHaveBeenCalled();
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ id: OFF, enabled: false, inUse: [] }));
    fireEvent.click(screen.getByTestId('ai-offering-disable-confirm-submit'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith(`/ai/models/offerings/${OFF}/enabled`, expect.objectContaining({
      body: JSON.stringify({ enabled: false, force: true }),
    })));
  });

  describe('disable confirm: the organizations that use the model', () => {
    const org = (surface: 'chat' | 'helper', orgId: string) => ({ surface, level: 'org' as const, orgId });
    const entry = (surface: 'chat' | 'helper', orgOverrides?: Array<{ id: string; name: string }>) =>
      ({ surface, role: 'default', requiresTools: false, partner: null, orgOverrideCount: orgOverrides?.length ?? 1, orgOverrides });
    const CONTOSO = { id: 'o2', name: 'Contoso' };
    const NORTHWIND = { id: 'o1', name: 'Northwind' };
    const FABRIKAM = { id: 'o3', name: 'Fabrikam' };
    const inUse = [org('chat', 'o1'), org('helper', 'o1'), org('chat', 'o2'), org('chat', 'gone')];
    const surfacesText = async () => within(await screen.findByTestId('ai-offering-disable-confirm')).getByTestId('ai-offering-disable-confirm-surfaces').textContent ?? '';

    it('names each one once, not those with another model, and says how many more there are', async () => {
      const snapshot = { ...snap([row({ id: OFF, enabled: true, defaultFor: inUse })]), defaults: [entry('chat', [CONTOSO, FABRIKAM, NORTHWIND]), entry('helper', [NORTHWIND])] };
      render(<ModelsCard snapshot={snapshot} onChanged={vi.fn()} />);
      fireEvent.click(screen.getByTestId(`ai-offering-enable-${OFF}`));
      const text = await surfacesText();
      expect(text).toContain('Chat, Breeze Assist');
      expect(text).toContain('Organizations with this model as their own default: 3');
      expect(text).toMatch(/ContosoNorthwindand 1 more$/);
      expect(text).not.toContain('Fabrikam');
    });

    it('gives the number alone when the server sends no names', async () => {
      render(<ModelsCard snapshot={{ ...snap([row({ id: OFF, enabled: true, defaultFor: inUse })]), defaults: [entry('chat'), entry('helper')] }} onChanged={vi.fn()} />);
      fireEvent.click(screen.getByTestId(`ai-offering-enable-${OFF}`));
      expect(await surfacesText()).toMatch(/Organizations with this model as their own default: 3$/);
    });

    it('a stale in-use race reads the snapshot again, so that the question can name them', async () => {
      fetchWithAuth.mockResolvedValueOnce(jsonRes({ error: 'in use', code: 'offering_in_use', details: { inUse: [org('helper', 'o1')] } }, 409));
      const offerings = [row({ id: OFF, enabled: true, defaultFor: [] })];
      const onChanged = vi.fn();
      const onPoll = vi.fn();
      const { rerender } = render(<ModelsCard snapshot={snap(offerings)} onChanged={onChanged} onPoll={onPoll} />);
      fireEvent.click(screen.getByTestId(`ai-offering-enable-${OFF}`));
      expect(await surfacesText()).not.toContain('Northwind');
      expect(onPoll).toHaveBeenCalledTimes(1);
      expect(onChanged).not.toHaveBeenCalled();
      rerender(<ModelsCard snapshot={{ ...snap(offerings), defaults: [entry('helper', [NORTHWIND])] }} onChanged={onChanged} onPoll={onPoll} />);
      expect(await surfacesText()).toMatch(/Northwind$/);
    });
  });

  it('disabling a non-default offering sends no force and no confirm', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ id: OFF, enabled: false, inUse: [] }));
    render(<ModelsCard snapshot={snap([row({ id: OFF, enabled: true })])} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByTestId(`ai-offering-enable-${OFF}`));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith(`/ai/models/offerings/${OFF}/enabled`, expect.objectContaining({
      body: JSON.stringify({ enabled: false }),
    })));
    expect(screen.queryByTestId('ai-offering-disable-confirm')).toBeNull();
  });

  it('a stale in-use race (409 offering_in_use) opens the same confirm', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ error: 'in use', code: 'offering_in_use', details: { inUse: [{ surface: 'helper', level: 'org', orgId: 'o1' }] } }, 409));
    render(<ModelsCard snapshot={snap([row({ id: OFF, enabled: true, defaultFor: [] })])} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByTestId(`ai-offering-enable-${OFF}`));
    const dialog = await screen.findByTestId('ai-offering-disable-confirm');
    expect(within(dialog).getByTestId('ai-offering-disable-confirm-surfaces').textContent).toMatch(/Breeze Assist/);
  });

  it('shows price, fast rate, no-price, unverified and lifecycle badges', () => {
    render(<ModelsCard snapshot={snap([
      row({ id: OFF, fastRates: RATES, thinkingMode: 'unknown', lifecycle: 'retired', defaultFor: [{ surface: 'chat', level: 'partner', orgId: null }] }),
      row({ id: 'o2', rates: null }),
    ])} onChanged={vi.fn()} />);
    const price = screen.getByTestId(`ai-offering-price-${OFF}`).textContent ?? '';
    expect(price).toMatch(/\$3\.00/);
    expect(price).toMatch(/Fast/);
    expect(screen.getByTestId('ai-offering-price-o2').textContent).toMatch(/No price/);
    const rowText = screen.getByTestId(`ai-offering-row-${OFF}`).textContent ?? '';
    expect(rowText).toMatch(/unverified/i);
    expect(rowText).toMatch(/retired/i);
  });

  it('groups by connection, platform first, and keeps Details off synthesized rows', () => {
    render(<ModelsCard snapshot={snap([
      row({ id: 'o-conn', connectionId: CONN, funding: 'partner_key', displayName: 'Mine' }),
      synthRow({ platformModelId: PM, displayName: 'Plat' }),
    ])} onChanged={vi.fn()} />);
    const text = screen.getByTestId('ai-models-card').textContent ?? '';
    expect(text.indexOf('Breeze platform')).toBeLessThan(text.indexOf('Anthropic'));
    expect((screen.getByTestId(`ai-offering-edit-pm-${PM}`) as HTMLButtonElement).disabled).toBe(true);
  });

  it('opens the drawer from Details', () => {
    render(<ModelsCard snapshot={snap([row({ id: OFF })])} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByTestId(`ai-offering-edit-${OFF}`));
    expect(screen.getByTestId('ai-offering-drawer')).toBeTruthy();
  });

  it('shows a registry-unavailable 503 as an error toast and does not reload', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ error: 'upgrading', code: 'registry_unavailable' }, 503));
    const onChanged = vi.fn();
    render(<ModelsCard snapshot={snap([row({ id: OFF })])} onChanged={onChanged} />);
    fireEvent.click(screen.getByTestId(`ai-offering-enable-${OFF}`));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringMatching(/upgrad/i) })));
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('shows a registry-busy 503 with the localized try-again message', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ error: 'server text', code: 'registry_busy' }, 503));
    render(<ModelsCard snapshot={snap([row({ id: OFF })])} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByTestId(`ai-offering-enable-${OFF}`));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error', message: 'Another AI configuration change is in progress. Try again in a moment.',
    })));
  });

  describe('gateway (BYO OpenAI-compatible) models', () => {
    const gwSnap = (offerings: ReturnType<typeof row>[], managedBy: 'env' | null = null) =>
      ({ ...snap(offerings), connections: [{ ...GATEWAY_CONNECTION, managedBy }] });
    const gw = (over: Parameters<typeof row>[0] = {}) => row({ id: OFF, connectionId: GW, funding: 'partner_key', source: 'discovered', ...over });

    it.each([
      ['verified', null, /^Verified/],
      ['unverified', null, /Not verified/],
      ['failed', 'Tool call returned no arguments', /Verification failed: Tool call returned no arguments/],
      ['stale', null, /Re-verify: endpoint changed/],
      ['invalid', null, /Verification record unreadable: verify again/],
    ] as const)('shows the %s verification badge', (state, summary, expected) => {
      render(<ModelsCard snapshot={gwSnap([gw({ verification: { state, at: null, harnessVersion: null, summary, surfaces: NO_SURFACE_TURNS } })])} onChanged={vi.fn()} />);
      expect(screen.getByTestId(`ai-model-verification-${OFF}`).textContent).toMatch(expected);
    });

    it('shows no verification badge for a non-gateway offering', () => {
      render(<ModelsCard snapshot={snap([row({ id: OFF })])} onChanged={vi.fn()} />);
      expect(screen.queryByTestId(`ai-model-verification-${OFF}`)).toBeNull();
    });

    it('an unpriced gateway model disables its switch and says to set a price', () => {
      render(<ModelsCard snapshot={gwSnap([gw({ rates: null, priceSource: null, enableBlocker: 'unpriced', verification: { state: 'unverified', at: null, harnessVersion: null, summary: null, surfaces: NO_SURFACE_TURNS } })])} onChanged={vi.fn()} />);
      expect(screen.getByTestId(`ai-offering-enable-${OFF}`)).toHaveAttribute('aria-disabled', 'true');
      expect(screen.getByTestId(`ai-offering-blocker-${OFF}`).textContent).toBe('Set a price to enable');
    });

    it('offers Add model on a gateway connection (even with no models yet) and opens the manual form', () => {
      render(<ModelsCard snapshot={gwSnap([])} onChanged={vi.fn()} />);
      fireEvent.click(screen.getByTestId(`ai-models-add-manual-${GW}`));
      expect(screen.getByTestId('ai-manual-model-id')).toBeTruthy();
    });

    it('opens the drawer read-only for an env-managed connection and editable otherwise', () => {
      const { unmount } = render(<ModelsCard snapshot={gwSnap([gw()], 'env')} onChanged={vi.fn()} />);
      fireEvent.click(screen.getByTestId(`ai-offering-edit-${OFF}`));
      expect(screen.getByTestId('ai-offering-env-managed')).toBeTruthy();
      unmount();
      render(<ModelsCard snapshot={gwSnap([gw()])} onChanged={vi.fn()} />);
      fireEvent.click(screen.getByTestId(`ai-offering-edit-${OFF}`));
      expect(screen.queryByTestId('ai-offering-env-managed')).toBeNull();
    });

    it('does not offer Add model on a non-gateway connection or an env-managed one', () => {
      const { unmount } = render(<ModelsCard snapshot={snap([row({ id: OFF, connectionId: CONN, funding: 'partner_key' })])} onChanged={vi.fn()} />);
      expect(screen.queryByTestId(`ai-models-add-manual-${CONN}`)).toBeNull();
      unmount();
      render(<ModelsCard snapshot={gwSnap([gw()], 'env')} onChanged={vi.fn()} />);
      expect(screen.queryByTestId(`ai-models-add-manual-${GW}`)).toBeNull();
    });
  });
});

describe('a saved model, before the list was read again', () => {
  const gateway = (over = {}) => row({ id: OFF, connectionId: GW, funding: 'partner_key', updatedAt: '2026-10-01T00:00:00.000Z', ...over });
  const snapshot = (over = {}) => ({ ...snap([gateway(over)]), connections: [GATEWAY_CONNECTION] });
  const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });

  it('opened again, its drawer waits for the read and shows what was saved', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({ id: OFF }));
    let finish!: () => void;
    const onChanged = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const view = render(<ModelsCard snapshot={snapshot()} onChanged={onChanged} />);
    fireEvent.click(screen.getByTestId(`ai-offering-edit-${OFF}`));
    type('ai-offering-display-name', 'New name');
    fireEvent.click(screen.getByTestId('ai-offering-save'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(screen.queryByTestId('ai-offering-drawer')).toBeNull();

    fireEvent.click(screen.getByTestId(`ai-offering-edit-${OFF}`));
    await act(async () => {});
    expect(screen.queryByTestId('ai-offering-drawer')).toBeNull();
    view.rerender(<ModelsCard snapshot={snapshot({ displayNameOverride: 'New name', updatedAt: '2026-10-02T00:00:00.000Z' })} onChanged={onChanged} />);
    await act(async () => finish());
    expect(screen.getByTestId('ai-offering-display-name')).toHaveValue('New name');
    expect(screen.getByTestId('ai-offering-save')).toBeDisabled();
  });

  it('a second model can be added while the list is still being read', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({ id: OFF }, 201));
    const onChanged = vi.fn(() => new Promise<void>(() => {}));
    render(<ModelsCard snapshot={snapshot()} onChanged={onChanged} />);
    fireEvent.click(screen.getByTestId(`ai-models-add-manual-${GW}`));
    type('ai-manual-model-id', 'm1');
    fireEvent.click(screen.getByTestId('ai-manual-model-save'));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(screen.queryByTestId('ai-manual-model-drawer')).toBeNull();
    fireEvent.click(screen.getByTestId(`ai-models-add-manual-${GW}`));
    expect(screen.getByTestId('ai-manual-model-id')).toHaveValue('');
  });
  it('a question about a model closes with the answer, and the next one can be answered while the first read still runs', async () => {
    const SECOND = '99999999-9999-4999-8999-999999999999';
    const chat = [{ surface: 'chat' as const, level: 'partner' as const, orgId: null }];
    const rows = (first: boolean) => snap([
      row({ id: OFF, enabled: first, defaultFor: chat }), row({ id: SECOND, enabled: true, defaultFor: chat, displayName: 'Second model' }),
    ]);
    fetchWithAuth.mockImplementation(async () => jsonRes({ id: OFF, enabled: false, inUse: [] }));
    const ends: Array<() => void> = [];
    const onChanged = vi.fn(() => new Promise<void>((resolve) => { ends.push(resolve); }));
    const view = render(<ModelsCard snapshot={rows(true)} onChanged={onChanged} />);
    fireEvent.click(screen.getByTestId(`ai-offering-enable-${OFF}`));
    const confirm = await screen.findByTestId('ai-offering-disable-confirm-submit');
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.queryByTestId('ai-offering-disable-confirm')).toBeNull());
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(ends).toHaveLength(1);
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    // The switch still has the old position, so it is not free to click.
    expect(screen.getByTestId(`ai-offering-enable-${OFF}`)).toHaveAttribute('aria-disabled', 'true');

    fireEvent.click(screen.getByTestId(`ai-offering-enable-${SECOND}`));
    const next = await screen.findByTestId('ai-offering-disable-confirm-submit');
    expect(next).not.toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(next);
    await waitFor(() => expect(ends).toHaveLength(2));
    expect(screen.queryByTestId('ai-offering-disable-confirm')).toBeNull();
    // The end of the first read frees its own switch only.
    view.rerender(<ModelsCard snapshot={rows(false)} onChanged={onChanged} />);
    await act(async () => ends[0]!());
    expect(screen.getByTestId(`ai-offering-enable-${OFF}`)).not.toHaveAttribute('aria-disabled');
    expect(screen.getByTestId(`ai-offering-enable-${SECOND}`)).toHaveAttribute('aria-disabled', 'true');
  });

  describe('the focus after a model was turned off', () => {
    const chat = [{ surface: 'chat' as const, level: 'partner' as const, orgId: null }];
    const toggle = () => screen.getByTestId(`ai-offering-enable-${OFF}`);
    const turnOff = async (answer: Response, onChanged: () => Promise<void>) => {
      fetchWithAuth.mockResolvedValue(answer);
      const view = render(<ModelsCard snapshot={snap([row({ id: OFF, enabled: true, defaultFor: chat })])} onChanged={onChanged} />);
      // Not every browser focuses a pressed checkbox, so nothing here does it either.
      fireEvent.click(toggle());
      fireEvent.click(await screen.findByTestId('ai-offering-disable-confirm-submit'));
      await waitFor(() => expect(showToast).toHaveBeenCalled());
      return view;
    };

    it.each([['can be turned on again', null], ['cannot be turned on again', 'plan_required' as const]])('is on its switch, which takes no press while it is read, also when it %s', async (_name, enableBlocker) => {
      let end!: () => void;
      const view = await turnOff(jsonRes({ id: OFF, enabled: false, inUse: [] }), () => new Promise<void>((resolve) => { end = resolve; }));
      await waitFor(() => expect(screen.queryByTestId('ai-offering-disable-confirm')).toBeNull());
      expect(toggle()).toHaveFocus();
      expect(toggle()).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(toggle());
      expect(screen.queryByTestId('ai-offering-disable-confirm')).toBeNull();
      expect(fetchWithAuth).toHaveBeenCalledTimes(1);

      view.rerender(<ModelsCard snapshot={snap([row({ id: OFF, enabled: false, enableBlocker })])} onChanged={vi.fn()} />);
      await act(async () => end());
      expect(toggle()).toHaveFocus();
      expect(toggle()).not.toBeChecked();
      if (enableBlocker) expect(toggle()).toHaveAttribute('aria-disabled', 'true');
      else expect(toggle()).not.toHaveAttribute('aria-disabled');
    });

    it('is on its switch when the change was refused and the question is closed', async () => {
      await turnOff(jsonRes({ error: 'x' }, 500), vi.fn());
      await waitFor(() => expect(screen.getByTestId('ai-offering-disable-confirm-submit')).toHaveAttribute('aria-disabled', 'false'));
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(toggle()).toHaveFocus();
      expect(toggle()).not.toHaveAttribute('aria-disabled');
    });
  });

  it('a refused change keeps the question', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({ error: 'x' }, 500));
    const onChanged = vi.fn();
    render(<ModelsCard snapshot={snap([row({ id: OFF, enabled: true, defaultFor: [{ surface: 'chat', level: 'partner', orgId: null }] })])} onChanged={onChanged} />);
    fireEvent.click(screen.getByTestId(`ai-offering-enable-${OFF}`));
    fireEvent.click(await screen.findByTestId('ai-offering-disable-confirm-submit'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(screen.getByTestId('ai-offering-disable-confirm')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('ai-offering-disable-confirm-submit')).toHaveAttribute('aria-disabled', 'false'));
    expect(onChanged).not.toHaveBeenCalled();
  });

  // jsdom has no layout: the classes stand for it.
  it('a long name of a model or of a connection breaks instead of making the page wider', () => {
    const long = 'example/a-very-long-name-of-a-model-without-a-place-to-break'.repeat(2);
    // The reason of a failed check often quotes the name.
    const verification = { state: 'failed' as const, at: null, harnessVersion: null, summary: long, surfaces: NO_SURFACE_TURNS };
    const snapshot = { ...snap([row({ id: OFF, connectionId: GW, displayName: long, verification })]), connections: [{ ...GATEWAY_CONNECTION, name: `${long}-gateway` }] };
    render(<ModelsCard snapshot={snapshot} onChanged={vi.fn()} />);
    expect(screen.getByText(long)).toHaveClass('min-w-0', 'break-words');
    expect(screen.getByRole('heading', { name: `${long}-gateway` })).toHaveClass('min-w-0', 'break-words');
    expect(screen.getByTestId(`ai-model-verification-${OFF}`)).toHaveTextContent(long);
    expect(screen.getByTestId(`ai-model-verification-${OFF}`)).toHaveClass('min-w-0', 'break-words');
  });
});
