import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import VaultConfigDialog from './VaultConfigDialog';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { i18n, loadLocale } from '../../lib/i18n';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);
const showToastMock = vi.mocked(showToast);

const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const page = { nextCursor: null, returned: 2, total: 2, hasMore: false, observedAt: '' };
const dev = (id: string, hostname: string) => ({ id, hostname, displayName: null, osType: 'linux', status: 'online', siteId: null, siteName: null });

const noOutcome = vi.fn();
const optionReads = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/devices/options'));

describe('VaultConfigDialog of a saved vault', () => {
  it('names its device from the list and saves for a person who may not read devices', async () => {
    vi.clearAllMocks();
    fetchMock.mockImplementation(async (input: string) => (String(input).includes('/devices/options')
      ? json({ error: 'Permission denied' }, false, 403)
      : json({ id: 'v-1', deviceConfig: { status: 'queued' } })));
    const onClose = vi.fn();
    render(<VaultConfigDialog vault={{ id: 'v-1', deviceId: 'd-99', deviceLabel: 'zzz-vault-device', vaultPath: '/vault', type: 'local' }} onClose={onClose} onOutcomeUnknown={noOutcome} />);
    expect(screen.getByRole('dialog')).toHaveTextContent('zzz-vault-device');
    fireEvent.click(screen.getByRole('button', { name: 'Update Vault' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true));
    expect(optionReads()).toEqual([]);
  });
});

describe('VaultConfigDialog (#8385)', () => {
  const mutations = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/backup/vault'));

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockImplementation(async (input: string) => {
      if (String(input).includes('/devices/options')) {
        // aaa sorts first; the vault under edit lives on the SECOND option.
        return json({ data: [dev('d-1', 'aaa-first-device'), dev('d-2', 'bbb-vault-device')], page });
      }
      if (String(input).startsWith('/backup/vault')) return json({ id: 'v-1', deviceConfig: { status: 'queued' } });
      return json({}, false, 404);
    });
  });

  it('edit mode shows the vault device, not the first option', async () => {
    render(<VaultConfigDialog vault={{ id: 'v-1', deviceId: 'd-2', deviceLabel: 'bbb-vault-device', vaultPath: '/vault', type: 'local' }} onClose={vi.fn()} onOutcomeUnknown={noOutcome} />);
    expect(await screen.findByText('bbb-vault-device')).toBeInTheDocument();
    expect(screen.queryByText('aaa-first-device')).toBeNull();
  });

  it('edit PATCH sends vaultType (not type) and no deviceId', async () => {
    const onClose = vi.fn();
    render(<VaultConfigDialog vault={{ id: 'v-1', deviceId: 'd-2', deviceLabel: 'bbb-vault-device', vaultPath: '/vault', type: 'local' }} onClose={onClose} onOutcomeUnknown={noOutcome} />);
    await screen.findByText('bbb-vault-device');
    fireEvent.click(screen.getByLabelText(/^USB/));
    fireEvent.click(screen.getByRole('button', { name: 'Update Vault' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true));
    const [url, init] = mutations()[0] as [string, RequestInit];
    expect(url).toBe('/backup/vault/v-1');
    expect(init.method).toBe('PATCH');
    const body = JSON.parse(init.body as string);
    expect(body.vaultType).toBe('usb');
    expect(body).not.toHaveProperty('type');
    expect(body).not.toHaveProperty('deviceId');
  });

  it('create POST sends vaultType (not type) with the chosen device', async () => {
    const onClose = vi.fn();
    render(<VaultConfigDialog vault={null} onClose={onClose} onOutcomeUnknown={noOutcome} />);
    fireEvent.click(await screen.findByText('bbb-vault-device'));
    fireEvent.change(document.getElementById('vault-path') as HTMLInputElement, { target: { value: 'E:\\Vault' } });
    fireEvent.click(screen.getByLabelText(/^USB/));
    fireEvent.click(screen.getByRole('button', { name: 'Create Vault' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true));
    const [url, init] = mutations()[0] as [string, RequestInit];
    expect(url).toBe('/backup/vault');
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({ deviceId: 'd-2', vaultType: 'usb', vaultPath: 'E:\\Vault' });
    expect(body).not.toHaveProperty('type');
  });

  it('warns (but still closes as saved) when the config could not be sent to the device', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (String(input).includes('/devices/options')) return json({ data: [dev('d-2', 'bbb-vault-device')], page });
      return json({ id: 'v-1', deviceConfig: { status: 'failed', error: 'device offline' } });
    });
    const onClose = vi.fn();
    render(<VaultConfigDialog vault={{ id: 'v-1', deviceId: 'd-2', deviceLabel: 'bbb-vault-device', vaultPath: '/vault', type: 'local' }} onClose={onClose} onOutcomeUnknown={noOutcome} />);
    await screen.findByText('bbb-vault-device');
    fireEvent.click(screen.getByRole('button', { name: 'Update Vault' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true));
    expect(showToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'warning', message: expect.stringContaining('device offline') }),
    );
  });

  it('a failed save is toasted by runAction and keeps the dialog open', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (String(input).includes('/devices/options')) return json({ data: [dev('d-2', 'bbb-vault-device')], page });
      return json({ error: 'nope' }, false, 400);
    });
    const onClose = vi.fn();
    render(<VaultConfigDialog vault={{ id: 'v-1', deviceId: 'd-2', deviceLabel: 'bbb-vault-device', vaultPath: '/vault', type: 'local' }} onClose={onClose} onOutcomeUnknown={noOutcome} />);
    await screen.findByText('bbb-vault-device');
    fireEvent.click(screen.getByRole('button', { name: 'Update Vault' }));
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'nope' })));
    expect(onClose).not.toHaveBeenCalled();
  });
});

// SMB share vaults are not supported: the type is not offered, and a vault
// saved with it is explained and saved only with a supported type.
describe('VaultConfigDialog without SMB share vaults', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockImplementation(async (input: string) => {
      if (String(input).includes('/devices/options')) return json({ data: [dev('d-2', 'bbb-vault-device')], page });
      if (String(input).startsWith('/backup/vault')) return json({ id: 'v-1', deviceConfig: { status: 'queued' } });
      return json({}, false, 404);
    });
  });

  it('offers local disk and USB only, with no share path hint', async () => {
    render(<VaultConfigDialog vault={null} onClose={vi.fn()} onOutcomeUnknown={noOutcome} />);
    await screen.findByText('bbb-vault-device');
    expect(screen.queryByLabelText(/SMB/)).toBeNull();
    expect(screen.getByLabelText(/^Local/)).toBeInTheDocument();
    expect(screen.getByLabelText(/^USB/)).toBeInTheDocument();
    for (const option of [/^Local/, /^USB/]) {
      fireEvent.click(screen.getByLabelText(option));
      expect(document.getElementById('vault-path')?.getAttribute('placeholder') ?? '').not.toContain('\\\\');
    }
  });

  it('explains a saved SMB share vault and saves it only as a supported type', async () => {
    const onClose = vi.fn();
    render(<VaultConfigDialog vault={{ id: 'v-1', deviceId: 'd-2', deviceLabel: 'bbb-vault-device', vaultPath: '\\\\nas\\v', type: 'smb' }} onClose={onClose} onOutcomeUnknown={noOutcome} />);
    await screen.findByText('bbb-vault-device');
    expect(screen.getByText(/SMB share vaults are not supported/i)).toBeInTheDocument();

    fireEvent.change(document.getElementById('vault-path') as HTMLInputElement, { target: { value: 'D:\\Vault' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update Vault' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true));
    const [, init] = fetchMock.mock.calls.find(([url]) => String(url).startsWith('/backup/vault')) as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toMatchObject({ vaultType: 'local', vaultPath: 'D:\\Vault' });
  });
});

describe('VaultConfigDialog as a shared window', () => {
  const saved = { id: 'v-1', deviceId: 'd-2', deviceLabel: 'bbb-vault-device', vaultPath: '/vault', type: 'local' as const, retentionCount: 5 };
  const path = () => document.getElementById('vault-path') as HTMLInputElement;
  const mutations = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/backup/vault'));
  let answer: () => Promise<Response>;

  beforeEach(() => {
    vi.clearAllMocks();
    answer = async () => json({ id: 'v-1', deviceConfig: { status: 'queued' } });
    fetchMock.mockImplementation(async (input: string) => (
      String(input).includes('/devices/options') ? json({ data: [dev('d-2', 'bbb-vault-device')], page }) : answer()
    ));
  });

  it('is a named dialog that Escape closes while nothing was changed', async () => {
    const onClose = vi.fn();
    render(<VaultConfigDialog vault={saved} onClose={onClose} onOutcomeUnknown={noOutcome} />);
    const dialog = await screen.findByRole('dialog', { name: 'Edit Vault' });
    await screen.findByText('bbb-vault-device');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledWith();
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
  });

  it.each(['Cancel', 'Close'])('asks before %s throws away what was typed', async (button) => {
    const onClose = vi.fn();
    render(<VaultConfigDialog vault={saved} onClose={onClose} onOutcomeUnknown={noOutcome} />);
    await screen.findByText('bbb-vault-device');
    fireEvent.change(path(), { target: { value: '/other' } });
    fireEvent.click(screen.getByRole('button', { name: button }));
    expect(await screen.findByTestId('settings-discard-dialog')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    expect(path().value).toBe('/other');
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    expect(onClose).toHaveBeenCalledWith();
  });

  it('says in the window why a save failed and keeps what was typed', async () => {
    answer = async () => json({ error: 'The path must be absolute' }, false, 400);
    const onClose = vi.fn();
    render(<VaultConfigDialog vault={saved} onClose={onClose} onOutcomeUnknown={noOutcome} />);
    await screen.findByText('bbb-vault-device');
    fireEvent.change(path(), { target: { value: 'relative' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update Vault' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The path must be absolute');
    expect(path().value).toBe('relative');
    expect(onClose).not.toHaveBeenCalled();
  });

  describe('when no answer says whether the vault was saved', () => {
    const cases: [string, () => Promise<Response>][] = [
      ['a page of a gateway with status 200', async () => json(null)],
      ['an answer without the vault', async () => json({ ok: true })],
      ['a lost connection', async () => { throw new TypeError('Failed to fetch'); }],
    ];

    it.each(cases)('keeps an edited vault open with its text after %s, and has the list read again', async (_name, given) => {
      answer = given;
      const onClose = vi.fn();
      render(<VaultConfigDialog vault={saved} onClose={onClose} onOutcomeUnknown={noOutcome} />);
      fireEvent.change(path(), { target: { value: '/other' } });
      fireEvent.click(screen.getByRole('button', { name: 'Update Vault' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('whether the vault was saved is not known');
      expect(path().value).toBe('/other');
      expect(onClose).not.toHaveBeenCalled();
      expect(noOutcome).toHaveBeenCalledTimes(1);
      expect(showToastMock).not.toHaveBeenCalled();
    });

    it('says so in a message when the form was left meanwhile', async () => {
      let done!: (r: Response) => void;
      answer = () => new Promise((resolve) => { done = resolve; });
      const { unmount } = render(<VaultConfigDialog vault={saved} onClose={vi.fn()} onOutcomeUnknown={noOutcome} />);
      fireEvent.click(screen.getByRole('button', { name: 'Update Vault' }));
      await waitFor(() => expect(done).toBeTypeOf('function'));
      unmount();
      await act(async () => done(json(null)));
      expect(showToastMock).toHaveBeenCalledExactlyOnceWith({
        type: 'warning', message: 'No answer came that can be read, so whether the vault was saved is not known. Look in the vault list.',
      });
    });

    it('says of a new vault to look in the list before saving again', async () => {
      answer = async () => json(null, true, 201);
      const onClose = vi.fn();
      render(<VaultConfigDialog vault={null} onClose={onClose} onOutcomeUnknown={noOutcome} />);
      fireEvent.click(await screen.findByText('bbb-vault-device'));
      fireEvent.change(path(), { target: { value: 'E:\\Vault' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create Vault' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('Look for it in the vault list, which is read again, before you save a second time.');
      expect(path().value).toBe('E:\\Vault');
      expect(onClose).not.toHaveBeenCalled();
    });
  });

  it('stays, and takes no input, while the vault is saved', async () => {
    let done!: (r: Response) => void;
    answer = () => new Promise((resolve) => { done = resolve; });
    const onClose = vi.fn();
    render(<VaultConfigDialog vault={saved} onClose={onClose} onOutcomeUnknown={noOutcome} />);
    await screen.findByText('bbb-vault-device');
    fireEvent.click(screen.getByRole('button', { name: 'Update Vault' }));
    await waitFor(() => expect(path()).toBeDisabled());
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => done(json({ id: 'v-1', deviceConfig: { status: 'queued' } })));
    expect(onClose).toHaveBeenCalledWith(true);
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Vault saved' }));
  });

  it('leaves an emptied number empty and asks for one from 1 to 100', async () => {
    render(<VaultConfigDialog vault={saved} onClose={vi.fn()} onOutcomeUnknown={noOutcome} />);
    await screen.findByText('bbb-vault-device');
    const count = document.getElementById('vault-retention') as HTMLInputElement;
    fireEvent.change(count, { target: { value: '' } });
    expect(count.value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Update Vault' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('between 1 and 100');
    expect(mutations()).toEqual([]);
  });

  it('is in the language of the person', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    try {
      render(<VaultConfigDialog vault={{ ...saved, type: 'smb' }} onClose={vi.fn()} onOutcomeUnknown={noOutcome} />);
      await screen.findByText('bbb-vault-device');
      const dialog = screen.getByRole('dialog', { name: 'Tresor bearbeiten' });
      expect(dialog).not.toHaveTextContent(/Vault|Local|attached|supported|snapshots to keep/);
      expect(dialog).toHaveTextContent('Lokaler Datenträger');
      fireEvent.change(path(), { target: { value: '' } });
      fireEvent.click(screen.getByRole('button', { name: 'Tresor speichern' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('Geben Sie einen Tresorpfad ein.');
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});
