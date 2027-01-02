import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makerServer } from './lostAnswer.testkit';

const held = vi.hoisted(() => ({ fetch: (..._args: never[]): unknown => undefined }));
vi.mock('@/lib/lostAnswerPause', () => ({ SECOND_LOOK_MS: 0 }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../stores/auth', async (importActual) => ({
  ...(await importActual<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...args: never[]) => held.fetch(...args),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock('@/stores/orgStore', () => ({ useOrgStore: () => ({ organizations: [] }) }));
import CatalogItemEditorDrawer from './CatalogItemEditorDrawer';
import { resetPartnerCurrencyCache } from '../../lib/usePartnerCurrency';
import { showToast } from '../shared/Toast';

const toast = vi.mocked(showToast);
const row = (id: string, createdAt: string, isBundle = false) => ({ id, name: 'Support', sku: null, itemType: 'service', billingType: 'one_time', isBundle, isActive: true, taxable: true, prices: [{ currencyCode: 'EUR', unitPrice: '65.00' }], createdAt });
const OLD = row('old', '2026-01-01T00:00:00Z');
const made = (isBundle = false) => row('new', new Date().toISOString(), isBundle);
let server: ReturnType<typeof makerServer>;
const onSaved = vi.fn();
const onClose = vi.fn();
const save = () => fireEvent.click(screen.getByTestId('catalog-form-save'));

async function send({ bundle = false, name = 'Support' } = {}) {
  const view = render(<CatalogItemEditorDrawer open item={null} onSaved={onSaved} onClose={onClose} />);
  fireEvent.change(await screen.findByTestId('catalog-form-price-0'), { target: { value: '65' } });
  fireEvent.change(screen.getByTestId('catalog-form-name'), { target: { value: name } });
  if (bundle) fireEvent.click(screen.getByTestId('catalog-form-bundle'));
  await waitFor(() => expect(screen.getByTestId('catalog-form-save')).toBeEnabled());
  save();
  await waitFor(() => expect(server.posts()).toBe(1));
  return view;
}

describe('CatalogItemEditorDrawer: a new item without an answer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetPartnerCurrencyCache();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    server = makerServer('/catalog', (path) => path.startsWith('/catalog?') && path !== '/catalog?limit=1',
      (path) => (path === '/catalog?limit=1' ? { data: [], partnerCurrencyCode: 'EUR' } : { data: made(true) }));
    server.list = [OLD];
    held.fetch = server.fetch as never;
  });

  it('lost after the server: says that it was saved, and closes as after a success', async () => {
    server.losesAfter(made());
    await send();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(toast.mock.calls).toEqual([[{ type: 'success', message: expect.stringMatching(/"Support" is in the list: it was saved/) }]]);
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('a name longer than what the catalog searches by is found, too', async () => {
    const name = 'S'.repeat(230);
    server.losesAfter({ ...made(), name });
    await send({ name });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    const asked = server.fetch.mock.calls.map(([path]) => new URLSearchParams(path.split('?')[1]).get('search')).filter(Boolean);
    expect(asked).toEqual(['S'.repeat(200)]);
  });

  it('a bundle that was saved stays open: its components were never sent, and the next press edits it', async () => {
    server.losesAfter(made(true));
    await send({ bundle: true });
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'warning', message: expect.stringMatching(/components are not saved yet/) }));
    expect(onClose).not.toHaveBeenCalled();
    save();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(server.posts()).toBe(1);
    expect(server.fetch.mock.calls.some(([path, init]) => path === '/catalog/new' && init?.method === 'PATCH')).toBe(true);
  });

  it.each([
    ['SKU', { sku: 'SUP-1' }],
    ['type', { itemType: 'hardware' }],
    ['billing', { billingType: 'recurring', billingFrequency: 'monthly' }],
    ['price', { prices: [{ currencyCode: 'EUR', unitPrice: '66.00' }] }],
    ['currency', { prices: [{ currencyCode: 'USD', unitPrice: '65.00' }] }],
  ])('a bundle of the same name with another %s is the one of a colleague, and is never edited', async (_, other) => {
    server.losesBefore();
    server.list = [{ ...made(true), ...other }, OLD];
    await send({ bundle: true });
    expect(await screen.findByText(/the new entry is not in the list yet/)).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
    server.create = async () => server.json({ data: { ...made(true), id: 'mine' } }, 201);
    save();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(server.fetch.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
  });

  it('lost before the server: an older item of that name proves nothing, and the person decides', async () => {
    server.losesBefore();
    await send();
    expect(await screen.findByText(/the new entry is not in the list/)).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
    expect(screen.getByTestId('catalog-form-name')).toHaveValue('Support');
    server.create = async () => server.json({ data: made() }, 201);
    save();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(server.posts()).toBe(2);
  });

  it('found after the form was changed: the drawer stays with the change, and the next press changes that item', async () => {
    server.losesBefore();
    await send();
    await screen.findByText(/the new entry is not in the list yet/);
    server.list = [made(), OLD];
    fireEvent.change(screen.getByTestId('catalog-form-price-0'), { target: { value: '70' } });
    save();
    expect(await screen.findByText(/"Support" was saved as you sent it before/)).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    expect(screen.getByTestId('catalog-form-price-0')).toHaveValue('70');
    save();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(server.posts()).toBe(1);
    expect(server.fetch.mock.calls.some(([path, init]) => path.startsWith('/catalog/new/prices') && String(init?.body).includes('70'))).toBe(true);
  });

  it('a bundle found after the form was changed: says that its parts are not saved, and the button closes', async () => {
    server.losesBefore();
    await send({ bundle: true });
    await screen.findByText(/the new entry is not in the list yet/);
    server.list = [made(true), OLD];
    fireEvent.change(screen.getByTestId('catalog-form-price-0'), { target: { value: '70' } });
    save();
    await waitFor(() => expect(toast.mock.calls).toEqual([[{ type: 'warning', message: expect.stringMatching(/components are not saved yet/) }]]));
    fireEvent.click(screen.getByRole('button', { name: 'Close without my change' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it('a row that came after the look is found by the next press, which makes no second one', async () => {
    server.losesBefore();
    await send();
    await screen.findByText(/the new entry is not in the list yet/);
    server.list = [made(), ...server.list];
    save();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(server.posts()).toBe(1);
  });

  it('holds the button, with the reason, until the list could be read', async () => {
    server.losesAfter(made(), () => { server.listFails = true; });
    await send();
    expect(await screen.findByText(/and the list could not be read/)).toBeInTheDocument();
    const button = screen.getByTestId('catalog-form-save');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription(/No answer came back/);
    expect(screen.getByTestId('catalog-form-name')).toBeDisabled();
    expect(screen.getByTestId('catalog-form-cancel')).toBeEnabled();
    save();
    await act(async () => {});
    expect(server.posts()).toBe(1);
    server.listFails = false;
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('closed while it is not known: says so once, and has the list read again', async () => {
    server.losesAfter(made(), () => { server.listFails = true; });
    const view = await send();
    await screen.findByText(/and the list could not be read/);
    view.rerender(<CatalogItemEditorDrawer open={false} item={null} onSaved={onSaved} onClose={onClose} />);
    await waitFor(() => expect(toast.mock.calls).toEqual([[{ type: 'warning', message: expect.stringMatching(/not known whether "Support" was saved/) }]]));
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('a refusal stays as it was', async () => {
    server.create = async () => server.json({ error: 'This SKU is taken', code: 'DUPLICATE_SKU' }, 409);
    await send();
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(toast).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('catalog-form-lost')).toBeNull();
  });

  it('a slow answer is waited for', async () => {
    let answer!: (response: Response) => void;
    server.create = () => new Promise((resolve) => { answer = resolve; });
    await send();
    expect(screen.getByTestId('catalog-form-save')).toBeDisabled();
    expect(screen.queryByTestId('catalog-form-lost')).toBeNull();
    await act(async () => answer(server.json({ data: made() }, 201)));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});
