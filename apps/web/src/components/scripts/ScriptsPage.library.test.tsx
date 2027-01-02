import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import ScriptsPage from './ScriptsPage';
import { fetchWithAuth } from '../../stores/auth';

const state = vi.hoisted(() => ({
  scope: 'partner', canManagePartnerWide: true, currentOrgId: null as string | null,
  organizations: [{ id: 'org-a', name: 'Alpha' }, { id: 'org-b', name: 'Beta' }],
  scripts: [] as Array<Record<string, unknown>>,
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast: toast }));
vi.mock('@/lib/authScope', () => ({ useJwtClaims: () => ({ status: 'resolved', claims: { scope: state.scope, partnerId: 'partner-a', orgId: 'org-a' } }) }));
vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { permissions: [{ resource: 'scripts', action: 'write' }], canManagePartnerWide: state.canManagePartnerWide } }),
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: Object.assign(() => state, {
    getState: () => state
  })
}));

const script = {
  id: 'custom', name: 'Custom script', language: 'bash', category: 'maintenance', osTypes: ['linux'],
  createdAt: '2026-09-16T00:00:00Z', updatedAt: '2026-09-16T00:00:00Z', origin: 'human'
};

// #9563 — LAST RUN read `lastRun`, a field GET /scripts never returned, so
// every row said "Never" even for scripts with completed runs. The API now
// returns `lastRunAt`; this renders the real ScriptList (not mocked here).
// An open dialog of the page is in the address.
beforeEach(() => window.history.replaceState(null, '', '/scripts'));

describe('ScriptsPage LAST RUN column', () => {
  it('renders the latest run time from lastRunAt and "Never" for a script that never ran', async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    state.scope = 'organization';
    state.currentOrgId = 'org-a';
    vi.mocked(fetchWithAuth).mockImplementation(async (input) => new Response(JSON.stringify({
      data: String(input).startsWith('/scripts?')
        ? [
          { ...script, id: 'ran', name: 'Ran script', lastRunAt: twoHoursAgo },
          { ...script, id: 'never', name: 'Never ran', lastRunAt: null },
        ]
        : [],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    render(<ScriptsPage />);

    const ranRow = await screen.findByTestId('script-table-row-ran');
    expect(ranRow).toHaveTextContent('2h ago');
    expect(ranRow).not.toHaveTextContent('Never');
    expect(screen.getByTestId('script-table-row-never')).toHaveTextContent('Never');
  });
});

describe('ScriptsPage built-in provenance', () => {
  it('opens the existing library instead of filtering tenant scripts to an empty list', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async (input) => {
      const url = String(input);
      return new Response(JSON.stringify({ data: url.startsWith('/scripts?') ? [script] : url === '/scripts/system-library' ? [{ ...script, id: 'built-in', name: 'Built-in cleanup' }] : [] }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      });
    });
    render(<ScriptsPage />);
    fireEvent.click(await screen.findByTestId('script-open-library'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/scripts/system-library'));
    expect(screen.getByTestId('scripts-library-dialog')).toHaveTextContent('Built-in cleanup');
    expect(within(screen.getByTestId('scripts-library-dialog')).getByText('Linux')).toBeInTheDocument();
    expect(screen.getByTestId('script-table-row-custom')).toBeInTheDocument();
    expect(window.location.hash).not.toMatch(/origin|filters/);
    fireEvent.click(screen.getByTestId('scripts-library-close'));
    expect(screen.queryByTestId('scripts-library-dialog')).not.toBeInTheDocument();
    expect(screen.getByTestId('script-table-row-custom')).toBeInTheDocument();
  });
});


describe('system library import target', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.scope = 'partner';
    state.canManagePartnerWide = true;
    state.currentOrgId = null;
    state.scripts = [script];
    vi.mocked(fetchWithAuth).mockImplementation(async input => new Response(JSON.stringify({
      data: String(input).startsWith('/scripts?') ? state.scripts : String(input) === '/scripts/system-library'
        ? [{ ...script, id: 'built-in', name: 'Built-in cleanup' }] : [],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  });

  async function openLibrary() {
    render(<ScriptsPage />);
    fireEvent.click(await screen.findByTestId('script-open-library'));
    return screen.findByTestId('scripts-library-import-built-in');
  }

  it('defaults All Orgs to partner-wide and reports success', async () => {
    const button = await openLibrary();
    expect(screen.getByTestId('scripts-library-target')).toHaveValue('partner');
    fireEvent.click(button);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/scripts/import/built-in', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ ownerScope: 'partner' }),
    })));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
  });

  it('defaults to the current org and allows switching to partner-wide after importing', async () => {
    state.currentOrgId = 'org-a';
    const button = await openLibrary();
    expect(screen.getByTestId('scripts-library-target')).toHaveValue('org-a');
    fireEvent.click(button);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/scripts/import/built-in', expect.objectContaining({
      body: JSON.stringify({ ownerScope: 'organization', orgId: 'org-a' }),
    })));
    await waitFor(() => expect(screen.getByTestId('scripts-library-target')).not.toBeDisabled());
    fireEvent.change(screen.getByTestId('scripts-library-target'), { target: { value: 'partner' } });
    fireEvent.click(await screen.findByTestId('scripts-library-import-built-in'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/scripts/import/built-in', expect.objectContaining({ body: JSON.stringify({ ownerScope: 'partner' }) })));
  });

  it('lets restricted users choose an org and explains why All orgs is unavailable', async () => {
    state.canManagePartnerWide = false;
    const button = await openLibrary();
    expect(screen.getByTestId('scripts-library-target')).toHaveValue('');
    expect(screen.getByTestId('scripts-library-target-help')).toHaveTextContent('Choose an organization');
    expect(button).toBeDisabled();
    fireEvent.change(screen.getByTestId('scripts-library-target'), { target: { value: 'org-b' } });
    fireEvent.click(button);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/scripts/import/built-in', expect.objectContaining({ body: JSON.stringify({ ownerScope: 'organization', orgId: 'org-b' }) })));
  });

  it('keeps the organization-scope fast path', async () => {
    state.scope = 'organization';
    state.currentOrgId = 'org-a';
    const button = await openLibrary();
    expect(screen.queryByTestId('scripts-library-target')).not.toBeInTheDocument();
    fireEvent.click(button);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/scripts/import/built-in', expect.objectContaining({ body: JSON.stringify({ ownerScope: 'organization', orgId: 'org-a' }) })));
  });

  it('does not treat another org’s same-name script as already imported', async () => {
    state.scripts = [{ ...script, name: 'Built-in cleanup', orgId: 'org-b' }];
    expect(await openLibrary()).toBeEnabled();
  });

  it('shows a friendly partner permission error and keeps the import available', async () => {
    const button = await openLibrary();
    vi.mocked(fetchWithAuth).mockResolvedValueOnce(new Response(JSON.stringify({ code: 'PARTNER_WIDE_FORBIDDEN', error: 'Forbidden' }), { status: 403 }));
    fireEvent.click(button);
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'error', message: 'You cannot import scripts for all organizations. Choose an organization instead.' }));
    expect(await screen.findByTestId('scripts-library-import-built-in')).toBeEnabled();
  });
});

describe('system library that could not be read', () => {
  const open = async (library: () => Response | Promise<Response>) => {
    vi.mocked(fetchWithAuth).mockImplementation(async (input) => (String(input) === '/scripts/system-library'
      ? library()
      : new Response(JSON.stringify({ data: String(input).startsWith('/scripts?') ? [script] : [] }), { status: 200 })));
    render(<ScriptsPage />);
    fireEvent.click(await screen.findByTestId('script-open-library'));
    return screen.findByTestId('scripts-library-dialog');
  };

  it.each([
    ['refused', () => new Response('{}', { status: 500 })],
    ['unreachable', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['without a list', () => new Response('{}', { status: 200 })],
  ])('%s: says so with Retry, and neither "none" nor a count', async (_case, library) => {
    const dialog = await open(library);
    expect(await screen.findByTestId('scripts-library-error')).toHaveTextContent('The script library could not be loaded');
    expect(dialog).not.toHaveTextContent('No system scripts available');
    expect(dialog).not.toHaveTextContent('0 script(s)');
  });

  it('Retry reads it again', async () => {
    let up = false;
    const dialog = await open(() => (up
      ? new Response(JSON.stringify({ data: [{ ...script, id: 'built-in', name: 'Built-in cleanup' }] }), { status: 200 })
      : new Response('{}', { status: 500 })));
    await screen.findByTestId('scripts-library-error');
    up = true;
    fireEvent.click(screen.getByTestId('scripts-library-error-retry'));
    expect(await screen.findByTestId('scripts-library-import-built-in')).toBeInTheDocument();
    expect(dialog).toHaveTextContent('1 script(s) available');
  });

  it('a library that is empty says that', async () => {
    const dialog = await open(() => new Response(JSON.stringify({ data: [] }), { status: 200 }));
    await waitFor(() => expect(dialog).toHaveTextContent('No system scripts available'));
    expect(screen.queryByTestId('scripts-library-error')).toBeNull();
  });
});

describe('the library window and the keyboard', () => {
  it('takes the focus, keeps Tab inside, and gives the focus back on Escape', async () => {
    state.scope = 'organization';
    state.currentOrgId = 'org-a';
    vi.mocked(fetchWithAuth).mockImplementation(async (input) => new Response(JSON.stringify({
      data: String(input).startsWith('/scripts?') ? [script]
        : String(input) === '/scripts/system-library' ? [{ ...script, id: 'built-in', name: 'Built-in cleanup' }] : [],
    }), { status: 200 }));
    const user = userEvent.setup();
    render(<ScriptsPage />);
    await screen.findByTestId('script-table-row-custom');
    const opener = screen.getByRole('button', { name: 'Import from Library' });
    opener.focus();
    await user.keyboard('{Enter}');

    const dialog = await screen.findByRole('dialog', { name: 'System Script Library' });
    await screen.findByTestId('scripts-library-import-built-in');
    await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement));
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
    for (let i = 0; i < 8; i += 1) {
      await user.tab();
      expect(dialog).toContainElement(document.activeElement as HTMLElement);
    }
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(opener).toHaveFocus();
  });
});
