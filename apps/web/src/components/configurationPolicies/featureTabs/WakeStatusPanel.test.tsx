import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const m = vi.hoisted(() => ({
  fetch: vi.fn(),
  runAction: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('@/stores/auth', () => ({ registerOrgIdProvider: vi.fn(), useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { permissions: [{ resource: '*', action: '*' }] }, tokens: null }), fetchWithAuth: (...a: unknown[]) => m.fetch(...a) }));
vi.mock('../../shared/Toast', () => ({ showToast: (...a: unknown[]) => m.toast(...a) }));
vi.mock('@/lib/runAction', async () => {
  const actual = await vi.importActual<typeof import('@/lib/runAction')>('@/lib/runAction');
  return {
    ...actual,
    runAction: (opts: { request: () => Promise<Response> }) => {
      m.runAction(opts);
      return opts.request().then((r) => r.json());
    },
  };
});

import WakeStatusPanel from './WakeStatusPanel';
import { FeatureReadOnlyContext } from './featureEditing';

const row = (over: Record<string, unknown> = {}) => ({
  deviceId: 'dev-1', hostname: 'host-1', osType: 'windows', status: 'offline',
  state: 'ready', reasonCodes: [], vendor: 'dell', model: 'OptiPlex 7090',
  lastAttempt: null, consecutiveTimeouts: 0, testWakeAllowed: false, show: true, mode: 'always',
  ...over,
});

const page = (rows: unknown[], over: Record<string, unknown> = {}) => ({
  data: rows, counts: { ready: rows.length }, total: rows.length, page: 1, limit: 25, scanned: rows.length, capped: false, ...over,
});

const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });

function load(body: unknown) {
  m.fetch.mockImplementation(async (url: string, init?: { method?: string }) => {
    if (init?.method === 'POST') return ok({ ok: true });
    return ok(body);
  });
}

describe('WakeStatusPanel', () => {
  beforeEach(() => {
    m.fetch.mockReset();
    m.runAction.mockReset();
    m.toast.mockReset();
  });

  it('each device opens its record', async () => {
    load(page([row()]));
    render(<WakeStatusPanel policyId="p1" />);
    expect(await screen.findByRole('link', { name: 'host-1' })).toHaveAttribute('href', '/devices/dev-1');
  });

  it('groups the digits of a large number of devices', async () => {
    load(page([row()], { counts: { ready: 1283, unknown: 1 }, total: 1284 }));
    render(<WakeStatusPanel policyId="p1" />);
    expect(await screen.findByTestId('wake-chip-all')).toHaveTextContent('All (1,284)');
    expect(screen.getByTestId('wake-chip-ready')).toHaveTextContent('(1,283)');
  });

  it('each device has its menu', async () => {
    load(page([row(), row({ deviceId: 'dev-2', hostname: 'host-2' })]));
    render(<WakeStatusPanel policyId="p1" />);
    expect(await screen.findByRole('button', { name: 'Actions for host-1' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Actions for host-2' })).toBeInTheDocument();
  });

  describe('a status that could not be read', () => {
    const fault = async () => ({ ok: false, status: 500, json: async () => ({}) });
    const EMPTY = 'No devices governed by this policy match.';

    it.each([
      ['a server fault', fault],
      ['a network error', async () => { throw new TypeError('Failed to fetch'); }],
    ])('%s is said with a Retry that reads it again', async (_name, failure) => {
      m.fetch.mockImplementation(failure);
      render(<WakeStatusPanel policyId="p1" />);
      await screen.findByTestId('wake-status-failed');
      expect(screen.queryByText(EMPTY)).toBeNull();
      // No "All (0)" either: the counts are not known.
      expect(screen.queryByTestId('wake-chip-all')).toBeNull();
      load(page([row()]));
      fireEvent.click(screen.getByTestId('wake-status-failed-retry'));
      expect(await screen.findByText('host-1')).toBeTruthy();
      expect(screen.queryByTestId('wake-status-failed')).toBeNull();
      expect(m.fetch).toHaveBeenCalledTimes(2);
    });

    it('a refusal says that access is missing, without Retry', async () => {
      m.fetch.mockImplementation(async () => ({ ok: false, status: 403, json: async () => ({}) }));
      render(<WakeStatusPanel policyId="p1" />);
      await screen.findByTestId('wake-status-failed');
      expect(screen.queryByTestId('wake-status-failed-retry')).toBeNull();
    });

    it('drops the rows of another filter, and the way back stays', async () => {
      load(page([row()], { counts: { ready: 1, blocked: 2 } }));
      render(<WakeStatusPanel policyId="p1" />);
      await screen.findByText('host-1');
      m.fetch.mockImplementation(fault);
      fireEvent.click(screen.getByTestId('wake-chip-blocked'));
      await screen.findByTestId('wake-status-failed');
      expect(screen.queryByText('host-1')).toBeNull();
      load(page([row()]));
      fireEvent.click(screen.getByTestId('wake-chip-all'));
      expect(await screen.findByText('host-1')).toBeTruthy();
    });

    it('drops the rows of another page', async () => {
      load(page([row()], { total: 50 }));
      render(<WakeStatusPanel policyId="p1" />);
      await screen.findByText('host-1');
      m.fetch.mockImplementation(fault);
      fireEvent.click(screen.getByTestId('wake-page-next'));
      await screen.findByTestId('wake-status-failed');
      expect(screen.queryByText('host-1')).toBeNull();
      expect(screen.getByTestId('wake-page-prev')).toBeTruthy();
    });

    it('Next on the last page keeps the focus, looks switched off and does nothing', async () => {
      m.fetch.mockImplementation(async (url: string) => ok(page([row({ hostname: String(url).includes('page=2') ? 'host-two' : 'host-1' })], { total: 50 })));
      render(<WakeStatusPanel policyId="p1" />);
      await screen.findByText('host-1');
      const next = screen.getByTestId('wake-page-next');
      next.focus();
      fireEvent.click(next);
      await screen.findByText('host-two');
      expect(next).toBeEnabled();
      expect(next).toHaveAttribute('aria-disabled', 'true');
      expect(next).toHaveFocus();
      const reads = m.fetch.mock.calls.length;
      fireEvent.click(next);
      await act(async () => {});
      expect(m.fetch).toHaveBeenCalledTimes(reads);
      expect(screen.getByTestId('wake-page-prev')).not.toHaveAttribute('aria-disabled');
    });

    it('keeps the rows of the same question under a notice with Retry', async () => {
      const flagged = row({ consecutiveTimeouts: 3 });
      load(page([flagged]));
      render(<WakeStatusPanel policyId="p1" />);
      await screen.findByText('host-1');
      m.fetch.mockImplementation(async (url: string) => (String(url).endsWith('/allow') ? ok({}) : fault()));
      fireEvent.click(screen.getByTestId('wake-allow-dev-1'));
      const notice = await screen.findByTestId('wake-status-stale');
      expect(screen.getByText('host-1')).toBeTruthy();
      load(page([row({ hostname: 'host-new' })]));
      fireEvent.click(notice.querySelector('button')!);
      expect(await screen.findByText('host-new')).toBeTruthy();
      expect(screen.queryByTestId('wake-status-stale')).toBeNull();
    });

    it('an action that ends after the page was turned reads the page on screen', async () => {
      let allowed!: (r: unknown) => void;
      m.fetch.mockImplementation((url: string) => {
        if (String(url).endsWith('/allow')) return new Promise((resolve) => { allowed = resolve; });
        return Promise.resolve(ok(String(url).includes('page=2') ? page([row({ hostname: 'host-two' })], { total: 50, page: 2 }) : page([row({ consecutiveTimeouts: 3 })], { total: 50 })));
      });
      render(<WakeStatusPanel policyId="p1" />);
      await screen.findByText('host-1');
      fireEvent.click(screen.getByTestId('wake-allow-dev-1'));
      fireEvent.click(screen.getByTestId('wake-page-next'));
      await screen.findByText('host-two');
      await act(async () => { allowed(ok({})); });
      expect(screen.getByText('host-two')).toBeTruthy();
      expect(String(m.fetch.mock.calls.at(-1)![0])).toContain('page=2');
    });

    it('an older answer never replaces a newer one', async () => {
      load(page([row()], { counts: { ready: 1, blocked: 1 } }));
      render(<WakeStatusPanel policyId="p1" />);
      await screen.findByText('host-1');
      let late!: (r: unknown) => void;
      m.fetch.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
      fireEvent.click(screen.getByTestId('wake-chip-blocked'));
      load(page([row({ hostname: 'host-all' })]));
      fireEvent.click(screen.getByTestId('wake-chip-all'));
      await screen.findByText('host-all');
      await act(async () => { late(ok(page([row({ hostname: 'host-late' })]))); });
      expect(screen.queryByText('host-late')).toBeNull();
      expect(screen.getByText('host-all')).toBeTruthy();
    });
  });

  // Observe-first amendment §2: "Observing (vendor)" with interface and code.
  it('shows Observing with the vendor, interface and error code, and no values', async () => {
    load(page([
      row({
        deviceId: 'a', hostname: 'host-a', state: 'unproven', reasonCodes: ['vendor_observe_only'], vendor: 'hp',
        observation: { vendor: 'hp', interface: 'absent', errorCode: '0x8004100E' },
      }),
      row({ deviceId: 'b', hostname: 'host-b', vendor: 'lenovo', observation: { vendor: 'lenovo', interface: 'present', errorCode: null } }),
      row({ deviceId: 'c', hostname: 'host-c', observation: null }),
      row({ deviceId: 'd', hostname: 'host-d' }),
    ]));
    render(<WakeStatusPanel policyId="p1" />);
    await screen.findByText('host-a');
    const a = screen.getByTestId('wake-observing-a').textContent ?? '';
    expect(a).toContain('Observing');
    expect(a).toContain('HP');
    expect(a).toContain('interface not present');
    expect(a).toContain('0x8004100E');
    const b = screen.getByTestId('wake-observing-b').textContent ?? '';
    expect(b).toContain('Lenovo');
    expect(b).toContain('interface present');
    expect(screen.queryByTestId('wake-observing-c')).toBeNull();
    expect(screen.queryByTestId('wake-observing-d')).toBeNull();
    expect(document.body.textContent).toContain('Observing vendor firmware (read only)');
  });

  it('says "came online", never "woke"', async () => {
    load(page([row({ lastAttempt: { outcome: 'came_online', refusalCode: null, at: '2026-11-15T10:00:00.000Z' } })]));
    render(<WakeStatusPanel policyId="p1" />);
    await screen.findByText('host-1');
    const text = document.body.textContent ?? '';
    expect(text.toLowerCase()).toContain('came online');
    expect(text.toLowerCase()).not.toMatch(/\bwoke\b/);
  });

  it('shows test wake only when testWakeAllowed', async () => {
    load(page([
      row({ deviceId: 'a', hostname: 'host-a', state: 'unproven', mode: 'verified', show: false, testWakeAllowed: true }),
      row({ deviceId: 'b', hostname: 'host-b' }),
    ]));
    render(<WakeStatusPanel policyId="p1" />);
    await screen.findByText('host-a');
    expect(screen.getByTestId('wake-test-a')).toBeTruthy();
    expect(screen.queryByTestId('wake-test-b')).toBeNull();
  });

  it('sends the test wake through runAction to the device command route', async () => {
    load(page([row({ deviceId: 'a', hostname: 'host-a', state: 'unproven', mode: 'verified', show: false, testWakeAllowed: true })]));
    render(<WakeStatusPanel policyId="p1" />);
    await screen.findByText('host-a');
    fireEvent.click(screen.getByTestId('wake-test-a'));
    await waitFor(() => expect(m.runAction).toHaveBeenCalledTimes(1));
    const post = m.fetch.mock.calls.find((c) => c[1]?.method === 'POST')!;
    expect(post[0]).toBe('/devices/a/commands');
    expect(JSON.parse(post[1].body)).toEqual({ type: 'wake', payload: { testWake: true } });
  });

  it('offers "allow wake again" only from 3 consecutive timeouts, via runAction', async () => {
    load(page([
      row({ deviceId: 'a', hostname: 'host-a', consecutiveTimeouts: 3 }),
      row({ deviceId: 'b', hostname: 'host-b', consecutiveTimeouts: 2 }),
    ]));
    render(<WakeStatusPanel policyId="p1" />);
    await screen.findByText('host-a');
    expect(screen.queryByTestId('wake-allow-b')).toBeNull();
    fireEvent.click(screen.getByTestId('wake-allow-a'));
    await waitFor(() => expect(m.runAction).toHaveBeenCalledTimes(1));
    const post = m.fetch.mock.calls.find((c) => c[1]?.method === 'POST')!;
    expect(post[0]).toBe('/configuration-policies/p1/wake-status/a/allow');
  });

  it('flags repeated timeouts even under always', async () => {
    load(page([row({ deviceId: 'a', hostname: 'host-a', mode: 'always', show: true, consecutiveTimeouts: 4 })]));
    render(<WakeStatusPanel policyId="p1" />);
    await screen.findByText('host-a');
    expect(screen.getByTestId('wake-flagged-a')).toBeTruthy();
  });

  it('shows the laptop and Modern Standby advisory', async () => {
    load(page([row()]));
    render(<WakeStatusPanel policyId="p1" />);
    await screen.findByText('host-1');
    const advisory = screen.getByTestId('wake-advisory').textContent ?? '';
    expect(advisory).toMatch(/laptop/i);
    expect(advisory).toMatch(/Modern Standby/i);
  });

  it('says so when the scan was capped', async () => {
    load(page([row()], { capped: true, scanned: 5000 }));
    render(<WakeStatusPanel policyId="p1" />);
    await screen.findByText('host-1');
    expect(screen.getByTestId('wake-capped-note').textContent).toContain('5000');
  });

  it('a count chip filters by state', async () => {
    load(page([row()], { counts: { ready: 1, unproven: 2 } }));
    render(<WakeStatusPanel policyId="p1" />);
    await screen.findByText('host-1');
    fireEvent.click(screen.getByTestId('wake-chip-unproven'));
    await waitFor(() => {
      const urls = m.fetch.mock.calls.map((c) => String(c[0]));
      expect(urls.some((u) => u.includes('state=unproven'))).toBe(true);
    });
  });

  it('a read-only viewer gets no wake action controls (#12469)', async () => {
    const rows = [
      row({ deviceId: 'a', hostname: 'host-a', state: 'unproven', mode: 'verified', show: false, testWakeAllowed: true, consecutiveTimeouts: 3 }),
    ];
    load(page(rows));
    const editable = render(<WakeStatusPanel policyId="p1" />);
    await screen.findByText('host-a');
    expect(screen.getByTestId('wake-test-a')).toBeTruthy();
    expect(screen.getByTestId('wake-allow-a')).toBeTruthy();
    editable.unmount();

    render(
      <FeatureReadOnlyContext.Provider value={true}>
        <WakeStatusPanel policyId="p1" />
      </FeatureReadOnlyContext.Provider>,
    );
    await screen.findByText('host-a');
    expect(screen.queryByTestId('wake-test-a')).toBeNull();
    expect(screen.queryByTestId('wake-allow-a')).toBeNull();
  });
});
