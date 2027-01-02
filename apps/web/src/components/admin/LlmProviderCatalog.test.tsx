import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({ fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a), registerOrgIdProvider: vi.fn() }));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (...a: unknown[]) => showToast(...a) }));

// Deliberately NOT mocking runAction: these tests exercise the real
// no-silent-mutations wrapper so failure toasts carry the API's `error` text.
import LlmProviderCatalog from './LlmProviderCatalog';
import { CHIP_TONE } from '../shared/chipTones';
import { leavingAsks } from '@/__tests__/leavingAsks';

function jsonRes(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

const draftEntry = {
  entryId: 'entry-1',
  slug: 'openrouter',
  name: 'OpenRouter',
  status: 'draft',
  activeRevisionId: null,
  notes: null,
  createdAt: '2026-08-01T00:00:00Z',
  revisions: [
    {
      revisionId: 'rev-1',
      revision: 1,
      baseUrl: 'https://openrouter.ai/api/anthropic',
      authMode: 'x-api-key',
      modelMap: {
        'claude-sonnet-4-6': {
          providerModel: 'anthropic/claude-sonnet-4-6',
          inputCentsPerM: 300,
          outputCentsPerM: 1500,
          cacheReadCentsPerM: 30,
          cacheWriteCentsPerM: 375,
        },
      },
      dataNote: null,
      createdAt: '2026-08-01T00:00:00Z',
      verifiedModels: [],
      verifications: [],
    },
  ],
};

/** Route the mock fetch by method+url; GET / falls through to `initial`. */
function mockApi(initial: unknown, handlers: Record<string, () => Response> = {}) {
  fetchWithAuth.mockImplementation((url: string, options?: RequestInit) => {
    const method = options?.method ?? 'GET';
    const handler = handlers[`${method} ${url}`];
    if (handler) return Promise.resolve(handler());
    if (method === 'GET' && url === '/admin/llm-provider-catalog') return Promise.resolve(jsonRes(initial));
    if (method === 'GET' && url === '/admin/ai-models') {
      return Promise.resolve(jsonRes({
        models: [
          { modelId: 'claude-sonnet-4-6', lifecycle: 'available' },
          { modelId: 'vendor-new-model', lifecycle: 'available' },
          { modelId: 'vendor-retired-model', lifecycle: 'retired' },
        ],
        planOptions: [],
      }));
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  });
}

beforeEach(() => {
  fetchWithAuth.mockReset();
  showToast.mockReset();
});

describe('LlmProviderCatalog', () => {
  it('draws a card for each provider on a phone, with its name, state, revisions and buttons', async () => {
    mockApi([{ ...draftEntry, status: 'listed' }]);
    render(<LlmProviderCatalog />);
    const toggle = await screen.findByTestId('llm-catalog-card-entry-1-toggle');
    const cards = within(screen.getByTestId('responsive-table-cards'));
    for (const text of ['OpenRouter', 'openrouter', 'Listed']) expect(cards.getByText(text)).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(cards.getByRole('button', { name: 'Run verification: claude-sonnet-4-6' })).toBeInTheDocument();
    fireEvent.click(cards.getByRole('button', { name: 'Delist: OpenRouter' }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('OpenRouter');
  });

  it('says in words on a card why List and Activate are off', async () => {
    mockApi([draftEntry]);
    render(<LlmProviderCatalog />);
    fireEvent.click(await screen.findByTestId('llm-catalog-card-entry-1-toggle'));
    const cards = within(screen.getByTestId('responsive-table-cards'));
    for (const id of ['llm-catalog-card-entry-1-list', 'llm-catalog-card-revision-rev-1-activate']) {
      const button = screen.getByTestId(id);
      expect(button).toBeDisabled();
      expect(cards.getByText(button.getAttribute('title')!)).toBeVisible();
      expect(button).toHaveAttribute('aria-describedby', cards.getByText(button.getAttribute('title')!).id);
    }
  });

  // A fixed blue is another blue than every other main button in the dark theme.
  it('paints its main button as the other pages do', async () => {
    mockApi([]);
    render(<LlmProviderCatalog />);
    expect(screen.getByTestId('llm-catalog-add-entry')).toHaveClass('bg-primary', 'text-primary-foreground', 'hover:bg-primary/90');
  });

  // An expanded provider with no revisions said "No catalog entries yet." —
  // the page-level empty state — directly under a list showing that entry.
  it('says the provider has no revisions, not that the catalog is empty', async () => {
    mockApi([{ ...draftEntry, revisions: [] }]);
    render(<LlmProviderCatalog />);
    fireEvent.click(await screen.findByTestId('llm-catalog-row-entry-1-toggle'));
    const panel = await screen.findByTestId('llm-catalog-revisions-entry-1');
    expect(panel.textContent).toContain('No revisions yet.');
    expect(panel.textContent).not.toContain('No catalog entries yet.');
  });

  it('shows a platform-admin-required panel on a 403', async () => {
    mockApi(null);
    fetchWithAuth.mockResolvedValue(jsonRes({ error: 'platform admin access required' }, 403));
    render(<LlmProviderCatalog />);
    await screen.findByTestId('llm-catalog-requires-platform-admin');
  });

  it('renders catalog entries with slug, name, and status', async () => {
    mockApi([draftEntry]);
    render(<LlmProviderCatalog />);
    await screen.findAllByText('OpenRouter');
    expect(within(screen.getByTestId('llm-catalog-row-entry-1')).getByText('openrouter')).toBeTruthy();
    expect(screen.getByTestId('llm-catalog-row-entry-1-status').textContent).toBe('Draft');
    expect(screen.getByTestId('llm-catalog-total').textContent).toBe('1');
  });

  // A light patch of a fixed colour stays light on the dark page.
  it('paints its badges in the tones of the theme', async () => {
    const [revision] = draftEntry.revisions;
    const verified = { ...revision, verifiedModels: ['claude-sonnet-4-6'] };
    mockApi([
      { ...draftEntry, status: 'listed', activeRevisionId: 'rev-1', revisions: [verified] },
      { ...draftEntry, entryId: 'entry-2', slug: 'other', name: 'Other', status: 'delisted' },
    ]);
    render(<LlmProviderCatalog />);
    expect(await screen.findByTestId('llm-catalog-row-entry-1-status')).toHaveClass('border', CHIP_TONE.success);
    expect(screen.getByTestId('llm-catalog-row-entry-2-status')).toHaveClass('border', CHIP_TONE.danger);
    fireEvent.click(screen.getByTestId('llm-catalog-row-entry-1-toggle'));
    expect(await screen.findByTestId('llm-catalog-revision-rev-1-claude-sonnet-4-6-verified-badge')).toHaveClass('border', CHIP_TONE.success);
    expect(screen.getByTestId('llm-catalog-revision-rev-1-active-badge')).toHaveClass('border', CHIP_TONE.info);
  });

  it('offers every non-retired registry model in the revision model map (W01 #7599)', async () => {
    mockApi([{
      entryId: 'e1', slug: 'gw', name: 'Gateway', status: 'draft', activeRevisionId: null, notes: null,
      createdAt: '2026-11-13T00:00:00.000Z', updatedAt: '2026-11-13T00:00:00.000Z', revisions: [],
    }]);
    render(<LlmProviderCatalog />);
    await screen.findByTestId('llm-catalog-row-e1');
    fireEvent.click(screen.getByTestId('llm-catalog-row-e1-toggle'));
    fireEvent.click(await screen.findByTestId('llm-catalog-row-e1-add-revision'));
    expect(await screen.findByTestId('llm-catalog-modelmap-vendor-new-model')).toBeTruthy();
    expect(screen.getByTestId('llm-catalog-modelmap-claude-sonnet-4-6')).toBeTruthy();
    expect(screen.queryByTestId('llm-catalog-modelmap-vendor-retired-model')).toBeNull();
  });

  it('a failed read is an error with Retry, not an empty catalog with 0 entries', async () => {
    let fail = true;
    mockApi([draftEntry], {
      'GET /admin/llm-provider-catalog': () => (fail ? jsonRes({ error: 'Service unavailable' }, 503) : jsonRes([draftEntry])),
    });
    render(<LlmProviderCatalog />);
    expect(await screen.findByTestId('llm-catalog-error')).toHaveTextContent('Service unavailable');
    expect(screen.queryByTestId('llm-catalog-empty')).toBeNull();
    expect(screen.getByTestId('llm-catalog-total')).not.toHaveTextContent('0');

    fail = false;
    fireEvent.click(screen.getByTestId('llm-catalog-error-retry'));
    expect(await screen.findByTestId('llm-catalog-row-entry-1')).toBeInTheDocument();
    expect(screen.queryByTestId('llm-catalog-error')).toBeNull();
  });

  it('an answer that is no list is a failed read', async () => {
    mockApi({ entries: [] });
    render(<LlmProviderCatalog />);
    expect(await screen.findByTestId('llm-catalog-error')).toBeInTheDocument();
    expect(screen.queryByTestId('llm-catalog-empty')).toBeNull();
  });

  it('keeps the catalog when only the models to map cannot be read, says so, and reads them on Retry', async () => {
    let fail = true;
    mockApi([draftEntry], {
      'GET /admin/ai-models': () => (fail
        ? jsonRes({ error: 'Service unavailable' }, 503)
        : jsonRes({ models: [{ modelId: 'vendor-new-model', lifecycle: 'available' }] })),
    });
    render(<LlmProviderCatalog />);
    expect(await screen.findByTestId('llm-catalog-models-error')).toBeInTheDocument();
    expect(screen.getByTestId('llm-catalog-row-entry-1')).toBeInTheDocument();
    expect(screen.queryByTestId('llm-catalog-error')).toBeNull();

    fail = false;
    fireEvent.click(screen.getByTestId('llm-catalog-models-error-retry'));
    await waitFor(() => expect(screen.queryByTestId('llm-catalog-models-error')).toBeNull());
    fireEvent.click(await screen.findByTestId('llm-catalog-row-entry-1-add-revision'));
    expect(await screen.findByTestId('llm-catalog-modelmap-vendor-new-model')).toBeInTheDocument();
  });

  describe('prices of a revision', () => {
    const MODEL = 'llm-catalog-modelmap-vendor-new-model';
    const POST = '/admin/llm-provider-catalog/entry-1/revisions';
    const posted = () => fetchWithAuth.mock.calls.find(([url, opts]) => url === POST && (opts as RequestInit)?.method === 'POST');
    const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });

    async function openForm() {
      mockApi([draftEntry], { [`POST ${POST}`]: () => jsonRes({ id: 'rev-2' }, 201) });
      render(<LlmProviderCatalog />);
      fireEvent.click(await screen.findByTestId('llm-catalog-row-entry-1-add-revision'));
      type('llm-catalog-revision-baseurl', 'https://gateway.example/api');
      fireEvent.click(await screen.findByTestId(`${MODEL}-included`));
      type(`${MODEL}-providermodel`, 'vendor/new');
    }

    it('start empty, not at 0', async () => {
      await openForm();
      for (const field of ['input', 'output', 'cacheread', 'cachewrite']) {
        expect((screen.getByTestId(`${MODEL}-${field}`) as HTMLInputElement).value).toBe('');
      }
    });

    it('each filled field still shows its name', async () => {
      await openForm();
      for (const [field, name] of [
        ['providermodel', 'Provider model id'], ['input', 'Input'], ['output', 'Output'], ['cacheread', 'Cache read'], ['cachewrite', 'Cache write'],
      ] as const) {
        if (field !== 'providermodel') type(`${MODEL}-${field}`, '300');
        const control = screen.getByTestId(`${MODEL}-${field}`);
        expect(within(control.closest('label') ?? control).getByText(name)).toBeVisible();
        expect(control).toHaveAccessibleName(name);
      }
    });

    it('an empty price is refused at its field and nothing is saved', async () => {
      await openForm();
      type(`${MODEL}-input`, '300');
      type(`${MODEL}-output`, '1500');
      type(`${MODEL}-cacheread`, '30');
      fireEvent.click(screen.getByTestId('llm-catalog-revision-submit'));

      const missing = screen.getByTestId(`${MODEL}-cachewrite`);
      await waitFor(() => expect(missing).toHaveAttribute('aria-invalid', 'true'));
      await waitFor(() => expect(missing).toHaveFocus());
      expect(missing).toHaveAccessibleName(/cache write/i);
      expect(missing).toHaveAccessibleDescription(/enter every price/i);
      expect(screen.getByTestId(`${MODEL}-input`)).not.toHaveAttribute('aria-invalid', 'true');
      expect(posted()).toBeUndefined();
    });

    it.each(['1.5', '-3'])('refuses %s, which is not a whole number of cents', async (value) => {
      await openForm();
      for (const field of ['output', 'cacheread', 'cachewrite']) type(`${MODEL}-${field}`, '5');
      type(`${MODEL}-input`, value);
      fireEvent.click(screen.getByTestId('llm-catalog-revision-submit'));
      await waitFor(() => expect(screen.getByTestId(`${MODEL}-input`)).toHaveAttribute('aria-invalid', 'true'));
      expect(posted()).toBeUndefined();
    });

    it('refuses an empty price also when the models arrived after the form was opened', async () => {
      let answer: ((response: Response) => void) | null = null;
      let first = true;
      mockApi([draftEntry]);
      const route = fetchWithAuth.getMockImplementation()!;
      fetchWithAuth.mockImplementation((url: string, options?: RequestInit) => {
        if (url !== '/admin/ai-models') return route(url, options);
        if (first) { first = false; return Promise.resolve(jsonRes({}, 503)); }
        return new Promise<Response>((resolve) => { answer = resolve; });
      });
      render(<LlmProviderCatalog />);
      fireEvent.click(await screen.findByTestId('llm-catalog-models-error-retry'));
      fireEvent.click(screen.getByTestId('llm-catalog-row-entry-1-add-revision'));
      type('llm-catalog-revision-baseurl', 'https://gateway.example/api');
      answer!(jsonRes({ models: [{ modelId: 'vendor-new-model', lifecycle: 'available' }] }));
      fireEvent.click(await screen.findByTestId(`${MODEL}-included`));
      fireEvent.click(screen.getByTestId('llm-catalog-revision-submit'));
      await waitFor(() => expect(screen.getByTestId(`${MODEL}-input`)).toHaveAttribute('aria-invalid', 'true'));
    });

    it('a 0 that was typed is saved as 0', async () => {
      await openForm();
      type(`${MODEL}-input`, '300');
      type(`${MODEL}-output`, '1500');
      type(`${MODEL}-cacheread`, '0');
      type(`${MODEL}-cachewrite`, '0');
      expect(leavingAsks()).toBe(true);
      fireEvent.click(screen.getByTestId('llm-catalog-revision-submit'));
      await waitFor(() => expect(posted()).toBeDefined());
      await waitFor(() => expect(screen.queryByTestId('llm-catalog-revision-baseurl')).toBeNull());
      expect(leavingAsks()).toBe(false);
      expect(JSON.parse(String((posted()![1] as RequestInit).body)).modelMap).toEqual({
        'vendor-new-model': {
          providerModel: 'vendor/new', inputCentsPerM: 300, outputCentsPerM: 1500, cacheReadCentsPerM: 0, cacheWriteCentsPerM: 0,
        },
      });
    });
  });

  it('shows empty state when no entries returned', async () => {
    mockApi([]);
    render(<LlmProviderCatalog />);
    await screen.findByTestId('llm-catalog-empty');
  });

  it('creates a new catalog entry via runAction and refetches', async () => {
    mockApi([], {
      'POST /admin/llm-provider-catalog': () => jsonRes({ id: 'entry-2' }, 201),
    });
    render(<LlmProviderCatalog />);
    await screen.findByTestId('llm-catalog-empty');

    fireEvent.click(screen.getByTestId('llm-catalog-add-entry'));
    fireEvent.change(screen.getByTestId('llm-catalog-entry-slug'), { target: { value: 'litellm' } });
    fireEvent.change(screen.getByTestId('llm-catalog-entry-name'), { target: { value: 'LiteLLM' } });

    mockApi([{ ...draftEntry, entryId: 'entry-2', slug: 'litellm', name: 'LiteLLM', revisions: [] }], {
      'POST /admin/llm-provider-catalog': () => jsonRes({ id: 'entry-2' }, 201),
    });

    fireEvent.click(screen.getByTestId('llm-catalog-entry-submit'));

    await screen.findAllByText('LiteLLM');
    const call = fetchWithAuth.mock.calls.find(([url, opts]) => url === '/admin/llm-provider-catalog' && (opts as RequestInit)?.method === 'POST');
    expect(call).toBeTruthy();
    const body = JSON.parse((call![1] as RequestInit).body as string);
    expect(body).toEqual({ slug: 'litellm', name: 'LiteLLM', notes: undefined });
  });

  it('toasts the API error message when entry creation fails', async () => {
    mockApi([], {
      'POST /admin/llm-provider-catalog': () => jsonRes({ error: 'Unsupported catalog model ids: foo' }, 400),
    });
    render(<LlmProviderCatalog />);
    await screen.findByTestId('llm-catalog-empty');

    fireEvent.click(screen.getByTestId('llm-catalog-add-entry'));
    fireEvent.change(screen.getByTestId('llm-catalog-entry-slug'), { target: { value: 'x' } });
    fireEvent.change(screen.getByTestId('llm-catalog-entry-name'), { target: { value: 'X' } });
    fireEvent.click(screen.getByTestId('llm-catalog-entry-submit'));

    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
        type: 'error',
        message: 'Unsupported catalog model ids: foo',
      }));
    });
  });

  it('expands a row to show its revisions and disables activate until every mapped model is verified', async () => {
    mockApi([draftEntry]);
    render(<LlmProviderCatalog />);
    await screen.findAllByText('OpenRouter');

    fireEvent.click(screen.getByTestId('llm-catalog-row-entry-1-toggle'));

    await screen.findByTestId('llm-catalog-revision-rev-1');
    const activateBtn = screen.getByTestId('llm-catalog-revision-rev-1-activate') as HTMLButtonElement;
    expect(activateBtn.disabled).toBe(true);
  });

  it('names each button with what it is about (two revisions of one address and model too)', async () => {
    const [first] = draftEntry.revisions;
    mockApi([
      { ...draftEntry, revisions: [first, { ...first, revisionId: 'rev-2', revision: 2 }, { ...first, revisionId: 'rev-3', revision: 3, baseUrl: 'https://llm.example.com', modelMap: { 'vendor-new-model': first!.modelMap['claude-sonnet-4-6'] } }] },
      { ...draftEntry, entryId: 'entry-2', slug: 'litellm', name: 'LiteLLM', status: 'listed', revisions: [] },
    ]);
    render(<LlmProviderCatalog />);
    fireEvent.click(await screen.findByTestId('llm-catalog-row-entry-1-toggle'));
    await screen.findByTestId('llm-catalog-revision-rev-1');
    for (const [name, id] of [
      ['List: OpenRouter', 'row-entry-1-list'],
      ['Delist: OpenRouter', 'row-entry-1-delist'],
      ['Delist: LiteLLM', 'row-entry-2-delist'],
      ['Activate: https://openrouter.ai/api/anthropic (Revision 1)', 'revision-rev-1-activate'],
      ['Activate: https://openrouter.ai/api/anthropic (Revision 2)', 'revision-rev-2-activate'],
      ['Activate: https://llm.example.com', 'revision-rev-3-activate'],
      ['Run verification: claude-sonnet-4-6 (Revision 1)', 'revision-rev-1-claude-sonnet-4-6-verify'],
      ['Run verification: claude-sonnet-4-6 (Revision 2)', 'revision-rev-2-claude-sonnet-4-6-verify'],
      ['Run verification: vendor-new-model', 'revision-rev-3-vendor-new-model-verify'],
    ]) expect(within(screen.getByTestId('responsive-table-desktop')).getByRole('button', { name })).toBe(screen.getByTestId(`llm-catalog-${id}`));
  });

  it('enables activate once the mapped model shows a passing verification', async () => {
    const verifiedEntry = {
      ...draftEntry,
      revisions: [{
        ...draftEntry.revisions[0],
        verifiedModels: ['claude-sonnet-4-6'],
      }],
    };
    mockApi([verifiedEntry]);
    render(<LlmProviderCatalog />);
    await screen.findAllByText('OpenRouter');
    fireEvent.click(screen.getByTestId('llm-catalog-row-entry-1-toggle'));

    await screen.findByTestId('llm-catalog-revision-rev-1');
    const activateBtn = screen.getByTestId('llm-catalog-revision-rev-1-activate') as HTMLButtonElement;
    expect(activateBtn.disabled).toBe(false);
  });

  it('runs a verification with a transient key and clears it afterward', async () => {
    mockApi([draftEntry], {
      'POST /admin/llm-provider-catalog/revisions/rev-1/verify': () => jsonRes({ passed: true, steps: [], harnessVersion: 'v1' }),
    });
    render(<LlmProviderCatalog />);
    await screen.findAllByText('OpenRouter');
    fireEvent.click(screen.getByTestId('llm-catalog-row-entry-1-toggle'));
    await screen.findByTestId('llm-catalog-revision-rev-1');

    fireEvent.click(screen.getByTestId('llm-catalog-revision-rev-1-claude-sonnet-4-6-verify'));
    expect(screen.getByTestId('llm-catalog-verify-modal')).toBeTruthy();

    const keyInput = screen.getByTestId('llm-catalog-verify-apikey') as HTMLInputElement;
    fireEvent.change(keyInput, { target: { value: 'sk-transient-test-key' } });
    fireEvent.click(screen.getByTestId('llm-catalog-verify-submit'));

    await screen.findByTestId('llm-catalog-verify-result');
    expect(screen.getByTestId('llm-catalog-verify-result').textContent).toBe('Passed');
    expect(screen.getByTestId('llm-catalog-verify-result')).toHaveClass('border', CHIP_TONE.success);
    // The key must never linger in the input once the request completes.
    expect((screen.getByTestId('llm-catalog-verify-apikey') as HTMLInputElement).value).toBe('');

    const call = fetchWithAuth.mock.calls.find(([url]) => url === '/admin/llm-provider-catalog/revisions/rev-1/verify');
    expect(call).toBeTruthy();
    const body = JSON.parse((call![1] as RequestInit).body as string);
    expect(body).toEqual({ modelId: 'claude-sonnet-4-6', apiKey: 'sk-transient-test-key' });
  });

  it('renders each diagnostic step and its message, not just the verdict pill', async () => {
    mockApi([draftEntry], {
      'POST /admin/llm-provider-catalog/revisions/rev-1/verify': () => jsonRes({
        passed: false,
        steps: [
          { name: 'DNS resolution', ok: true },
          { name: 'HTTP request', ok: false, detail: 'HTTP 405 Method Not Allowed' },
        ],
        harnessVersion: 'v1',
      }),
    });
    render(<LlmProviderCatalog />);
    await screen.findAllByText('OpenRouter');
    fireEvent.click(screen.getByTestId('llm-catalog-row-entry-1-toggle'));
    await screen.findByTestId('llm-catalog-revision-rev-1');

    fireEvent.click(screen.getByTestId('llm-catalog-revision-rev-1-claude-sonnet-4-6-verify'));
    const keyInput = screen.getByTestId('llm-catalog-verify-apikey') as HTMLInputElement;
    fireEvent.change(keyInput, { target: { value: 'sk-transient-test-key' } });
    fireEvent.click(screen.getByTestId('llm-catalog-verify-submit'));

    expect(await screen.findByTestId('llm-catalog-verify-result')).toHaveClass('border', CHIP_TONE.danger);
    expect(screen.getByText('HTTP 405 Method Not Allowed')).toBeTruthy();
    expect(screen.getByText('DNS resolution')).toBeTruthy();
    expect(screen.getByText('HTTP request')).toBeTruthy();
  });

  describe('a verification with the keyboard and a screen reader', () => {
    const VERIFY = 'POST /admin/llm-provider-catalog/revisions/rev-1/verify';
    const openForm = async (written: () => Response | Promise<Response>) => {
      mockApi([draftEntry], { [VERIFY]: written as () => Response });
      render(<LlmProviderCatalog />);
      await screen.findAllByText('OpenRouter');
      fireEvent.click(screen.getByTestId('llm-catalog-row-entry-1-toggle'));
      const user = userEvent.setup();
      act(() => screen.getByTestId('llm-catalog-revision-rev-1-claude-sonnet-4-6-verify').focus());
      await user.keyboard('{Enter}');
      await waitFor(() => expect(screen.getByTestId('llm-catalog-verify-apikey')).toHaveFocus());
      await user.keyboard('test-key');
      const run = screen.getByTestId('llm-catalog-verify-submit');
      for (let i = 0; i < 3 && document.activeElement !== run; i += 1) await user.tab();
      expect(run).toHaveFocus();
      return { user, run, form: within(screen.getByTestId('llm-catalog-verify-modal')) };
    };
    const verifyCalls = () => fetchWithAuth.mock.calls.filter(([url]) => String(url).endsWith('/verify'));

    it('reads a passed result once, in a region that was there before', async () => {
      const { user, form } = await openForm(() => jsonRes({ passed: true, steps: [{ name: 'DNS resolution', ok: true }] }));
      const region = form.getByRole('status');
      expect(region).toBeEmptyDOMElement();
      await user.keyboard('{Enter}');
      await waitFor(() => expect(region).toHaveTextContent('Passed'));
      expect(within(region).getByRole('listitem')).toHaveTextContent('DNS resolution: Passed');
      expect(form.getByRole('alert')).toBeEmptyDOMElement();
    });

    it('reads a failed result once as an alert, and says in words which step failed', async () => {
      const { user, form } = await openForm(() => jsonRes({
        passed: false,
        steps: [{ name: 'DNS resolution', ok: true }, { name: 'HTTP request', ok: false, detail: 'HTTP 405' }],
      }));
      const region = form.getByRole('alert');
      expect(region).toBeEmptyDOMElement();
      await user.keyboard('{Enter}');
      await waitFor(() => expect(region).toHaveTextContent('Failed'));
      const [dns, http] = within(region).getAllByRole('listitem');
      expect(dns).toHaveTextContent('DNS resolution: Passed');
      expect(http).toHaveTextContent('HTTP request: Failed');
      expect(form.getByRole('status')).toBeEmptyDOMElement();
    });

    it('keeps the focus on the button while the check runs and after it, and a second press sends nothing', async () => {
      let answer!: (response: Response) => void;
      const { user, run } = await openForm(() => new Promise<Response>((resolve) => { answer = resolve; }));
      await user.keyboard('{Enter}');
      expect(run).toHaveFocus();
      expect(run).toHaveAttribute('aria-disabled', 'true');
      await user.keyboard('{Enter}');
      expect(verifyCalls()).toHaveLength(1);
      await act(async () => answer(jsonRes({ passed: true, steps: [] })));
      expect(run).toHaveFocus();
      // The key is gone by now: there is nothing to send.
      await user.keyboard('{Enter}');
      expect(verifyCalls()).toHaveLength(1);
    });

    it('a refused request is one alert, and the focus stays on the button for the next try', async () => {
      const { user, run, form } = await openForm(() => jsonRes({ error: 'Refused' }, 422));
      await user.keyboard('{Enter}');
      await form.findByText('Refused');
      expect(form.getAllByRole('alert').filter((one) => one.textContent?.includes('Refused'))).toHaveLength(1);
      expect(run).toHaveFocus();
      await user.keyboard('{Enter}');
      await waitFor(() => expect(verifyCalls()).toHaveLength(2));
    });
  });

  describe('the List button mirrors the activation gate', () => {
    // The API re-runs assertAllModelsVerified on a `listed` transition, so an
    // enabled List button on a half-verified active revision is a button whose
    // only outcome is a 409 toast. It has to read the SAME allVerified rule the
    // Activate button does, not merely "an active revision exists".
    const withActiveRevision = (verifiedModels: string[]) => ({
      ...draftEntry,
      activeRevisionId: 'rev-1',
      revisions: [{ ...draftEntry.revisions[0], verifiedModels }],
    });

    it('disables List when the entry has no active revision at all', async () => {
      mockApi([draftEntry]);
      render(<LlmProviderCatalog />);
      await screen.findAllByText('OpenRouter');

      const listBtn = screen.getByTestId('llm-catalog-row-entry-1-list') as HTMLButtonElement;
      expect(listBtn.disabled).toBe(true);
    });

    it('disables List when the active revision has an unverified mapped model', async () => {
      mockApi([withActiveRevision([])]);
      render(<LlmProviderCatalog />);
      await screen.findAllByText('OpenRouter');

      const listBtn = screen.getByTestId('llm-catalog-row-entry-1-list') as HTMLButtonElement;
      expect(listBtn.disabled).toBe(true);
      // A disabled control with no explanation is the failure mode this
      // replaces — the operator has to be told to go verify the revision.
      expect(listBtn.title).toBe(
        'Every mapped model on the active revision needs a passing verification before this provider can be listed.',
      );
    });

    it('enables List once every model on the active revision is verified', async () => {
      mockApi([withActiveRevision(['claude-sonnet-4-6'])]);
      render(<LlmProviderCatalog />);
      await screen.findAllByText('OpenRouter');

      const listBtn = screen.getByTestId('llm-catalog-row-entry-1-list') as HTMLButtonElement;
      expect(listBtn.disabled).toBe(false);
      expect(listBtn.title).toBe('');
    });
  });

  it('sets status to delisted via runAction after confirm', async () => {
    mockApi([draftEntry], {
      'PATCH /admin/llm-provider-catalog/entry-1/status': () => jsonRes({ success: true }),
    });
    render(<LlmProviderCatalog />);
    await screen.findAllByText('OpenRouter');

    mockApi([{ ...draftEntry, status: 'delisted' }], {
      'PATCH /admin/llm-provider-catalog/entry-1/status': () => jsonRes({ success: true }),
    });
    fireEvent.click(screen.getByTestId('llm-catalog-row-entry-1-delist'));
    fireEvent.click(await screen.findByTestId('llm-catalog-delist-confirm'));

    await waitFor(() => {
      expect(screen.getByTestId('llm-catalog-row-entry-1-status').textContent).toBe('Delisted');
    });
  });
});
