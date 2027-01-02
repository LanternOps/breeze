import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.fn();
vi.mock('../../../stores/auth', () => ({ fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));

import ConnectionsTab from './ConnectionsTab';
import { expectReady, expectWaiting, held } from '../../../testUtils/waitingButton';

function jsonRes(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

function report(overrides: Record<string, unknown> = {}) {
  return {
    version: '0.116.0',
    deployMode: 'self_host',
    scope: 'api',
    summary: { enabled: 2, disabled: 1, misconfigured: 1, required_missing: 0 },
    groups: [
      {
        group: 'core',
        entries: [
          {
            id: 'database',
            label: 'PostgreSQL',
            // W01 sends docs-site paths; the web resolves them on the docs origin.
            docsUrl: '/deploy/environment/#database',
            status: 'enabled',
            vars: [
              { name: 'DATABASE_URL', secret: true, set: true },
              { name: 'DB_POOL_SIZE', secret: false, set: true, value: '20' },
            ],
          },
          { id: 'redis', label: 'Redis', status: 'enabled', vars: [{ name: 'REDIS_URL', secret: true, set: true }] },
        ],
      },
      {
        group: 'email',
        entries: [
          {
            id: 'smtp',
            label: 'SMTP',
            status: 'misconfigured',
            reason: 'SMTP_HOST is set but SMTP_PASS is missing',
            vars: [
              { name: 'SMTP_HOST', secret: false, set: true, value: 'smtp.example.test' },
              { name: 'SMTP_PASS', secret: true, set: false },
            ],
          },
        ],
      },
      {
        group: 'observability',
        entries: [{ id: 'sentry', label: 'Sentry', status: 'disabled', vars: [{ name: 'SENTRY_DSN', secret: true, set: false }] }],
      },
    ],
    ...overrides,
  };
}

const ok = (overrides: Record<string, unknown> = {}) => jsonRes({ data: report(overrides) });

beforeEach(() => {
  fetchWithAuth.mockReset();
});

describe('ConnectionsTab', () => {
  it('reads the report from the platform-admin route', async () => {
    fetchWithAuth.mockResolvedValue(ok());
    render(<ConnectionsTab />);
    await screen.findByTestId('connections-summary');
    expect(fetchWithAuth).toHaveBeenCalledWith('/admin/system/connections');
  });

  it('shows a loading state while the request is in flight', () => {
    fetchWithAuth.mockReturnValue(new Promise(() => {}));
    render(<ConnectionsTab />);
    expect(screen.getByText('Loading connection status…')).toBeTruthy();
    expect(screen.queryByTestId('connections-summary')).toBeNull();
  });

  it('renders the summary strip: enabled and disabled always, problem counts only when non-zero', async () => {
    fetchWithAuth.mockResolvedValue(ok());
    render(<ConnectionsTab />);
    const summary = await screen.findByTestId('connections-summary');
    expect(within(summary).getByTestId('connections-summary-enabled').textContent).toBe('2 Enabled');
    expect(within(summary).getByTestId('connections-summary-disabled').textContent).toBe('1 Disabled');
    expect(within(summary).getByTestId('connections-summary-misconfigured').textContent).toBe('1 Misconfigured');
    expect(within(summary).queryByTestId('connections-summary-required_missing')).toBeNull();
  });

  it('renders cards grouped by localized section with status badge, reason and docs link', async () => {
    fetchWithAuth.mockResolvedValue(ok());
    render(<ConnectionsTab />);
    const core = await screen.findByTestId('connections-group-core');
    expect(within(core).getByRole('heading', { level: 2 }).textContent).toBe('Core services');
    expect(within(screen.getByTestId('connections-group-email')).getByRole('heading', { level: 2 }).textContent).toBe('Email');

    const smtp = screen.getByTestId('connection-card-smtp');
    expect(within(smtp).getByRole('heading', { level: 3 }).textContent).toBe('SMTP');
    expect(within(smtp).getByTestId('connection-status').textContent).toBe('Misconfigured');
    expect(within(smtp).getByTestId('connection-reason').textContent).toBe('SMTP_HOST is set but SMTP_PASS is missing');

    const db = screen.getByTestId('connection-card-database');
    const link = within(db).getByTestId('connection-docs') as HTMLAnchorElement;
    expect(link.href).toBe('https://docs.breezermm.com/deploy/environment/#database');
    expect(link.rel).toContain('noopener');
    expect(within(screen.getByTestId('connection-card-redis')).queryByTestId('connection-docs')).toBeNull();
  });

  it('falls back to the raw id for a group the locale does not know', async () => {
    fetchWithAuth.mockResolvedValue(
      ok({ groups: [{ group: 'brand-new-group', entries: [{ id: 'x', label: 'X', status: 'enabled', vars: [] }] }] }),
    );
    render(<ConnectionsTab />);
    const group = await screen.findByTestId('connections-group-brand-new-group');
    expect(within(group).getByRole('heading', { level: 2 }).textContent).toBe('brand-new-group');
  });

  it('renders secret vars as a set / not set pill and non-secret vars as their value', async () => {
    fetchWithAuth.mockResolvedValue(ok());
    render(<ConnectionsTab />);
    const dbUrl = await screen.findByTestId('connection-var-DATABASE_URL');
    expect(within(dbUrl).getByTestId('connection-var-pill').textContent).toContain('set');
    expect(within(dbUrl).queryByTestId('connection-var-value')).toBeNull();

    const smtpPass = screen.getByTestId('connection-var-SMTP_PASS');
    expect(within(smtpPass).getByTestId('connection-var-pill').textContent).toContain('not set');

    const smtpHost = screen.getByTestId('connection-var-SMTP_HOST');
    expect(within(smtpHost).getByTestId('connection-var-value').textContent).toBe('smtp.example.test');
    expect(within(smtpHost).queryByTestId('connection-var-pill')).toBeNull();
  });

  it('never renders a value for a secret var, even when the payload wrongly includes one', async () => {
    fetchWithAuth.mockResolvedValue(
      ok({
        groups: [
          {
            group: 'core',
            entries: [
              {
                id: 'leaky',
                label: 'Leaky',
                status: 'enabled',
                docsUrl: 'javascript:alert("CANARY-js")',
                vars: [
                  { name: 'LEAKY_TOKEN', secret: true, set: true, value: 'CANARY-secret-1' },
                  { name: 'NO_FLAG', set: true, value: 'CANARY-noflag-2' },
                  { name: 'DSN_LIKE', secret: false, set: true, value: 'postgres://app:CANARY-pw-3@db/breeze' },
                ],
              },
            ],
          },
        ],
      }),
    );
    const { container } = render(<ConnectionsTab />);
    await screen.findByTestId('connection-card-leaky');
    expect(container.innerHTML).not.toContain('CANARY');
    expect(within(screen.getByTestId('connection-var-LEAKY_TOKEN')).getByTestId('connection-var-pill').textContent).toContain('set');
    expect(screen.queryByTestId('connection-docs')).toBeNull();
  });

  it('shows only misconfigured and required-missing entries with "show problems only"', async () => {
    fetchWithAuth.mockResolvedValue(ok());
    render(<ConnectionsTab />);
    await screen.findByTestId('connection-card-database');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show problems only' }));
    expect(screen.getByTestId('connection-card-smtp')).toBeTruthy();
    expect(screen.queryByTestId('connection-card-database')).toBeNull();
    expect(screen.queryByTestId('connection-card-sentry')).toBeNull();
    expect(screen.queryByTestId('connections-group-core')).toBeNull();
    // The summary still reflects the whole deployment.
    expect(screen.getByTestId('connections-summary-enabled').textContent).toBe('2 Enabled');
  });

  it('says so when the problems filter leaves nothing', async () => {
    fetchWithAuth.mockResolvedValue(
      ok({
        summary: { enabled: 1, disabled: 0, misconfigured: 0, required_missing: 0 },
        groups: [{ group: 'core', entries: [{ id: 'database', label: 'PostgreSQL', status: 'enabled', vars: [] }] }],
      }),
    );
    render(<ConnectionsTab />);
    await screen.findByTestId('connection-card-database');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show problems only' }));
    expect(screen.getByTestId('connections-no-problems').textContent).toBe(
      'No problems found. Every connection is enabled or disabled.',
    );
  });

  it('states what "enabled" means, the API-container scope, and the running version', async () => {
    fetchWithAuth.mockResolvedValue(ok());
    render(<ConnectionsTab />);
    await screen.findByTestId('connections-summary');
    expect(screen.getByTestId('connections-enabled-meaning').textContent).toMatch(/Enabled means configured/);
    expect(screen.getByTestId('connections-footnote').textContent).toBe(
      "Shows the API container's environment only. The web, portal and worker containers are not included.",
    );
    expect(screen.getByTestId('connections-meta').textContent).toBe('Running version 0.116.0 · Self-hosted');
  });

  it('#7024: warns when BREEZE_VERSION does not match the running image', async () => {
    fetchWithAuth.mockResolvedValue(ok({ version: '0.115.0', versionMismatch: { running: '0.115.0', configured: '0.116.0' } }));
    render(<ConnectionsTab />);
    const banner = await screen.findByTestId('connections-version-mismatch');
    expect(banner.getAttribute('role')).toBe('alert');
    expect(banner.textContent).toContain('0.115.0');
    expect(banner.textContent).toContain('BREEZE_VERSION is 0.116.0');
    expect(banner.textContent).toContain('guided-setup.sh --upgrade');
  });

  it('#7024: no version warning when there is no mismatch, or an older API omits the field', async () => {
    fetchWithAuth.mockResolvedValue(ok({ versionMismatch: null }));
    const { unmount } = render(<ConnectionsTab />);
    await screen.findByTestId('connections-summary');
    expect(screen.queryByTestId('connections-version-mismatch')).toBeNull();
    unmount();

    fetchWithAuth.mockResolvedValue(ok());
    render(<ConnectionsTab />);
    await screen.findByTestId('connections-summary');
    expect(screen.queryByTestId('connections-version-mismatch')).toBeNull();
  });

  it('shows a platform-admin-required panel on a 403', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({ error: 'platform admin access required' }, 403));
    render(<ConnectionsTab />);
    const panel = await screen.findByTestId('connections-requires-platform-admin');
    expect(panel.textContent).toContain('Platform admin access required');
    expect(screen.queryByTestId('connections-summary')).toBeNull();
    expect(screen.queryByTestId('connections-refresh')).toBeNull();
  });

  it('shows an error, not an empty page, when the request fails', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({ error: 'boom' }, 500));
    render(<ConnectionsTab />);
    const error = await screen.findByTestId('connections-error');
    expect(error.textContent).toBe('Could not load connection status.');
    expect(screen.queryByTestId('connections-summary')).toBeNull();
  });

  it.each([
    ['no data envelope', {}],
    ['null data', { data: null }],
    ['data without groups', { data: { ...report(), groups: undefined } }],
    ['data without summary', { data: { ...report(), summary: undefined } }],
  ])('shows the load error, not a blank tab, for a 200 with %s', async (_label, body) => {
    fetchWithAuth.mockResolvedValue(jsonRes(body));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<ConnectionsTab />);
    const error = await screen.findByTestId('connections-error');
    expect(error.textContent).toBe('Could not load connection status.');
    expect(screen.queryByTestId('connections-summary')).toBeNull();
    spy.mockRestore();
  });

  it('refetches on Refresh', async () => {
    fetchWithAuth.mockResolvedValue(ok());
    render(<ConnectionsTab />);
    await screen.findByTestId('connections-summary');
    fireEvent.click(screen.getByTestId('connections-refresh'));
    await screen.findByTestId('connections-summary');
    // The health-jobs card fetches its own route; count only the connections list calls.
    expect(fetchWithAuth.mock.calls.filter(([url]) => url === '/admin/system/connections')).toHaveLength(2);
  });

  describe('M365 executor reachability probe (#9324)', () => {
    const PROBE_URL = '/admin/system/connections/m365-executors/probe';
    const m365Groups = [
      {
        group: 'microsoft-365',
        entries: [
          { id: 'm365-graph-read', label: 'Customer Graph read (executor)', status: 'enabled', vars: [] },
          { id: 'm365-graph-actions', label: 'Customer Graph actions (write executor)', status: 'enabled', vars: [] },
        ],
      },
    ];
    const probeBody = {
      data: {
        executors: [
          {
            id: 'm365-graph-read',
            configured: true,
            reachable: true,
            latencyMs: 42,
            routes: { 'verify-identity': 'missing', retest: 'present' },
            version: { version: '1.2.3', gitSha: 'abc1234' },
            versionMatchesApi: true,
          },
          {
            id: 'm365-graph-actions',
            configured: true,
            reachable: false,
            latencyMs: null,
            routes: { 'verify-identity': 'unknown' },
            version: null,
            versionMatchesApi: null,
          },
        ],
      },
    };

    function mockApi(probe: () => Response | Promise<Response>) {
      fetchWithAuth.mockImplementation(async (url: string) => {
        if (url === PROBE_URL) return probe();
        return ok({ groups: m365Groups });
      });
    }

    it('offers Check now only on the two M365 executor cards', async () => {
      mockApi(() => jsonRes(probeBody));
      render(<ConnectionsTab />);
      await screen.findByTestId('connection-card-m365-graph-read');
      expect(screen.getByTestId('connection-probe-m365-graph-read')).toBeTruthy();
      expect(screen.getByTestId('connection-probe-m365-graph-actions')).toBeTruthy();
      expect(fetchWithAuth.mock.calls.some(([url]) => url === PROBE_URL)).toBe(false);
    });

    it('does not offer Check now on other connections', async () => {
      fetchWithAuth.mockImplementation(async () => ok());
      render(<ConnectionsTab />);
      await screen.findByTestId('connection-card-database');
      expect(screen.queryByTestId('connection-probe-database')).toBeNull();
      expect(screen.queryByTestId('connection-probe-smtp')).toBeNull();
    });

    it('a failed probe leaves the button usable and renders no result', async () => {
      mockApi(() => jsonRes({ error: 'boom' }, 500));
      render(<ConnectionsTab />);
      await screen.findByTestId('connection-card-m365-graph-read');
      const button = screen.getByTestId('connection-probe-m365-graph-read');
      fireEvent.click(button);
      await vi.waitFor(() => expect(fetchWithAuth.mock.calls.some(([u]) => u === PROBE_URL)).toBe(true));
      await vi.waitFor(() => expect(button).toHaveAttribute('aria-disabled', 'false'));
      expect(screen.queryByTestId('connection-probe-result-m365-graph-read')).toBeNull();
    });

    it('a malformed 200 probe body renders no result', async () => {
      mockApi(() => jsonRes({ data: { nope: true } }));
      render(<ConnectionsTab />);
      await screen.findByTestId('connection-card-m365-graph-read');
      const button = screen.getByTestId('connection-probe-m365-graph-read');
      fireEvent.click(button);
      await vi.waitFor(() => expect(fetchWithAuth.mock.calls.some(([u]) => u === PROBE_URL)).toBe(true));
      await vi.waitFor(() => expect(button).toHaveAttribute('aria-disabled', 'false'));
      expect(screen.queryByTestId('connection-probe-result-m365-graph-read')).toBeNull();
    });

    it('clicking Check now POSTs the probe and renders per-check rows', async () => {
      mockApi(() => jsonRes(probeBody));
      render(<ConnectionsTab />);
      await screen.findByTestId('connection-card-m365-graph-read');
      fireEvent.click(screen.getByTestId('connection-probe-m365-graph-read'));

      const read = await screen.findByTestId('connection-probe-result-m365-graph-read');
      expect(within(read).getByTestId('probe-row-reachable').textContent).toContain('42 ms');
      expect(within(read).getByTestId('probe-row-route-verify-identity').textContent).toMatch(/missing/i);
      expect(within(read).getByTestId('probe-row-route-retest').textContent).toMatch(/present/i);
      expect(within(read).getByTestId('probe-row-version').textContent).toContain('1.2.3');

      const actions = screen.getByTestId('connection-probe-result-m365-graph-actions');
      expect(within(actions).getByTestId('probe-row-reachable').textContent).toMatch(/not reachable/i);

      const call = fetchWithAuth.mock.calls.find(([url]) => url === PROBE_URL);
      expect(call?.[1]).toMatchObject({ method: 'POST' });
    });

    describe('with the keyboard and a screen reader', () => {
      const regionOf = (id: string) => within(screen.getByTestId(`connection-card-${id}`)).getByRole('status');
      const probes = () => fetchWithAuth.mock.calls.filter(([url]) => url === PROBE_URL);
      const open = async (probe: () => Response | Promise<Response>) => {
        mockApi(probe);
        render(<ConnectionsTab />);
        await screen.findByTestId('connection-card-m365-graph-read');
        const button = screen.getByTestId('connection-probe-m365-graph-read');
        act(() => button.focus());
        return { user: userEvent.setup(), button };
      };

      it('reads each result with the name of its connection, in a region that was there before', async () => {
        const { user } = await open(() => jsonRes(probeBody));
        const read = regionOf('m365-graph-read');
        const actions = regionOf('m365-graph-actions');
        expect(read).toBeEmptyDOMElement();
        expect(actions).toBeEmptyDOMElement();
        await user.keyboard('{Enter}');
        await waitFor(() => expect(read).toHaveTextContent(/^Customer Graph read \(executor\): .*42 ms/));
        expect(actions).toHaveTextContent(/^Customer Graph actions \(write executor\): Not reachable/i);
      });

      it('keeps the focus on the button, sends a second press nowhere, and empties the region for the next result', async () => {
        const answers: Array<(response: Response) => void> = [];
        const { user, button } = await open(() => new Promise<Response>((resolve) => { answers.push(resolve); }));
        await user.keyboard('{Enter}');
        expect(button).toHaveFocus();
        expect(button).toHaveAttribute('aria-disabled', 'true');
        await user.keyboard('{Enter}');
        expect(probes()).toHaveLength(1);
        await act(async () => answers[0]!(jsonRes(probeBody)));
        expect(button).toHaveFocus();
        expect(regionOf('m365-graph-read')).not.toBeEmptyDOMElement();
        // The same words again would not be read, unless they had gone.
        await user.keyboard('{Enter}');
        expect(probes()).toHaveLength(2);
        expect(regionOf('m365-graph-read')).toBeEmptyDOMElement();
        await act(async () => answers[1]!(jsonRes({ error: 'boom' }, 500)));
        expect(regionOf('m365-graph-read')).toBeEmptyDOMElement();
        expect(button).toHaveFocus();
      });

      it('names each button with its connection, the visible word first', async () => {
        const { promise } = held<Response>();
        const { user, button } = await open(() => promise);
        expect(button).toHaveAccessibleName('Check now: Customer Graph read (executor)');
        expect(screen.getByTestId('connection-probe-m365-graph-actions')).toHaveAccessibleName('Check now: Customer Graph actions (write executor)');
        await user.keyboard('{Enter}');
        expect(button).toHaveAccessibleName('Checking…: Customer Graph read (executor)');
      });

      /** The list as the server has it now; the next read of it waits for the test. */
      const holdList = () => {
        const waiting = held<Response>();
        const base = fetchWithAuth.getMockImplementation()!;
        fetchWithAuth.mockImplementation((url: string, init?: RequestInit) =>
          (url === '/admin/system/connections' ? waiting.promise : base(url, init)));
        return waiting.answer;
      };
      const listReads = () => fetchWithAuth.mock.calls.filter(([url]) => url === '/admin/system/connections');

      it('Refresh while a check runs keeps the cards, so that the result comes into the region that was there', async () => {
        const probe = held<Response>();
        const { user } = await open(() => probe.promise);
        await user.keyboard('{Enter}');
        const region = regionOf('m365-graph-read');
        const answerList = holdList();
        const refresh = screen.getByTestId('connections-refresh');
        act(() => refresh.focus());
        fireEvent.click(refresh);
        fireEvent.click(refresh);
        expectWaiting(refresh);
        expect(regionOf('m365-graph-read')).toBe(region);
        await act(async () => probe.answer(jsonRes(probeBody)));
        expect(region).toHaveTextContent('42 ms');
        await act(async () => answerList(ok({ groups: m365Groups })));
        expectReady(refresh);
        expect(refresh).toHaveFocus();
        expect(regionOf('m365-graph-read')).toBe(region);
        expect(region).toHaveTextContent('42 ms');
        expect(listReads()).toHaveLength(2);
      });

      it('a second read that fails is said, and the cards stay', async () => {
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        await open(() => jsonRes(probeBody));
        const region = regionOf('m365-graph-read');
        const answerList = holdList();
        fireEvent.click(screen.getByTestId('connections-refresh'));
        await act(async () => answerList(jsonRes({ error: 'boom' }, 500)));
        expect(screen.getByTestId('connections-error')).toHaveAttribute('role', 'alert');
        expect(regionOf('m365-graph-read')).toBe(region);
        spy.mockRestore();
      });

      it('a second read that is not allowed any more takes the cards away', async () => {
        await open(() => jsonRes(probeBody));
        const answerList = holdList();
        fireEvent.click(screen.getByTestId('connections-refresh'));
        await act(async () => answerList(jsonRes({ error: 'no' }, 403)));
        expect(screen.getByTestId('connections-requires-platform-admin')).toBeTruthy();
        expect(screen.queryByTestId('connection-card-m365-graph-read')).toBeNull();
      });

      it('a result that came while the filter hid the card is put into the region after it is there', async () => {
        const probe = held<Response>();
        const { user } = await open(() => probe.promise);
        await user.keyboard('{Enter}');
        const filter = screen.getByTestId('connections-problems-only');
        fireEvent.click(filter);
        expect(screen.queryByTestId('connection-card-m365-graph-read')).toBeNull();
        await act(async () => probe.answer(jsonRes(structuredClone(probeBody))));
        fireEvent.click(filter);
        const region = regionOf('m365-graph-read');
        expect(region).toBeEmptyDOMElement();
        await waitFor(() => expect(region).toHaveTextContent('42 ms'));
        // It was read: drawn once more, it is there at once and not a second time news.
        fireEvent.click(filter);
        fireEvent.click(filter);
        expect(regionOf('m365-graph-read')).toHaveTextContent('42 ms');
      });
    });
  });

  it('is read-only: no text inputs and no save button (D1)', async () => {
    fetchWithAuth.mockResolvedValue(ok());
    render(<ConnectionsTab />);
    await screen.findByTestId('connections-summary');
    expect(screen.queryAllByRole('textbox')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: /save/i })).toBeNull();
    // The only checkbox is the view filter.
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
  });
});
