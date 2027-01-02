import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { i18n, loadLocale } from '@/lib/i18n';
import RemoteToolSettings from './RemoteToolSettings';

const mocks = vi.hoisted(() => ({
  saveUserPreferences: vi.fn(),
  fetchWithAuth: vi.fn(),
  can: vi.fn(),
}));

vi.mock('@/lib/userPreferences', () => ({ saveUserPreferences: mocks.saveUserPreferences }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: mocks.can }) }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: mocks.fetchWithAuth }));

const DIRECTORY = {
  providers: [
    { id: 'mesh', name: 'MeshCentral', enabled: true },
    { id: 'rust', name: 'RustDesk', enabled: true },
    { id: 'old', name: 'Retired Tool', enabled: false },
  ],
  defaultProviderId: 'mesh',
};

function respondWith(body: unknown, ok = true) {
  mocks.fetchWithAuth.mockResolvedValue({ ok, status: ok ? 200 : 500, json: async () => body });
}

beforeEach(() => {
  mocks.saveUserPreferences.mockReset().mockResolvedValue({ remoteAccessProviderId: 'rust' });
  mocks.fetchWithAuth.mockReset();
  mocks.can.mockReset().mockReturnValue(true);
});

describe('RemoteToolSettings (#3389)', () => {
  it('renders nothing for a user without remote:access, and never calls the endpoint', async () => {
    mocks.can.mockReturnValue(false);
    respondWith(DIRECTORY);

    const { container } = render(<RemoteToolSettings preferences={{}} />);

    expect(container).toBeEmptyDOMElement();
    // the capability gate must short-circuit the fetch, not just hide the output
    expect(mocks.fetchWithAuth).not.toHaveBeenCalled();
  });

  it('offers only enabled providers plus the tenant default', async () => {
    respondWith(DIRECTORY);
    render(<RemoteToolSettings preferences={{}} />);

    const select = await screen.findByLabelText('Preferred remote tool');
    const options = Array.from(select.querySelectorAll('option')).map((o) => o.textContent);

    expect(options).toEqual([
      'Use organization default (MeshCentral)',
      'MeshCentral',
      'RustDesk',
    ]);
    expect(options.join()).not.toContain('Retired Tool');
  });

  // The field is no wider than the card, so a long name is cut in it.
  it('has the whole name of the chosen tool as its title', async () => {
    respondWith(DIRECTORY);
    render(<RemoteToolSettings preferences={{}} />);
    const select = await screen.findByLabelText('Preferred remote tool');
    expect(select.parentElement).toHaveAttribute('title', 'Use organization default (MeshCentral)');
    expect(select).not.toHaveAttribute('title');
    await userEvent.selectOptions(select, 'rust');
    expect(select.parentElement).toHaveAttribute('title', 'RustDesk');
  });

  it('is translated: a German page shows no English text', async () => {
    respondWith(DIRECTORY);
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    try {
      render(<RemoteToolSettings preferences={{ remoteAccessProviderId: 'old' }} />);
      const select = await screen.findByLabelText('Bevorzugtes Remote-Tool');
      expect(select.querySelector('option')?.textContent).toBe('Standard der Organisation verwenden (MeshCentral)');
      expect(screen.getByTestId('remote-tool-settings').textContent).not.toMatch(/Preferred|sessions|organization/);
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('saves the chosen provider id', async () => {
    respondWith(DIRECTORY);
    render(<RemoteToolSettings preferences={{}} />);

    const select = await screen.findByLabelText('Preferred remote tool');
    await userEvent.selectOptions(select, 'rust');

    await waitFor(() => expect(mocks.saveUserPreferences).toHaveBeenCalledTimes(1));
    expect(mocks.saveUserPreferences.mock.calls[0]?.[0]).toEqual({ remoteAccessProviderId: 'rust' });
  });

  it('sends an empty value when the default is chosen, so that the stored tool is cleared', async () => {
    respondWith(DIRECTORY);
    render(<RemoteToolSettings preferences={{ remoteAccessProviderId: 'rust' }} />);

    const select = await screen.findByLabelText('Preferred remote tool');
    await userEvent.selectOptions(select, '');

    await waitFor(() => expect(mocks.saveUserPreferences).toHaveBeenCalledTimes(1));
    // An undefined value never reaches the server: JSON.stringify drops it.
    const sent = JSON.parse(JSON.stringify(mocks.saveUserPreferences.mock.calls[0]?.[0]));
    expect(sent).toEqual({ remoteAccessProviderId: '' });
  });

  it('explains a stale preference rather than silently dropping it', async () => {
    respondWith(DIRECTORY);
    render(<RemoteToolSettings preferences={{ remoteAccessProviderId: 'old' }} />);

    expect(await screen.findByText(/no longer available/i)).toBeTruthy();
  });

  it('distinguishes a failed load from a tenant with no providers', async () => {
    mocks.fetchWithAuth.mockRejectedValue(new Error('network'));
    render(<RemoteToolSettings preferences={{}} />);

    expect(await screen.findByText(/Couldn't load the available remote tools/i)).toBeTruthy();
    expect(screen.queryByText(/No remote tools are configured/i)).toBeNull();
  });

  it('says so plainly when the tenant has configured none', async () => {
    respondWith({ providers: [], defaultProviderId: null });
    render(<RemoteToolSettings preferences={{}} />);

    expect(await screen.findByText(/No remote tools are configured/i)).toBeTruthy();
  });

  it('reverts the selection when saving fails', async () => {
    respondWith(DIRECTORY);
    mocks.saveUserPreferences.mockRejectedValue(new Error('nope'));
    render(<RemoteToolSettings preferences={{ remoteAccessProviderId: 'mesh' }} />);

    const select = await screen.findByLabelText('Preferred remote tool') as HTMLSelectElement;
    await userEvent.selectOptions(select, 'rust');

    await waitFor(() => expect(select.value).toBe('mesh'));
  });
});

it('reads the tools again after a failed load, and keeps the focus in the card', async () => {
  mocks.fetchWithAuth
    .mockResolvedValueOnce(new Response('<!doctype html>', { status: 200 }))
    .mockResolvedValue({ ok: true, status: 200, json: async () => DIRECTORY });
  render(<RemoteToolSettings preferences={{}} />);
  expect(await screen.findByTestId('remote-tool-load-error')).not.toHaveTextContent(/reload the page/i);
  await userEvent.click(screen.getByTestId('remote-tool-load-retry'));
  expect(await screen.findByLabelText('Preferred remote tool', { selector: 'select' })).toBeTruthy();
  expect(screen.queryByTestId('remote-tool-load-error')).toBeNull();
  await waitFor(() => expect(screen.getByTestId('remote-tool-settings').contains(document.activeElement)).toBe(true));
});

it('an answer that holds no list is a failure, not "no tools configured"', async () => {
  mocks.fetchWithAuth.mockResolvedValue({ ok: true, status: 200, json: async () => ({ error: 'maintenance' }) });
  render(<RemoteToolSettings preferences={{}} />);
  expect(await screen.findByTestId('remote-tool-load-error')).toBeTruthy();
});

it('a refusal is said without a Retry, which cannot help', async () => {
  mocks.fetchWithAuth.mockResolvedValue(new Response('{"code":"MFA_REQUIRED"}', { status: 403 }));
  render(<RemoteToolSettings preferences={{}} />);
  expect(await screen.findByTestId('remote-tool-load-denied')).toHaveTextContent(/^Couldn't load the available remote tools\.$/);
  expect(screen.queryByTestId('remote-tool-load-retry')).toBeNull();
});

it('says nothing when the session ended, also after Retry', async () => {
  mocks.fetchWithAuth.mockResolvedValueOnce(new Response('{}', { status: 500 })).mockResolvedValue(new Response('{}', { status: 401 }));
  render(<RemoteToolSettings preferences={{}} />);
  await userEvent.click(await screen.findByTestId('remote-tool-load-retry'));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(mocks.fetchWithAuth).toHaveBeenCalledTimes(2);
});
