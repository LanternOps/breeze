import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({ fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import StripePaymentsIntegration from './StripePaymentsIntegration';
import { expectReady, expectWaiting, held } from '../../testUtils/waitingButton';

const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const connected = {
  status: 'connected',
  stripeAccountId: 'acct_1ABCDEFG',
  livemode: true,
  last4: 'Zz9q',
  defaultCurrency: 'EUR',
  accountCountry: 'DE',
  accountRefreshedAt: '2026-08-20T10:00:00.000Z',
};

beforeEach(() => {
  fetchWithAuth.mockReset();
  showToast.mockReset();
});

describe('StripePaymentsIntegration — account currency cache (#3777)', () => {
  it('shows the cached settlement currency + country on the connected row', async () => {
    fetchWithAuth.mockImplementation(async () => json(connected));
    render(<StripePaymentsIntegration />);
    const cell = await screen.findByTestId('stripe-connect-currency');
    expect(cell.textContent).toContain('EUR');
    expect(cell.textContent).toContain('DE');
    expect(screen.getByTestId('stripe-connect-refresh-button')).toBeInTheDocument();
  });

  it('shows a loud error when refund/dispute reconciliation cannot poll Stripe', async () => {
    fetchWithAuth.mockImplementation(async () => json({
      ...connected,
      reconciliation: { state: 'error', lastPolledAt: null, error: 'Events read permission denied' },
    }));
    render(<StripePaymentsIntegration />);
    const banner = await screen.findByTestId('stripe-reconciliation-error');
    expect(banner.textContent).toContain('Events read permission denied');
    expect(banner.textContent).toContain('read Events');
  });

  it('shows the not-cached copy when the API has no default currency yet', async () => {
    fetchWithAuth.mockImplementation(async () =>
      json({ ...connected, defaultCurrency: null, accountCountry: null, accountRefreshedAt: null }),
    );
    render(<StripePaymentsIntegration />);
    const cell = await screen.findByTestId('stripe-connect-currency');
    expect(cell.textContent).toContain('Currency not cached yet');
    expect(cell.textContent).not.toContain('EUR');
  });

  it('Refresh POSTs /partner/stripe-connect/refresh, then re-loads the status', async () => {
    let refreshed = false;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/partner/stripe-connect/refresh' && init?.method === 'POST') {
        refreshed = true;
        return json({ defaultCurrency: 'GBP', accountCountry: 'GB', accountRefreshedAt: '2026-08-22T00:00:00.000Z' });
      }
      if (url === '/partner/stripe-connect') {
        return json(refreshed ? { ...connected, defaultCurrency: 'GBP', accountCountry: 'GB' } : connected);
      }
      return json({});
    });
    render(<StripePaymentsIntegration />);
    expect((await screen.findByTestId('stripe-connect-currency')).textContent).toContain('EUR');

    fireEvent.click(screen.getByTestId('stripe-connect-refresh-button'));

    await waitFor(() => {
      expect(fetchWithAuth).toHaveBeenCalledWith(
        '/partner/stripe-connect/refresh',
        expect.objectContaining({ method: 'POST' }),
      );
    });
    await waitFor(() => expect(screen.getByTestId('stripe-connect-currency').textContent).toContain('GBP'));
    // Two status loads: mount + post-refresh.
    expect(fetchWithAuth.mock.calls.filter((c) => c[0] === '/partner/stripe-connect').length).toBe(2);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('surfaces a refresh failure as an error toast and keeps the cached value', async () => {
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/partner/stripe-connect/refresh' && init?.method === 'POST') {
        return json({ error: 'Stripe unreachable' }, false, 502);
      }
      return json(connected);
    });
    render(<StripePaymentsIntegration />);
    await screen.findByTestId('stripe-connect-currency');
    fireEvent.click(screen.getByTestId('stripe-connect-refresh-button'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(screen.getByTestId('stripe-connect-currency').textContent).toContain('EUR');
  });

  it('a transient refresh failure (cacheState=stale) keeps the cached value and says so (review F4)', async () => {
    fetchWithAuth.mockImplementation(async () =>
      json({ ...connected, cacheState: 'stale', stale: true, error: { code: 'STRIPE_UNAVAILABLE', message: 'Could not reach Stripe right now — try again in a moment.' } }),
    );
    render(<StripePaymentsIntegration />);
    const cell = await screen.findByTestId('stripe-connect-currency');
    expect(cell.textContent).toContain('EUR');
    expect(screen.getByTestId('stripe-connect-stale').textContent).toContain('could not be reached');
    expect(screen.queryByTestId('stripe-connect-reconnect-required')).not.toBeInTheDocument();
  });

  it('a revoked/unreadable key (status=reconnect_required) is NOT shown as connected — prompts for a new key (review F4)', async () => {
    fetchWithAuth.mockImplementation(async () =>
      json({
        ...connected,
        status: 'reconnect_required',
        cacheState: 'reconnect_required',
        stale: true,
        error: { code: 'INVALID_STRIPE_KEY', message: 'Stripe rejected the stored key — reconnect Stripe.' },
      }),
    );
    render(<StripePaymentsIntegration />);
    const banner = await screen.findByTestId('stripe-connect-reconnect-required');
    expect(banner.textContent).toContain('Zz9q');
    expect(banner.textContent).toContain('Stripe rejected the stored key');
    // The key form is offered and the "connected" account row is not...
    expect(screen.getByTestId('stripe-key-input')).toBeInTheDocument();
    expect(screen.queryByTestId('stripe-connect-currency')).not.toBeInTheDocument();
    // ...but Refresh and Disconnect stay reachable: reconnect_required can be a
    // false positive, and hiding them leaves no in-page recovery (review F3).
    expect(screen.getByTestId('stripe-connect-refresh-button')).toBeInTheDocument();
    expect(screen.getByTestId('stripe-disconnect-button')).toBeInTheDocument();
  });

  it('Refresh from a reconnect_required panel re-checks and recovers to connected (review F3)', async () => {
    let rechecked = false;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/partner/stripe-connect/refresh' && init?.method === 'POST') {
        rechecked = true;
        return json({ ...connected, cacheState: 'fresh' });
      }
      if (url === '/partner/stripe-connect') {
        return json(
          rechecked
            ? connected
            : {
                ...connected,
                status: 'reconnect_required',
                cacheState: 'reconnect_required',
                error: { code: 'INVALID_STRIPE_KEY', message: 'Stripe rejected the stored key — reconnect Stripe.' },
              },
        );
      }
      return json({});
    });
    render(<StripePaymentsIntegration />);
    await screen.findByTestId('stripe-connect-reconnect-required');

    fireEvent.click(screen.getByTestId('stripe-connect-refresh-button'));

    await waitFor(() =>
      expect(fetchWithAuth).toHaveBeenCalledWith('/partner/stripe-connect/refresh', expect.objectContaining({ method: 'POST' })),
    );
    await waitFor(() => expect(screen.queryByTestId('stripe-connect-reconnect-required')).not.toBeInTheDocument());
    expect(screen.getByTestId('stripe-connect-currency').textContent).toContain('EUR');
  });
});

it('Disconnect asks first and says what goes with it', async () => {
  fetchWithAuth.mockImplementation(async () => json(connected));
  const deletes = () => fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'DELETE');
  render(<StripePaymentsIntegration />);
  fireEvent.click(await screen.findByTestId('stripe-disconnect-button'));
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toHaveTextContent(/stored key/i);
  expect(deletes()).toHaveLength(0);
  fireEvent.click(screen.getByTestId('stripe-disconnect-confirm'));
  await waitFor(() => expect(deletes()).toHaveLength(1));
});

describe('StripePaymentsIntegration: the field for the key has a label (#14905)', () => {
  it.each([
    ['without a connection', { status: 'disconnected' }],
    ['with a key that no longer works', { status: 'reconnect_required', last4: 'Zz9q' }],
  ])('%s', async (_name, answer) => {
    fetchWithAuth.mockImplementation(async () => json(answer));
    render(<StripePaymentsIntegration />);
    const field = await screen.findByTestId('stripe-key-input');
    expect(screen.getByLabelText('Stripe key')).toBe(field);
    await userEvent.setup().click(screen.getByText('Stripe key'));
    expect(document.activeElement).toBe(field);
  });
});

describe('StripePaymentsIntegration: the keyboard keeps its place', () => {
  /** Answers every read with `state.now`, and every change when the test says so. */
  const serve = (now: object) => {
    const state = { now };
    const change = held<Response>();
    fetchWithAuth.mockImplementation((_url: string, init?: RequestInit) => (init?.method ? change.promise : Promise.resolve(json(state.now))));
    const sent = () => fetchWithAuth.mock.calls.filter(([, init]) => init?.method);
    return { state, change, sent };
  };
  const disconnect = async () => {
    const button = await screen.findByTestId('stripe-disconnect-button');
    button.focus();
    fireEvent.click(button);
    await screen.findByRole('dialog');
    return button;
  };

  it('Disconnect: two presses in one moment send one request', async () => {
    const { change, sent } = serve(connected);
    render(<StripePaymentsIntegration />);
    const button = await disconnect();
    const confirm = screen.getByTestId('stripe-disconnect-confirm');
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    fireEvent.click(button);
    expect(screen.queryByTestId('stripe-disconnect-confirm')).toBeNull();
    expect(sent()).toHaveLength(1);
    await act(async () => change.answer(json({})));
    expect(sent()).toHaveLength(1);
  });

  it('Disconnect keeps the focus, which then goes to the heading of the card', async () => {
    const { state, change } = serve(connected);
    render(<StripePaymentsIntegration />);
    const button = await disconnect();
    fireEvent.click(screen.getByTestId('stripe-disconnect-confirm'));
    await waitFor(() => expect(button).toHaveFocus());
    expectWaiting(button);
    state.now = { status: 'disconnected' };
    await act(async () => change.answer(json({})));
    await screen.findByTestId('stripe-key-input');
    await waitFor(() => expect(screen.getByRole('heading', { level: 2 })).toHaveFocus());
  });

  it('Disconnect that fails leaves the focus on it', async () => {
    const { change } = serve(connected);
    render(<StripePaymentsIntegration />);
    const button = await disconnect();
    fireEvent.click(screen.getByTestId('stripe-disconnect-confirm'));
    await waitFor(() => expect(button).toHaveFocus());
    await act(async () => change.answer(json({ error: 'no' }, false)));
    expectReady(button);
    expect(button).toHaveFocus();
  });

  it('Refresh stays where it is while it works and while the card is read again', async () => {
    const { change, sent } = serve(connected);
    render(<StripePaymentsIntegration />);
    const button = await screen.findByTestId('stripe-connect-refresh-button');
    button.focus();
    fireEvent.click(button);
    fireEvent.click(button);
    expect(sent()).toHaveLength(1);
    expectWaiting(button);
    await act(async () => change.answer(json({})));
    await waitFor(() => expectReady(screen.getByTestId('stripe-connect-refresh-button')));
    expect(screen.getByTestId('stripe-connect-refresh-button')).toBe(button);
    expect(button).toHaveFocus();
  });

  it('Save key keeps the focus, and Enter in the field sends nothing more', async () => {
    const { state, change, sent } = serve({ status: 'disconnected' });
    render(<StripePaymentsIntegration />);
    const field = await screen.findByTestId('stripe-key-input');
    const button = screen.getByTestId('stripe-key-save-button');
    expect(button).toBeDisabled();
    fireEvent.change(field, { target: { value: 'rk_test_example' } });
    button.focus();
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.submit(field.closest('form')!);
    expect(sent()).toHaveLength(1);
    expectWaiting(button);
    state.now = connected;
    await act(async () => change.answer(json({})));
    await screen.findByTestId('stripe-disconnect-button');
    await waitFor(() => expect(screen.getByRole('heading', { level: 2 })).toHaveFocus());
  });
});

describe('StripePaymentsIntegration — the link to the Stripe dashboard', () => {
  it('ends its sentence with a full stop right behind the link', async () => {
    fetchWithAuth.mockImplementation(async () => json({ status: 'disconnected' }));
    render(<StripePaymentsIntegration />);
    const link = await screen.findByRole('link', { name: 'Stripe dashboard' });
    expect(link.parentElement!.textContent).toMatch(/in your Stripe dashboard\.$/);
  });

  it('has no space at the end of the link in any language', () => {
    const locales = join(__dirname, '../../locales');
    const languages = readdirSync(locales, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => name);
    expect(languages).toHaveLength(8);
    const names = languages.map((language) => [language, JSON.parse(readFileSync(join(locales, language, 'integrations.json'), 'utf8')).stripePaymentsIntegration.stripeDashboard as string]);
    expect(names.filter(([, name]) => name !== name!.trim())).toEqual([]);
  });
});
