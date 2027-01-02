import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HIDDEN_FEATURE_KEYS,
  HIDDEN_FEATURE_LABELS,
  type AdminPartnerPreviewRow,
  type AdminPreviewFeatureRow,
  type HiddenFeatureKey,
} from '@breeze/shared';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({ fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (...a: unknown[]) => showToast(...a) }));

// runAction is deliberately NOT mocked: the writes go through the real wrapper,
// so a failure toast carries the API's error text and a success toasts once.
import PreviewFeaturesAdmin from './PreviewFeaturesAdmin';

const ACME = '11111111-1111-4111-8111-111111111111';
const BETA = '22222222-2222-4222-8222-222222222222';

function jsonRes(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

type Overrides = Partial<Record<HiddenFeatureKey, Partial<AdminPreviewFeatureRow>>>;

/** One row per hidden key in registry order: two keys switchable per partner, one on for everyone. */
function featureRows(overrides: Overrides = {
  asset_circuits: { partnerPreviewable: true, partners: [{ id: ACME, name: 'Acme MSP' }, { id: BETA, name: 'Beta IT' }] },
  device_compare: { partnerPreviewable: true },
  session_recording: { serverWide: true },
}): AdminPreviewFeatureRow[] {
  return HIDDEN_FEATURE_KEYS.map((key) => ({
    key,
    name: HIDDEN_FEATURE_LABELS[key].name,
    description: HIDDEN_FEATURE_LABELS[key].description,
    partnerPreviewable: false,
    serverWide: false,
    partners: [],
    ...overrides[key],
  }));
}

function partnerRows(features: AdminPreviewFeatureRow[], enabled: Partial<Record<HiddenFeatureKey, Partial<AdminPartnerPreviewRow>>> = {
  asset_circuits: {
    enabled: true,
    enabledAt: '2026-12-08T10:00:00.000Z',
    reason: 'Lab tenant for circuits',
    enabledBy: { id: '33333333-3333-4333-8333-333333333333', name: 'Ada Admin', email: 'ada@breeze.test' },
  },
}): AdminPartnerPreviewRow[] {
  return features.map((f) => ({
    key: f.key,
    partnerPreviewable: f.partnerPreviewable,
    serverWide: f.serverWide,
    enabled: false,
    enabledAt: null,
    reason: null,
    enabledBy: null,
    ...enabled[f.key],
  }));
}

type Handler = (options?: RequestInit) => Response;

/** Routes the mock fetch by `METHOD url`; unknown requests fail the test loudly. */
function mockApi(handlers: Record<string, Handler>) {
  fetchWithAuth.mockImplementation((url: string, options?: RequestInit) => {
    const method = options?.method ?? 'GET';
    const exact = handlers[`${method} ${url}`];
    if (exact) return Promise.resolve(exact(options));
    if (method === 'GET' && url.startsWith('/admin/partners?')) {
      const search = handlers['GET /admin/partners?'];
      if (search) return Promise.resolve(search(options));
    }
    return Promise.reject(new Error(`Unexpected request: ${method} ${url}`));
  });
}

const PARTNER_LIST = { data: [{ id: ACME, name: 'Acme MSP', status: 'active' }, { id: BETA, name: 'Beta IT', status: 'active' }] };

function defaultHandlers(features = featureRows()): Record<string, Handler> {
  return {
    'GET /admin/preview-features': () => jsonRes({ data: features }),
    'GET /admin/partners?': () => jsonRes(PARTNER_LIST),
    [`GET /admin/partners/${ACME}/preview-features`]: () =>
      jsonRes({ partner: { id: ACME, name: 'Acme MSP' }, data: partnerRows(features) }),
    [`GET /admin/partners/${BETA}/preview-features`]: () =>
      jsonRes({ partner: { id: BETA, name: 'Beta IT' }, data: partnerRows(features, {}) }),
  };
}

function desktop() {
  return within(screen.getByTestId('responsive-table-desktop'));
}

/** The desktop table once it has rendered (it appears after the first read answers). */
async function findDesktop() {
  return within(await screen.findByTestId('responsive-table-desktop'));
}

function requested(url: string, method = 'GET') {
  return fetchWithAuth.mock.calls.some(
    ([u, o]) => u === url && ((o as RequestInit | undefined)?.method ?? 'GET') === method,
  );
}

beforeEach(() => {
  fetchWithAuth.mockReset();
  showToast.mockReset();
  window.history.replaceState(null, '', '/admin/preview-features');
});

describe('PreviewFeaturesAdmin', () => {
  it('lists one row per hidden key in registry order with its Everyone state', async () => {
    mockApi(defaultHandlers());
    render(<PreviewFeaturesAdmin />);

    await waitFor(() => expect(desktop().getAllByTestId(/^preview-row-/)).toHaveLength(HIDDEN_FEATURE_KEYS.length));
    const order = desktop().getAllByTestId(/^preview-row-/).map((row) => row.getAttribute('data-testid'));
    expect(order).toEqual(HIDDEN_FEATURE_KEYS.map((key) => `preview-row-${key}`));

    expect(desktop().getByTestId('preview-everyone-session_recording').textContent).toBe('On (server)');
    expect(desktop().getByTestId('preview-everyone-asset_circuits').textContent).toBe('Off');
    expect(desktop().getByTestId('preview-row-asset_circuits').textContent).toContain('Asset circuits');
    expect(desktop().getByTestId('preview-row-asset_circuits').textContent).toContain(
      HIDDEN_FEATURE_LABELS.asset_circuits.description,
    );
    // Column heads in the Label-caps recipe.
    for (const head of ['Feature', 'Everyone']) {
      const th = desktop().getByRole('columnheader', { name: head });
      expect(th.className).toContain('uppercase');
    }
    expect(screen.getByTestId('preview-server-count').textContent).toBe('Server: 1 preview on for everyone');
  });

  it('no partner selected shows the empty state and no switches', async () => {
    mockApi(defaultHandlers());
    render(<PreviewFeaturesAdmin />);
    await screen.findByTestId('preview-no-partner');
    await waitFor(() => expect(desktop().getAllByTestId(/^preview-row-/)).toHaveLength(HIDDEN_FEATURE_KEYS.length));
    expect(screen.queryAllByRole('switch')).toHaveLength(0);
    expect(screen.getByTestId('preview-where')).toBeTruthy();
    expect(fetchWithAuth.mock.calls.some(([u]) => /\/admin\/partners\/[^/?]+\/preview-features/.test(String(u)))).toBe(false);
  });

  it('selecting a partner writes #partner=<id> and loads its state; loading with the hash restores it', async () => {
    mockApi(defaultHandlers());
    const { unmount } = render(<PreviewFeaturesAdmin />);
    fireEvent.click(await screen.findByTestId('preview-partner-picker-trigger'));
    fireEvent.click(await screen.findByTestId(`preview-partner-picker-option-${ACME}`));

    expect(window.location.hash).toBe(`#partner=${ACME}`);
    await waitFor(() => expect(requested(`/admin/partners/${ACME}/preview-features`)).toBe(true));
    await waitFor(() => expect(desktop().getAllByRole('switch').length).toBeGreaterThan(0));
    unmount();

    // A fresh load with the hash already in the URL restores the selection.
    fetchWithAuth.mockClear();
    window.history.replaceState(null, '', `/admin/preview-features#partner=${BETA}`);
    render(<PreviewFeaturesAdmin />);
    await waitFor(() => expect(requested(`/admin/partners/${BETA}/preview-features`)).toBe(true));
    await waitFor(() =>
      expect(screen.getByTestId('preview-partner-picker-trigger').textContent).toContain('Beta IT'),
    );
    expect(screen.queryByTestId('preview-no-partner')).toBeNull();
  });

  it('a previewable key not on for everyone shows a switch; a server-wide key shows On for all; a key not yet previewable shows Not yet', async () => {
    window.history.replaceState(null, '', `/admin/preview-features#partner=${ACME}`);
    mockApi(defaultHandlers());
    render(<PreviewFeaturesAdmin />);

    const on = await (await findDesktop()).findByTestId('preview-switch-asset_circuits');
    expect(on.getAttribute('aria-checked')).toBe('true');
    expect(desktop().getByTestId('preview-switch-device_compare').getAttribute('aria-checked')).toBe('false');
    expect(desktop().getByTestId('preview-partner-session_recording').textContent).toBe('On for all');
    expect(desktop().queryByTestId('preview-switch-session_recording')).toBeNull();
    expect(desktop().getByTestId('preview-partner-c2c_backup').textContent).toBe('Not yet');
    expect(desktop().queryByTestId('preview-switch-c2c_backup')).toBeNull();

    const switchedOn = desktop().getByTestId('preview-switched-on-asset_circuits');
    expect(switchedOn.textContent).toContain('Ada Admin');
    expect(switchedOn.textContent).toContain('"Lab tenant for circuits"');
    expect(switchedOn.getAttribute('title')).toContain('Lab tenant for circuits');
    expect(desktop().getByTestId('preview-switched-on-device_compare').textContent).toBe('–');
    for (const head of ['This partner', 'Switched on']) {
      expect(desktop().getByRole('columnheader', { name: head })).toBeTruthy();
    }
  });

  it('renders with no switchable key: Not yet in every row', async () => {
    const features = featureRows({});
    window.history.replaceState(null, '', `/admin/preview-features#partner=${ACME}`);
    mockApi({
      ...defaultHandlers(features),
      [`GET /admin/partners/${ACME}/preview-features`]: () =>
        jsonRes({ partner: { id: ACME, name: 'Acme MSP' }, data: partnerRows(features, {}) }),
    });
    render(<PreviewFeaturesAdmin />);
    await waitFor(() => expect(requested(`/admin/partners/${ACME}/preview-features`)).toBe(true));
    for (const key of HIDDEN_FEATURE_KEYS) {
      expect((await (await findDesktop()).findByTestId(`preview-partner-${key}`)).textContent).toBe('Not yet');
    }
    expect(screen.queryAllByRole('switch')).toHaveLength(0);
    expect(screen.getByTestId('preview-server-count').textContent).toBe('Server: 0 previews on for everyone');
  });

  it('switching on opens the dialog with the unsupported line; Confirm stays disabled until the reason has 10 characters; confirm sends PUT with the reason through runAction', async () => {
    window.history.replaceState(null, '', `/admin/preview-features#partner=${ACME}`);
    const features = featureRows();
    const putUrl = `/admin/partners/${ACME}/preview-features/device_compare`;
    const put = vi.fn((_options?: RequestInit) =>
      jsonRes({
        data: {
          ...partnerRows(features).find((r) => r.key === 'device_compare')!,
          enabled: true,
          enabledAt: '2026-12-08T12:00:00.000Z',
          reason: 'Pilot for the lab',
          enabledBy: { id: '44444444-4444-4444-8444-444444444444', name: null, email: 'grace@breeze.test' },
        },
      }),
    );
    mockApi({ ...defaultHandlers(features), [`PUT ${putUrl}`]: put });
    render(<PreviewFeaturesAdmin />);

    fireEvent.click(await (await findDesktop()).findByTestId('preview-switch-device_compare'));
    const body = await screen.findByTestId('preview-dialog-body');
    expect(body.textContent).toContain('Unsupported preview: it may not work and may change');
    expect(body.textContent).toContain('Device comparison');

    const confirm = screen.getByTestId('preview-dialog-confirm');
    fireEvent.change(screen.getByTestId('preview-dialog-reason'), { target: { value: 'too short' } });
    expect(confirm.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(confirm);
    expect(put).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId('preview-dialog-reason'), { target: { value: ' Pilot for the lab ' } });
    expect(confirm.getAttribute('aria-disabled')).toBe('false');
    const featuresReadsBefore = fetchWithAuth.mock.calls.filter(([u]) => u === '/admin/preview-features').length;
    fireEvent.click(confirm);

    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    const options = put.mock.calls[0][0] as RequestInit;
    expect(options.method).toBe('PUT');
    expect(JSON.parse(String(options.body))).toEqual({ reason: 'Pilot for the lab' });
    // runAction toasts the outcome; the row turns on and the dialog closes.
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    await waitFor(() =>
      expect(desktop().getByTestId('preview-switch-device_compare').getAttribute('aria-checked')).toBe('true'),
    );
    expect(desktop().getByTestId('preview-switched-on-device_compare').textContent).toContain('grace@breeze.test');
    expect(screen.queryByTestId('preview-dialog-body')).toBeNull();
    // "Where previews are on" is read again.
    await waitFor(() =>
      expect(fetchWithAuth.mock.calls.filter(([u]) => u === '/admin/preview-features').length).toBeGreaterThan(featuresReadsBefore),
    );
  });

  it('switching off opens the destructive dialog that says the data is kept and running work finishes; confirm sends DELETE', async () => {
    window.history.replaceState(null, '', `/admin/preview-features#partner=${ACME}`);
    const features = featureRows();
    const delUrl = `/admin/partners/${ACME}/preview-features/asset_circuits`;
    const del = vi.fn((_options?: RequestInit) =>
      jsonRes({ data: partnerRows(features, {}).find((r) => r.key === 'asset_circuits') }),
    );
    mockApi({ ...defaultHandlers(features), [`DELETE ${delUrl}`]: del });
    render(<PreviewFeaturesAdmin />);

    fireEvent.click(await (await findDesktop()).findByTestId('preview-switch-asset_circuits'));
    const body = await screen.findByTestId('preview-dialog-body');
    expect(body.textContent).toContain(
      'The feature disappears for this partner. Its data is kept, and work already running finishes.',
    );
    const confirm = screen.getByTestId('preview-dialog-confirm');
    expect(confirm.className).toContain('bg-destructive');
    fireEvent.change(screen.getByTestId('preview-dialog-reason'), { target: { value: 'Lab finished early' } });
    fireEvent.click(confirm);

    await waitFor(() => expect(del).toHaveBeenCalledTimes(1));
    const options = del.mock.calls[0][0] as RequestInit;
    expect(options.method).toBe('DELETE');
    expect(JSON.parse(String(options.body))).toEqual({ reason: 'Lab finished early' });
    await waitFor(() =>
      expect(desktop().getByTestId('preview-switch-asset_circuits').getAttribute('aria-checked')).toBe('false'),
    );
    expect(desktop().getByTestId('preview-switched-on-asset_circuits').textContent).toBe('–');
  });

  // #14905: the switch of a grant that can no longer be previewed goes with its window.
  it.each([
    ['the saved row', (row: AdminPartnerPreviewRow) => jsonRes({ data: row })],
    ['no row, so the partner is read again', () => jsonRes({ data: null, warning: 'Saved; the new state could not be read back' })],
  ])('switching off a feature that is no longer previewable leaves the focus on the heading: %s', async (_name, answer) => {
    window.history.replaceState(null, '', `/admin/preview-features#partner=${ACME}`);
    const features = featureRows({ asset_circuits: { partnerPreviewable: false, partners: [{ id: ACME, name: 'Acme MSP' }] } });
    const handlers = defaultHandlers(features);
    const off = partnerRows(features, {});
    handlers[`DELETE /admin/partners/${ACME}/preview-features/asset_circuits`] = () => {
      handlers[`GET /admin/partners/${ACME}/preview-features`] = () => jsonRes({ partner: { id: ACME, name: 'Acme MSP' }, data: off });
      return answer(off.find((r) => r.key === 'asset_circuits')!);
    };
    mockApi(handlers);
    const user = userEvent.setup();
    render(<PreviewFeaturesAdmin />);

    await user.click(await (await findDesktop()).findByTestId('preview-switch-asset_circuits'));
    await user.type(await screen.findByTestId('preview-dialog-reason'), 'Lab finished early');
    await user.click(screen.getByTestId('preview-dialog-confirm'));

    expect((await desktop().findByTestId('preview-partner-asset_circuits')).textContent).toBe('Not yet');
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus());
  });

  it('a switch that stays has the focus again when its window goes', async () => {
    window.history.replaceState(null, '', `/admin/preview-features#partner=${ACME}`);
    const features = featureRows();
    mockApi({
      ...defaultHandlers(features),
      [`DELETE /admin/partners/${ACME}/preview-features/asset_circuits`]: () =>
        jsonRes({ data: partnerRows(features, {}).find((r) => r.key === 'asset_circuits') }),
    });
    const user = userEvent.setup();
    render(<PreviewFeaturesAdmin />);
    await user.click(await (await findDesktop()).findByTestId('preview-switch-asset_circuits'));
    await user.type(await screen.findByTestId('preview-dialog-reason'), 'Lab finished early');
    await user.click(screen.getByTestId('preview-dialog-confirm'));
    await waitFor(() => expect(screen.queryByTestId('preview-dialog-body')).toBeNull());
    await waitFor(() => expect(desktop().getByTestId('preview-switch-asset_circuits')).toHaveFocus());
  });

  it('a write answered with data null and a warning reloads the partner', async () => {
    window.history.replaceState(null, '', `/admin/preview-features#partner=${ACME}`);
    const features = featureRows();
    mockApi({
      ...defaultHandlers(features),
      [`PUT /admin/partners/${ACME}/preview-features/device_compare`]: () =>
        jsonRes({ data: null, warning: 'Saved; the new state could not be read back' }),
    });
    render(<PreviewFeaturesAdmin />);
    fireEvent.click(await (await findDesktop()).findByTestId('preview-switch-device_compare'));
    fireEvent.change(await screen.findByTestId('preview-dialog-reason'), { target: { value: 'Pilot for the lab' } });
    const readsBefore = fetchWithAuth.mock.calls.filter(([u]) => u === `/admin/partners/${ACME}/preview-features`).length;
    fireEvent.click(screen.getByTestId('preview-dialog-confirm'));
    await waitFor(() =>
      expect(fetchWithAuth.mock.calls.filter(([u]) => u === `/admin/partners/${ACME}/preview-features`).length).toBeGreaterThan(readsBefore),
    );
  });

  it('an MFA_REQUIRED answer shows the multi-factor message and keeps the dialog open', async () => {
    window.history.replaceState(null, '', `/admin/preview-features#partner=${ACME}`);
    mockApi({
      ...defaultHandlers(),
      [`PUT /admin/partners/${ACME}/preview-features/device_compare`]: () =>
        jsonRes({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403),
    });
    render(<PreviewFeaturesAdmin />);
    fireEvent.click(await (await findDesktop()).findByTestId('preview-switch-device_compare'));
    fireEvent.change(await screen.findByTestId('preview-dialog-reason'), { target: { value: 'Pilot for the lab' } });
    fireEvent.click(screen.getByTestId('preview-dialog-confirm'));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: expect.stringMatching(/multi-factor authentication/i) }),
      ),
    );
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('preview-dialog-body')).toBeTruthy();
    expect(screen.queryByTestId('access-denied')).toBeNull();
  });

  it('selecting a partner name under Where previews are on selects that partner', async () => {
    mockApi(defaultHandlers());
    render(<PreviewFeaturesAdmin />);
    const where = await screen.findByTestId('preview-where');
    await waitFor(() => expect(within(where).getByText('Beta IT')).toBeTruthy());
    expect(within(where).getByTestId('preview-where-count-asset_circuits').textContent).toBe('2 partners');
    fireEvent.click(within(where).getByTestId(`preview-where-partner-asset_circuits-${BETA}`));

    expect(window.location.hash).toBe(`#partner=${BETA}`);
    await waitFor(() => expect(requested(`/admin/partners/${BETA}/preview-features`)).toBe(true));
    await waitFor(() =>
      expect(screen.getByTestId('preview-partner-picker-trigger').textContent).toContain('Beta IT'),
    );
  });

  it('a 403 shows AccessDenied; a failed load shows the error with Retry', async () => {
    mockApi({ 'GET /admin/preview-features': () => jsonRes({ error: 'Platform admin access required' }, 403), 'GET /admin/partners?': () => jsonRes({ error: 'Platform admin access required' }, 403) });
    const { unmount } = render(<PreviewFeaturesAdmin />);
    await screen.findByTestId('access-denied');
    expect(screen.queryByTestId('responsive-table')).toBeNull();
    unmount();

    let fail = true;
    mockApi({
      ...defaultHandlers(),
      'GET /admin/preview-features': () => (fail ? jsonRes({ error: 'boom' }, 500) : jsonRes({ data: featureRows() })),
    });
    render(<PreviewFeaturesAdmin />);
    const banner = await screen.findByTestId('preview-load-error');
    expect(banner.getAttribute('role')).toBe('alert');
    fail = false;
    fireEvent.click(within(banner).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByTestId('preview-load-error')).toBeNull());
    await waitFor(() => expect(desktop().getAllByTestId(/^preview-row-/)).toHaveLength(HIDDEN_FEATURE_KEYS.length));
  });

  it('a 404 on the partner read says the partner was not found and clears the selection', async () => {
    window.history.replaceState(null, '', `/admin/preview-features#partner=${ACME}`);
    mockApi({
      ...defaultHandlers(),
      [`GET /admin/partners/${ACME}/preview-features`]: () => jsonRes({ error: 'Partner not found' }, 404),
    });
    render(<PreviewFeaturesAdmin />);
    const notice = await screen.findByTestId('preview-partner-error');
    expect(notice.textContent).toMatch(/partner was not found/i);
    await waitFor(() => expect(window.location.hash).toBe(''));
    expect(screen.getByTestId('preview-no-partner')).toBeTruthy();
    expect(screen.queryAllByRole('switch')).toHaveLength(0);
  });

  it('searching partners asks the server and shows its matches', async () => {
    mockApi(defaultHandlers());
    render(<PreviewFeaturesAdmin />);
    fireEvent.click(await screen.findByTestId('preview-partner-picker-trigger'));
    const search = await screen.findByTestId('preview-partner-picker-search');
    expect(search).toHaveAttribute('placeholder', 'Search partners…');
    fireEvent.change(search, { target: { value: 'Bet' } });
    await waitFor(() => expect(requested('/admin/partners?search=Bet&limit=25')).toBe(true));
  });

  it('a failed partner search says so and offers Retry, rather than looking like no partners', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let searchFails = true;
    mockApi({
      ...defaultHandlers(),
      'GET /admin/partners?': () => (searchFails ? jsonRes({ error: 'boom' }, 500) : jsonRes(PARTNER_LIST)),
    });
    render(<PreviewFeaturesAdmin />);

    const banner = await screen.findByTestId('preview-partner-search-error');
    expect(banner).toHaveTextContent('Could not search partners.');
    expect(errSpy).toHaveBeenCalled();

    searchFails = false;
    fireEvent.click(within(banner).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByTestId('preview-partner-search-error')).not.toBeInTheDocument());
    fireEvent.click(screen.getByTestId('preview-partner-picker-trigger'));
    expect(await screen.findByTestId(`preview-partner-picker-option-${BETA}`)).toBeInTheDocument();
    errSpy.mockRestore();
  });

  it("a slow answer for the previous partner never shows under the partner selected after it", async () => {
    let answerAcme!: (value: Response) => void;
    const features = featureRows();
    mockApi({
      ...defaultHandlers(features),
      [`GET /admin/partners/${ACME}/preview-features`]: (() =>
        new Promise<Response>((resolve) => { answerAcme = resolve; })) as unknown as Handler,
    });
    window.location.hash = `partner=${ACME}`;
    render(<PreviewFeaturesAdmin />);

    // Acme's read is still open when the administrator picks Beta.
    fireEvent.click(await screen.findByTestId(`preview-where-partner-asset_circuits-${BETA}`));
    await waitFor(() =>
      expect(screen.getByTestId('preview-switch-asset_circuits')).toHaveAttribute('aria-checked', 'false'),
    );

    // Acme answers late, with asset_circuits on: Beta's row must not change.
    answerAcme(jsonRes({ partner: { id: ACME, name: 'Acme MSP' }, data: partnerRows(features) }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByTestId('preview-switch-asset_circuits')).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId('preview-partner-picker-trigger').textContent).toContain('Beta IT');
    expect(window.location.hash).toBe(`#partner=${BETA}`);
  });
});
