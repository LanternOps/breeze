import { act, render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyLocale } from '@/lib/i18n';
import deSettings from '@/locales/de-DE/settings.json';

const fetchWithAuth = vi.fn();
const de = deSettings.tdSynnexSftpPanel;
const showToast = vi.fn();
const navigateTo = vi.fn();

vi.mock('../../stores/auth', () => ({ useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }), fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args) }));
vi.mock('../shared/Toast', () => ({ showToast: (...args: unknown[]) => showToast(...args) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));
vi.mock('../../lib/authScope', () => ({ loginPathWithNext: () => '/login?next=/integrations' }));

import TdSynnexSftpPanel from './TdSynnexSftpPanel';
import { SEARCH_DEBOUNCE_MS } from '../shared/filter/SearchBox';

const jsonResponse = (payload: unknown, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const statusPayload = {
  data: {
    configured: true,
    enabled: true,
    id: 'sftp-1',
    region: 'US',
    accountNumber: '123456',
    username: 'u123456',
    remoteFileName: '123456.zip',
    host: 'sftp.tdsynnex.example',
    credentials: { password: '********' },
    lastTestStatus: null,
    lastTestAt: null,
    lastTestError: null,
    lastSyncStatus: 'ok',
    lastSyncAt: '2026-07-10T02:00:00.000Z',
    lastSyncError: null,
    lastFileName: '123456.AP',
    lastRowCount: 42891,
  },
};

const product = {
  id: 'row-1',
  synnexSku: 'SNX-1',
  mfgPartNo: 'MPN-1',
  name: 'ThinkPad Dock',
  description: 'USB-C dock',
  status: 'Active',
  currency: 'USD',
  cost: '100.0000', // numeric columns arrive as strings
  msrp: '150.0000',
  totalQty: 7,
  warehouses: [{ code: 'CA', qty: 7 }],
  syncedAt: '2026-07-10T02:00:00.000Z',
};

// Route fetch by URL (not call order) so an extra/reordered request can't shift
// a positional mock queue (the no-positional-mock lesson).
let statusResponse: Response;
let configResponse: Response;
let testResponse: Response;
let syncResponse: Response;
let productsResponse: Response;

describe('TdSynnexSftpPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    statusResponse = jsonResponse(statusPayload);
    configResponse = jsonResponse(statusPayload);
    testResponse = jsonResponse({ data: { success: true, fileFound: true, message: 'Connected. Found 123456.zip.' } });
    syncResponse = jsonResponse({ data: { queued: true, jobId: 'job-1' } });
    productsResponse = jsonResponse({ data: [] });
    fetchWithAuth.mockImplementation((url: string) => {
      if (typeof url === 'string') {
        if (url.includes('/td-synnex-sftp/products')) return Promise.resolve(productsResponse);
        if (url.includes('/td-synnex-sftp/config')) return Promise.resolve(configResponse);
        if (url.includes('/td-synnex-sftp/test')) return Promise.resolve(testResponse);
        if (url.includes('/td-synnex-sftp/sync')) return Promise.resolve(syncResponse);
        if (url.includes('/td-synnex-sftp/status')) return Promise.resolve(statusResponse);
      }
      return Promise.resolve(statusResponse);
    });
  });

  it('renders the config form and the product search box after loading status', async () => {
    render(<TdSynnexSftpPanel />);
    await waitFor(() => expect(screen.getByLabelText(/Account number/i)).toBeInTheDocument());
    expect(screen.getByPlaceholderText(/Search by SKU/i)).toBeInTheDocument();
  });

  it('renders the derived username, remote filename, and host read-only', async () => {
    render(<TdSynnexSftpPanel />);
    expect(await screen.findByTestId('td-synnex-sftp-panel')).toBeTruthy();

    expect(screen.getByTestId('td-synnex-sftp-username').textContent).toBe('u123456');
    expect(screen.getByTestId('td-synnex-sftp-remote-file').textContent).toBe('123456.zip');
    expect(screen.getByTestId('td-synnex-sftp-host').textContent).toBe('sftp.tdsynnex.example');
    // Read-only: the derived block renders text, never editable fields.
    const derived = screen.getByTestId('td-synnex-sftp-derived');
    expect(derived.querySelectorAll('input, select, textarea')).toHaveLength(0);
  });

  it('does not send back a field that another administrator changed while the form was open', async () => {
    render(<TdSynnexSftpPanel />);
    await screen.findByTestId('td-synnex-sftp-panel');
    statusResponse = jsonResponse({ data: { ...statusPayload.data, enabled: false, accountNumber: '999999' } });
    fireEvent.click(screen.getByTestId('td-synnex-sftp-test'));
    await waitFor(() => expect(fetchWithAuth.mock.calls.filter(([url]) => String(url).endsWith('/status'))).toHaveLength(2));
    fireEvent.change(screen.getByTestId('td-synnex-sftp-password'), { target: { value: 'new-password' } });
    fireEvent.click(screen.getByRole('button', { name: /^save/i }));
    await waitFor(() => expect(fetchWithAuth.mock.calls.some(([url]) => String(url).endsWith('/config'))).toBe(true));
    const [, init] = fetchWithAuth.mock.calls.find(([url]) => String(url).endsWith('/config'))!;
    expect(JSON.parse(init.body)).toEqual({ region: 'US', password: 'new-password' });
  });

  it('keeps the password input empty when a secret is stored (never echoes the mask)', async () => {
    render(<TdSynnexSftpPanel />);
    await screen.findByTestId('td-synnex-sftp-panel');

    const password = screen.getByTestId('td-synnex-sftp-password') as HTMLInputElement;
    expect(password.type).toBe('password');
    expect(password.value).toBe('');
    expect(password.placeholder).toBe('********');
    expect(screen.getByTestId('td-synnex-sftp-password-hint')).toBeTruthy();
  });

  it('saves configuration with runAction and omits the password when left blank', async () => {
    render(<TdSynnexSftpPanel />);
    await screen.findByTestId('td-synnex-sftp-panel');

    fireEvent.change(screen.getByTestId('td-synnex-sftp-account-number'), { target: { value: '654321' } });
    fireEvent.change(screen.getByTestId('td-synnex-sftp-region'), { target: { value: 'CA' } });
    fireEvent.click(screen.getByTestId('td-synnex-sftp-save'));

    await waitFor(() => {
      expect(fetchWithAuth).toHaveBeenCalledWith(
        '/catalog/distributors/td-synnex-sftp/config',
        expect.objectContaining({ method: 'PUT' })
      );
    });

    const call = fetchWithAuth.mock.calls.find((c) => c[0] === '/catalog/distributors/td-synnex-sftp/config');
    const body = JSON.parse(call![1].body as string);
    // `enabled` was not changed, so it is not sent.
    expect(body).toEqual({ region: 'CA', accountNumber: '654321' });
    expect(body).not.toHaveProperty('password'); // the mask is never sent back
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('sends the password only when the user typed a new one', async () => {
    render(<TdSynnexSftpPanel />);
    await screen.findByTestId('td-synnex-sftp-panel');

    fireEvent.change(screen.getByTestId('td-synnex-sftp-password'), { target: { value: 'new-secret' } });
    fireEvent.click(screen.getByTestId('td-synnex-sftp-save'));

    await waitFor(() => {
      expect(fetchWithAuth).toHaveBeenCalledWith(
        '/catalog/distributors/td-synnex-sftp/config',
        expect.objectContaining({ method: 'PUT' })
      );
    });

    const call = fetchWithAuth.mock.calls.find((c) => c[0] === '/catalog/distributors/td-synnex-sftp/config');
    expect(JSON.parse(call![1].body as string).password).toBe('new-secret');
  });

  it('tests the connection and renders the success indicator', async () => {
    render(<TdSynnexSftpPanel />);
    await screen.findByTestId('td-synnex-sftp-panel');

    // After the test the panel reloads status, which now carries lastTestStatus.
    statusResponse = jsonResponse({ data: { ...statusPayload.data, lastTestStatus: 'ok', lastTestAt: '2026-07-13T00:00:00.000Z' } });
    fireEvent.click(screen.getByTestId('td-synnex-sftp-test'));

    await waitFor(() => {
      expect(fetchWithAuth).toHaveBeenCalledWith(
        '/catalog/distributors/td-synnex-sftp/test',
        expect.objectContaining({ method: 'POST' })
      );
    });

    await waitFor(() =>
      expect(within(screen.getByTestId('td-synnex-sftp-status-label')).getByText(/Last test succeeded/i)).toBeTruthy()
    );
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(screen.queryByTestId('td-synnex-sftp-file-pending')).toBeNull();
  });

  it('treats a successful test with fileFound=false as informational, not a failure', async () => {
    testResponse = jsonResponse({
      data: {
        success: true,
        fileFound: false,
        message: 'Connected, but 123456.zip is not on the server yet.',
      },
    });

    render(<TdSynnexSftpPanel />);
    await screen.findByTestId('td-synnex-sftp-panel');
    statusResponse = jsonResponse({ data: { ...statusPayload.data, lastTestStatus: 'ok' } });
    fireEvent.click(screen.getByTestId('td-synnex-sftp-test'));

    const pending = await screen.findByTestId('td-synnex-sftp-file-pending');
    expect(pending.textContent).toMatch(/not generated your price file yet/i);
    // Informational, NOT a failure: success toast, no error toast, no error state.
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(screen.queryByTestId('td-synnex-sftp-test-error')).toBeNull();
  });

  it('surfaces a failed test (HTTP-200 { success: false }) as an error', async () => {
    testResponse = jsonResponse({ data: { success: false, fileFound: false, error: 'Authentication failed' } });

    render(<TdSynnexSftpPanel />);
    await screen.findByTestId('td-synnex-sftp-panel');

    statusResponse = jsonResponse({
      data: { ...statusPayload.data, lastTestStatus: 'error', lastTestError: 'Authentication failed' },
    });
    fireEvent.click(screen.getByTestId('td-synnex-sftp-test'));

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: 'Authentication failed' })
      )
    );
    const errorEl = await screen.findByTestId('td-synnex-sftp-test-error');
    expect(errorEl.textContent).toMatch(/authentication failed/i);
    expect(screen.queryByTestId('td-synnex-sftp-file-pending')).toBeNull();
  });

  it('surfaces a non-2xx test failure through runAction without blanking the form', async () => {
    testResponse = jsonResponse({ error: 'SFTP not configured', code: 'SFTP_NOT_CONFIGURED' }, 422);

    render(<TdSynnexSftpPanel />);
    await screen.findByTestId('td-synnex-sftp-panel');
    fireEvent.click(screen.getByTestId('td-synnex-sftp-test'));

    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect((screen.getByTestId('td-synnex-sftp-account-number') as HTMLInputElement).value).toBe('123456');
  });

  it('queues a sync (never claims it finished)', async () => {
    render(<TdSynnexSftpPanel />);
    await screen.findByTestId('td-synnex-sftp-panel');

    fireEvent.click(screen.getByTestId('td-synnex-sftp-sync'));

    await waitFor(() => {
      expect(fetchWithAuth).toHaveBeenCalledWith(
        '/catalog/distributors/td-synnex-sftp/sync',
        expect.objectContaining({ method: 'POST' })
      );
    });
    const toast = showToast.mock.calls.map((c) => c[0]).find((a) => a.type === 'success');
    expect(toast.message).toMatch(/queued/i);
    expect(toast.message).not.toMatch(/synced|completed/i);
  });

  it('renders the last-sync status block', async () => {
    render(<TdSynnexSftpPanel />);
    await screen.findByTestId('td-synnex-sftp-panel');

    const block = screen.getByTestId('td-synnex-sftp-sync-status');
    expect(within(block).getByTestId('td-synnex-sftp-sync-state').textContent).toBe('ok');
    expect(within(block).getByTestId('td-synnex-sftp-last-file').textContent).toBe('123456.AP');
    expect(within(block).getByTestId('td-synnex-sftp-last-row-count').textContent).toMatch(/42,?891/);
    expect(screen.queryByTestId('td-synnex-sftp-sync-error')).toBeNull();
  });

  it('renders a last-sync error when the nightly job failed', async () => {
    statusResponse = jsonResponse({
      data: { ...statusPayload.data, lastSyncStatus: 'error', lastSyncError: 'zip entry not found' },
    });

    render(<TdSynnexSftpPanel />);
    await screen.findByTestId('td-synnex-sftp-panel');

    expect((await screen.findByTestId('td-synnex-sftp-sync-error')).textContent).toMatch(/zip entry not found/i);
  });

  it('searches the ingested price rows and renders the products table', async () => {
    productsResponse = jsonResponse({ data: [product] });

    render(<TdSynnexSftpPanel />);
    await screen.findByTestId('td-synnex-sftp-panel');
    fireEvent.change(screen.getByTestId('td-synnex-sftp-search'), { target: { value: 'SNX' } });
    fireEvent.click(screen.getByTestId('td-synnex-sftp-search-button'));

    const row = await screen.findByTestId('td-synnex-sftp-product-SNX-1');
    expect(within(row).getByText('SNX-1')).toBeTruthy();
    expect(within(row).getByText('MPN-1')).toBeTruthy();
    expect(within(row).getByText('ThinkPad Dock')).toBeTruthy();
    expect(within(row).getByText(/100\.00/)).toBeTruthy(); // numeric string -> formatted
    expect(within(row).getByText('7')).toBeTruthy();

    const searchCall = fetchWithAuth.mock.calls.find((c) => String(c[0]).includes('/td-synnex-sftp/products'));
    expect(String(searchCall![0])).toContain('q=SNX');
  });

  const search = (term: string) => {
    fireEvent.change(screen.getByTestId('td-synnex-sftp-search'), { target: { value: term } });
    fireEvent.click(screen.getByTestId('td-synnex-sftp-search-button'));
  };
  const productCalls = () => fetchWithAuth.mock.calls.filter((c) => String(c[0]).includes('/td-synnex-sftp/products'));

  it('sends the search on Enter only: not while typing, on leaving the box or on clearing it', async () => {
    render(<TdSynnexSftpPanel />);
    await screen.findByTestId('td-synnex-sftp-panel');
    const sent = () => fetchWithAuth.mock.calls.map((c) => String(c[0])).filter((url) => url.includes('/td-synnex-sftp/products'));
    const box = screen.getByRole('textbox', { name: 'Search by SKU, mfg part #, or name' });
    expect(box).toBe(screen.getByTestId('td-synnex-sftp-search'));
    fireEvent.change(box, { target: { value: 'do' } });
    fireEvent.change(box, { target: { value: 'dock' } });
    fireEvent.blur(box);
    // Longer than the pause after which the shared box sends elsewhere.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, SEARCH_DEBOUNCE_MS + 50)); });
    expect(sent()).toEqual([]);

    await act(async () => { fireEvent.keyDown(box, { key: 'Enter' }); });
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toContain('q=dock');

    await act(async () => { fireEvent.keyDown(box, { key: 'Escape' }); });
    expect(box).toHaveValue('');
    expect(sent()).toHaveLength(1);
  });

  it('names the search that found nothing when the price file is loaded, and does not ask for a sync', async () => {
    render(<TdSynnexSftpPanel />);
    await screen.findByTestId('td-synnex-sftp-panel');
    search('  no-such-part ');

    const empty = await screen.findByTestId('td-synnex-sftp-products-empty');
    expect(empty).toHaveTextContent('No product in the price file matches “no-such-part”.');
    expect(empty).not.toHaveTextContent(/sync/i);
    expect(screen.queryByTestId('td-synnex-sftp-products')).toBeNull();
  });

  it('asks for a sync only while no price file was loaded', async () => {
    statusResponse = jsonResponse({ data: { ...statusPayload.data, lastSyncStatus: null, lastSyncAt: null, lastRowCount: null } });
    render(<TdSynnexSftpPanel />);
    await screen.findByTestId('td-synnex-sftp-panel');
    search('SNX');

    expect(await screen.findByTestId('td-synnex-sftp-products-empty')).toHaveTextContent(/No price rows yet/);
  });

  it('does not say the file is missing when the sync finished after the page was opened', async () => {
    statusResponse = jsonResponse({ data: { ...statusPayload.data, lastSyncStatus: null, lastSyncAt: null, lastRowCount: null } });
    render(<TdSynnexSftpPanel />);
    await screen.findByTestId('td-synnex-sftp-panel');
    statusResponse = jsonResponse(statusPayload);
    search('SNX');

    expect(await screen.findByTestId('td-synnex-sftp-products-empty')).toHaveTextContent(/matches “SNX”/);
  });

  it('asks for a search text instead of answering an empty search', async () => {
    render(<TdSynnexSftpPanel />);
    await screen.findByTestId('td-synnex-sftp-panel');
    search('  ');

    expect(await screen.findByTestId('td-synnex-sftp-products-empty')).toHaveTextContent('Type a SKU, part number or name to search the price file.');
    expect(productCalls()).toHaveLength(0);
  });

  it('says that only the first 50 matches are shown when there are more', async () => {
    const rows = (n: number) => jsonResponse({ data: Array.from({ length: n }, (_, i) => ({ ...product, id: `r${i}`, synnexSku: `SNX-${i}` })) });
    productsResponse = rows(51);
    render(<TdSynnexSftpPanel />);
    await screen.findByTestId('td-synnex-sftp-panel');
    search('SNX');

    expect(await screen.findByTestId('td-synnex-sftp-products-more')).toHaveTextContent('Only the first 50 matches are shown. Narrow the search to see the others.');
    expect(screen.getAllByTestId(/^td-synnex-sftp-product-SNX-/)).toHaveLength(50);

    productsResponse = rows(50);
    search('SNX-');
    await waitFor(() => expect(screen.queryByTestId('td-synnex-sftp-products-more')).toBeNull());
    expect(screen.getAllByTestId(/^td-synnex-sftp-product-SNX-/)).toHaveLength(50);
  });

  it('keeps the answer to the newest search when an older one arrives late', async () => {
    let answerFirst: (r: Response) => void = () => undefined;
    const base = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string) => {
      if (url.includes('q=old')) return new Promise<Response>((resolve) => { answerFirst = resolve; });
      return base(url);
    });
    productsResponse = jsonResponse({ data: [product] });
    render(<TdSynnexSftpPanel />);
    await screen.findByTestId('td-synnex-sftp-panel');
    const box = screen.getByTestId('td-synnex-sftp-search');
    fireEvent.change(box, { target: { value: 'old' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    fireEvent.change(box, { target: { value: 'SNX' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await screen.findByTestId('td-synnex-sftp-product-SNX-1');
    await act(async () => answerFirst(jsonResponse({ data: [{ ...product, synnexSku: 'OLD-1' }] })));

    expect(screen.getByTestId('td-synnex-sftp-product-SNX-1')).toBeTruthy();
    expect(screen.queryByTestId('td-synnex-sftp-product-OLD-1')).toBeNull();
  });

  it('takes the rows of the search before away when a search fails, and says why', async () => {
    productsResponse = jsonResponse({ data: Array.from({ length: 51 }, (_, i) => ({ ...product, id: `r${i}`, synnexSku: `SNX-${i}` })) });
    render(<TdSynnexSftpPanel />);
    await screen.findByTestId('td-synnex-sftp-panel');
    search('SNX');
    await screen.findByTestId('td-synnex-sftp-product-SNX-1');

    productsResponse = jsonResponse({ error: 'boom' }, 500);
    search('other');
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'boom' })));
    expect(screen.queryByTestId('td-synnex-sftp-products')).toBeNull();
    // A failed search is no "no match", neither for the new words nor for those before.
    expect(screen.queryByTestId('td-synnex-sftp-products-empty')).toBeNull();
  });

  it('keeps the rows when the box is cleared', async () => {
    productsResponse = jsonResponse({ data: [product] });
    render(<TdSynnexSftpPanel />);
    await screen.findByTestId('td-synnex-sftp-panel');
    search('SNX');
    await screen.findByTestId('td-synnex-sftp-product-SNX-1');
    fireEvent.keyDown(screen.getByTestId('td-synnex-sftp-search'), { key: 'Escape' });
    expect(screen.getByTestId('td-synnex-sftp-product-SNX-1')).toBeTruthy();
    expect(productCalls()).toHaveLength(1);
  });

  it('toasts (does not silently render empty) when the product search fails', async () => {
    productsResponse = jsonResponse({ error: 'boom' }, 500);

    render(<TdSynnexSftpPanel />);
    await screen.findByTestId('td-synnex-sftp-panel');
    search('SNX');

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'boom' }))
    );
    expect(screen.queryByTestId('td-synnex-sftp-products-empty')).toBeNull();
  });
});

describe('TdSynnexSftpPanel server host key', () => {
  const FP_A = `SHA256:${'a'.repeat(43)}`;
  const FP_B = `SHA256:${'b'.repeat(43)}`;
  let acceptResponse: Response;
  let currentStatus: Response;

  const withKeys = (keys: Record<string, unknown>) => ({ data: { ...statusPayload.data, ...keys } });

  beforeEach(() => {
    vi.clearAllMocks();
    acceptResponse = jsonResponse(withKeys({
      hostKey: { host: 'sftp.tdsynnex.example', fingerprint: FP_B, pinnedAt: '2026-12-03T00:00:00.000Z', acceptedBy: 'u1' },
      hostKeyPresented: null,
    }));
    fetchWithAuth.mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('/td-synnex-sftp/host-key/accept')) return Promise.resolve(acceptResponse);
      if (typeof url === 'string' && url.includes('/td-synnex-sftp/products')) return Promise.resolve(jsonResponse({ data: [] }));
      return Promise.resolve(currentStatus);
    });
  });

  it('shows the pinned server key fingerprint read-only', async () => {
    currentStatus = jsonResponse(withKeys({
      hostKey: { host: 'sftp.tdsynnex.example', fingerprint: FP_A, pinnedAt: '2026-12-01T00:00:00.000Z' },
      hostKeyPresented: null,
    }));
    render(<TdSynnexSftpPanel />);
    await screen.findByTestId('td-synnex-sftp-panel');

    expect(screen.getByTestId('td-synnex-sftp-host-key').textContent).toContain(FP_A);
    expect(screen.queryByTestId('td-synnex-sftp-host-key-changed')).toBeNull();
  });

  it('says the key is pinned on the first connection when none is pinned yet', async () => {
    currentStatus = jsonResponse(withKeys({ hostKey: null, hostKeyPresented: null }));
    render(<TdSynnexSftpPanel />);
    await screen.findByTestId('td-synnex-sftp-panel');

    expect(screen.getByTestId('td-synnex-sftp-host-key').textContent).toMatch(/first successful connection/i);
  });

  it('shows both fingerprints after a refused key and accepts the presented one', async () => {
    currentStatus = jsonResponse(withKeys({
      hostKey: { host: 'sftp.tdsynnex.example', fingerprint: FP_A, pinnedAt: '2026-12-01T00:00:00.000Z' },
      hostKeyPresented: { host: 'sftp.tdsynnex.example', fingerprint: FP_B, seenAt: '2026-12-02T00:00:00.000Z' },
    }));
    render(<TdSynnexSftpPanel />);
    const warning = await screen.findByTestId('td-synnex-sftp-host-key-changed');
    expect(warning.textContent).toContain(FP_A);
    expect(warning.textContent).toContain(FP_B);

    fireEvent.click(within(warning).getByTestId('td-synnex-sftp-host-key-accept'));

    await waitFor(() => {
      expect(fetchWithAuth).toHaveBeenCalledWith(
        '/catalog/distributors/td-synnex-sftp/host-key/accept',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ fingerprint: FP_B }) })
      );
    });
    await waitFor(() => expect(screen.queryByTestId('td-synnex-sftp-host-key-changed')).toBeNull());
    expect(screen.getByTestId('td-synnex-sftp-host-key').textContent).toContain(FP_B);
  });
});

describe('TdSynnexSftpPanel: settings that were not read', () => {
  const puts = () => fetchWithAuth.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'PUT');
  let status: Response;

  beforeEach(() => {
    vi.clearAllMocks();
    status = jsonResponse({ error: 'Boom' }, 500);
    fetchWithAuth.mockImplementation((url: string) => {
      if (url.includes('/config')) return Promise.resolve(jsonResponse(statusPayload));
      if (url.includes('/test')) return Promise.resolve(jsonResponse({ data: { success: true, fileFound: true } }));
      return Promise.resolve(status);
    });
  });

  it('shows the error with Retry and no form, and Retry brings the stored values', async () => {
    render(<TdSynnexSftpPanel />);
    expect(await screen.findByTestId('td-synnex-sftp-load-error')).toHaveTextContent('Boom');
    expect(screen.queryByTestId('td-synnex-sftp-save')).toBeNull();
    expect(screen.queryByTestId('td-synnex-sftp-account-number')).toBeNull();

    status = jsonResponse(statusPayload);
    fireEvent.click(screen.getByTestId('td-synnex-sftp-load-error-retry'));
    expect(await screen.findByTestId('td-synnex-sftp-account-number')).toHaveValue('123456');
    expect(puts()).toHaveLength(0);
  });

  it('sends only what was changed', async () => {
    status = jsonResponse(statusPayload);
    render(<TdSynnexSftpPanel />);
    fireEvent.click(await screen.findByTestId('td-synnex-sftp-enabled'));
    fireEvent.click(screen.getByTestId('td-synnex-sftp-save'));
    await waitFor(() => expect(puts()).toHaveLength(1));
    // The region is always sent: the server falls back to US without it.
    expect(JSON.parse((puts()[0]![1] as RequestInit).body as string)).toEqual({ region: 'US', enabled: false });
  });

  it('keeps unsaved edits through a connection test', async () => {
    status = jsonResponse(statusPayload);
    render(<TdSynnexSftpPanel />);
    fireEvent.change(await screen.findByTestId('td-synnex-sftp-account-number'), { target: { value: '999' } });
    fireEvent.click(screen.getByTestId('td-synnex-sftp-test'));
    await waitFor(() => expect(fetchWithAuth.mock.calls.filter(([u]) => String(u).includes('/status'))).toHaveLength(2));
    await waitFor(() => expect(screen.getByTestId('td-synnex-sftp-test')).toBeEnabled());
    expect(screen.getByTestId('td-synnex-sftp-account-number')).toHaveValue('999');
  });
});

describe('TdSynnexSftpPanel in another language', () => {
  afterEach(async () => { await act(() => applyLocale('en')); });

  it.each([
    ['td-synnex-sftp-save', '/config', de.tDSYNNEXPriceFileSettingsFailedToSave],
    ['td-synnex-sftp-test', '/test', de.tDSYNNEXPriceFileConnectionTestFailed],
    ['td-synnex-sftp-sync', '/sync', de.tDSYNNEXPriceFileSyncCouldNotBeQueued],
    ['td-synnex-sftp-host-key-accept', '/host-key/accept', de.serverKeyCouldNotBeAccepted],
  ])('%s says in German that it failed', async (button, failing, text) => {
    fetchWithAuth.mockReset();
    showToast.mockReset();
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.includes(failing)) throw new Error('boom');
      return jsonResponse({ data: {
        ...statusPayload.data,
        hostKey: { fingerprint: 'SHA256:a', pinnedAt: '2026-07-10T02:00:00.000Z' },
        hostKeyPresented: { fingerprint: 'SHA256:b', seenAt: '2026-07-11T02:00:00.000Z' },
      } });
    });
    render(<TdSynnexSftpPanel />);
    await screen.findByTestId('td-synnex-sftp-panel');
    await act(async () => { await applyLocale('de-DE'); });
    fireEvent.click(screen.getByTestId(button));
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    expect(showToast.mock.calls.at(-1)?.[0].message).toBe(text);
  });
});
