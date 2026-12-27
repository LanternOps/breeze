import { i18n, loadLocale } from '@/lib/i18n';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const { fetchWithAuth, showToast } = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  showToast: vi.fn()
}));
vi.mock('../shared/Toast', () => ({ showToast }));

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth
}));

import { useOrgStore } from '@/stores/orgStore';
import VulnerabilitiesPage from './VulnerabilitiesPage';

function ok(body: unknown) {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => body
  } as Response;
}

const emptyListPayload = {
  data: [],
  pagination: { page: 1, limit: 50, total: 0, totalPages: 1 },
  summary: { total: 0, active: 0, quarantined: 0, critical: 0 }
};

beforeEach(() => {
  fetchWithAuth.mockReset();
  showToast.mockReset();
  fetchWithAuth.mockResolvedValue(ok(emptyListPayload));
});

afterEach(() => {
  act(() => useOrgStore.setState({ currentOrgId: null }));
  window.history.replaceState(null, '', window.location.pathname);
});

describe('VulnerabilitiesPage filter selects accessible name (#7156)', () => {
  it('gives the severity/status/category filter selects a real accessible name', async () => {
    render(<VulnerabilitiesPage />);
    expect(await screen.findByRole('combobox', { name: 'Severity' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Status' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Category' })).toBeInTheDocument();
  });
});

describe('VulnerabilitiesPage checkbox accessible names', () => {
  it('names the select-all and per-row checkboxes', async () => {
    fetchWithAuth.mockResolvedValue(ok({
      ...emptyListPayload,
      data: [{
        id: 't1', deviceId: 'd1', deviceName: 'HOST-1', name: 'Evil.Exe', category: 'trojan',
        severity: 'high', status: 'active', detectedAt: '2026-09-01T00:00:00Z', filePath: 'C:\\evil.exe'
      }]
    }));
    render(<VulnerabilitiesPage />);
    await screen.findAllByText('Evil.Exe');
    expect(screen.getAllByRole('checkbox', { name: 'Select all threats' }).length).toBeGreaterThan(0);
    // Table row + mobile card each expose a named row checkbox.
    expect(screen.getAllByRole('checkbox', { name: 'Select threat Evil.Exe' }).length).toBeGreaterThan(0);
    for (const cb of screen.getAllByRole('checkbox')) {
      expect(cb).toHaveAccessibleName();
    }
  });
});

describe('VulnerabilitiesPage', () => {
  it('initializes the severity filter from #severity= in the hash (dashboard deep link)', async () => {
    window.location.hash = '#severity=critical';
    render(<VulnerabilitiesPage />);

    await waitFor(() => {
      expect(fetchWithAuth).toHaveBeenCalledWith(
        expect.stringContaining('severity=critical'),
        expect.anything()
      );
    });
  });

  it('ignores an unknown severity value in the hash', async () => {
    window.location.hash = '#severity=bogus';
    render(<VulnerabilitiesPage />);

    await waitFor(() => {
      expect(fetchWithAuth).toHaveBeenCalled();
    });
    const [url] = fetchWithAuth.mock.calls[0];
    expect(String(url)).not.toContain('severity=');
  });
});

describe('VulnerabilitiesPage device cell', () => {
  it('links the device of each threat in the table and the card', async () => {
    fetchWithAuth.mockResolvedValue(ok({
      ...emptyListPayload,
      data: [{
        id: 't1', deviceId: 'd1', deviceName: 'HOST-1', name: 'Evil.Exe', category: 'trojan',
        severity: 'high', status: 'active', detectedAt: '2026-09-01T00:00:00Z', filePath: 'C:\\evil.exe'
      }]
    }));
    render(<VulnerabilitiesPage />);
    await screen.findAllByText('Evil.Exe');
    const links = screen.getAllByRole('link', { name: 'HOST-1' });
    expect(links).toHaveLength(2);
    for (const link of links) expect(link).toHaveAttribute('href', '/devices/d1');
  });
});

describe('VulnerabilitiesPage device display name (#14589)', () => {
  it('shows the display name, or the hostname when none is set', async () => {
    fetchWithAuth.mockResolvedValue(ok({
      ...emptyListPayload,
      data: [
        { id: 't1', deviceId: 'd1', deviceName: 'HOST-1', deviceDisplayName: 'Front desk', name: 'Evil.Exe', category: 'trojan',
          severity: 'high', status: 'active', detectedAt: '2026-09-01T00:00:00Z', filePath: 'C:\\evil.exe' },
        { id: 't2', deviceId: 'd2', deviceName: 'HOST-2', deviceDisplayName: null, name: 'Other.Exe', category: 'trojan',
          severity: 'high', status: 'active', detectedAt: '2026-09-01T00:00:00Z', filePath: 'C:\\other.exe' },
      ]
    }));
    render(<VulnerabilitiesPage />);
    await screen.findAllByText('Evil.Exe');
    expect(screen.getAllByRole('link', { name: 'Front desk' })[0]).toHaveAttribute('href', '/devices/d1');
    expect(screen.getAllByRole('link', { name: 'HOST-2' })[0]).toHaveAttribute('href', '/devices/d2');
    expect(screen.queryByRole('link', { name: 'HOST-1' })).toBeNull();
    // Once in the card, once in the table.
    expect(screen.getAllByText('HOST-1')).toHaveLength(2);
  });
});

describe('VulnerabilitiesPage quarantine and remove (F1)', () => {
  const threat = (id: string, status = 'active') => ({
    id, deviceId: `d-${id}`, deviceName: `HOST-${id}`, name: `Threat-${id}`, category: 'trojan',
    severity: 'high', status, detectedAt: '2026-09-01T00:00:00Z', filePath: 'C:\\evil.exe',
  });
  const failed = (status: number, error: string) =>
    ({ ok: false, status, statusText: 'Error', json: async () => ({ error }) }) as Response;

  /** `rows` is read on every list request; `answer` decides each action. */
  function route(state: { rows: unknown[] }, answer: (url: string) => Response | Promise<Response>) {
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) =>
      Promise.resolve(init?.method === 'POST' ? answer(url) : ok({ ...emptyListPayload, data: state.rows })));
  }
  const posts = () => fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => url);
  const table = () => within(screen.getByTestId('responsive-table-desktop'));
  const cards = () => within(screen.getByTestId('responsive-table-cards'));
  const select = (id: string) => fireEvent.click(table().getByRole('checkbox', { name: `Select threat Threat-${id}` }));

  it('says the request was sent and waits for the device, on the page and in the row', async () => {
    const state = { rows: [threat('1'), threat('2'), threat('3')] };
    route(state, () => ok({ success: true }));
    render(<VulnerabilitiesPage />);
    await screen.findAllByText('Threat-1');
    select('1'); select('2');
    fireEvent.click(screen.getByRole('button', { name: 'Quarantine' }));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));

    await waitFor(() => expect(table().getAllByText('Quarantine sent, not confirmed by the device yet')).toHaveLength(2));
    expect(cards().getAllByText('Quarantine sent, not confirmed by the device yet')).toHaveLength(2);
    expect(posts()).toEqual(['/security/threats/1/quarantine', '/security/threats/2/quarantine']);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'success', message: 'Quarantine sent for 2 threats. Each waits for its device.',
    }));
    // The status itself is still what the server says.
    expect(table().getAllByText('Active')).toHaveLength(3);

    // The device answered for one of them: only that mark goes away.
    state.rows = [threat('1', 'quarantined'), threat('2'), threat('3')];
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    await table().findByText('Quarantined');
    expect(table().getAllByText('Quarantine sent, not confirmed by the device yet')).toHaveLength(1);
  });

  it('words a removal as a removal, and a quarantined status does not settle it', async () => {
    const state = { rows: [threat('1')] };
    route(state, () => ok({ success: true }));
    render(<VulnerabilitiesPage />);
    await screen.findAllByText('Threat-1');
    select('1');
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    await table().findByText('Removal sent, not confirmed by the device yet');
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      message: 'Removal sent for 1 threat. It waits for the device.',
    }));
    state.rows = [threat('1', 'quarantined')];
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    await table().findByText('Quarantined');
    expect(table().getByText('Removal sent, not confirmed by the device yet')).toBeInTheDocument();
    state.rows = [threat('1', 'removed')];
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    await table().findByText('Removed');
    expect(table().queryByText('Removal sent, not confirmed by the device yet')).toBeNull();
  });

  it('a threat restored since is Restored, and no longer waits for the device', async () => {
    const state = { rows: [threat('1')] };
    route(state, () => ok({ success: true }));
    render(<VulnerabilitiesPage />);
    await screen.findAllByText('Threat-1');
    select('1');
    fireEvent.click(screen.getByRole('button', { name: 'Quarantine' }));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    await table().findByText('Quarantine sent, not confirmed by the device yet');
    state.rows = [threat('1', 'restored')];
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    await table().findByText('Restored');
    expect(table().queryByText('Quarantine sent, not confirmed by the device yet')).toBeNull();
  });

  it('the status filter asks for the restored ones', async () => {
    render(<VulnerabilitiesPage />);
    fireEvent.change(await screen.findByRole('combobox', { name: 'Status' }), { target: { value: 'restored' } });
    await waitFor(() => expect(fetchWithAuth).toHaveBeenLastCalledWith(expect.stringContaining('status=restored'), expect.anything()));
  });

  it('goes on after a failure, says how many failed and why, and keeps them selected', async () => {
    route({ rows: [threat('1'), threat('2')] }, (url) => (url.includes('/1/') ? failed(409, 'Threat already removed') : ok({ success: true })));
    render(<VulnerabilitiesPage />);
    await screen.findAllByText('Threat-1');
    select('1'); select('2');
    fireEvent.click(screen.getByRole('button', { name: 'Quarantine' }));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));

    const error = await screen.findByTestId('vulnerabilities-action-error');
    expect(error).toHaveTextContent('1 request failed');
    expect(error).toHaveTextContent('Threat already removed');
    expect(posts()).toHaveLength(2);
    expect(table().getAllByText('Quarantine sent, not confirmed by the device yet')).toHaveLength(1);
    expect(table().getByRole('checkbox', { name: 'Select threat Threat-1' })).toBeChecked();
    expect(table().getByRole('checkbox', { name: 'Select threat Threat-2' })).not.toBeChecked();
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('takes no second action while requests are being sent', async () => {
    let settle!: (r: Response) => void;
    route({ rows: [threat('1')] }, () => new Promise<Response>((resolve) => { settle = resolve; }));
    render(<VulnerabilitiesPage />);
    await screen.findAllByText('Threat-1');
    select('1');
    fireEvent.click(screen.getByRole('button', { name: 'Quarantine' }));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Quarantine' })).toHaveAttribute('aria-disabled', 'true'));
    expect(screen.getByRole('button', { name: 'Remove' })).toHaveAttribute('aria-disabled', 'true');
    settle(ok({ success: true }));
    await table().findByText('Quarantine sent, not confirmed by the device yet');
  });

  it('keeps the selection still while requests go out, and reads the list as it is filtered now', async () => {
    let settle!: (r: Response) => void;
    route({ rows: [threat('1'), threat('2')] }, () => new Promise<Response>((resolve) => { settle = resolve; }));
    render(<VulnerabilitiesPage />);
    await screen.findAllByText('Threat-1');
    select('1');
    fireEvent.click(screen.getByRole('button', { name: 'Quarantine' }));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    await waitFor(() => expect(posts()).toHaveLength(1));
    for (const box of screen.getAllByRole('checkbox')) expect(box).toBeDisabled();

    fireEvent.change(screen.getByLabelText('Severity'), { target: { value: 'high' } });
    await waitFor(() => expect(String(fetchWithAuth.mock.calls.at(-1)![0])).toContain('severity=high'));
    const before = fetchWithAuth.mock.calls.length;
    settle(ok({ success: true }));
    await waitFor(() => expect(fetchWithAuth.mock.calls.length).toBe(before + 1));
    expect(String(fetchWithAuth.mock.calls.at(-1)![0])).toContain('severity=high');
  });

  it('stays quiet when the session ended', async () => {
    route({ rows: [threat('1')] }, () => failed(401, 'Unauthorized'));
    render(<VulnerabilitiesPage />);
    await screen.findAllByText('Threat-1');
    select('1');
    fireEvent.click(screen.getByRole('button', { name: 'Quarantine' }));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    await waitFor(() => expect(posts()).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Quarantine' })).toHaveAttribute('aria-disabled', 'false'));
    expect(screen.queryByTestId('vulnerabilities-action-error')).toBeNull();
    expect(showToast).not.toHaveBeenCalled();
  });

  describe('the selection and the question (round 2)', () => {
    const NAMES = ['1', '2', '3', '4', '5', '6', '7'];
    /** The list is filtered by severity as the server does it; two rows on a page. */
    function serve(rows: Array<ReturnType<typeof threat>>, perPage = 50) {
      fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
        if (init?.method === 'POST') return Promise.resolve(ok({ success: true }));
        const query = new URL(url, 'http://x').searchParams;
        const page = Number(query.get('page'));
        const all = rows.filter((row) => (!query.get('severity') || row.severity === query.get('severity'))
          && row.name.includes(query.get('search') ?? ''));
        return Promise.resolve(ok({
          ...emptyListPayload, data: all.slice((page - 1) * perPage, page * perPage),
          pagination: { page, limit: perPage, total: all.length, totalPages: Math.max(1, Math.ceil(all.length / perPage)) },
        }));
      });
    }
    const bulk = (name: 'Quarantine' | 'Remove') => screen.getByRole('button', { name });

    it('a row that a filter takes away leaves the selection and is never sent', async () => {
      serve([threat('1'), { ...threat('2'), severity: 'low' }]);
      render(<VulnerabilitiesPage />);
      await screen.findAllByText('Threat-1');
      select('1');
      expect(screen.getByTestId('threats-selected-count')).toHaveTextContent('1 selected');
      fireEvent.change(screen.getByLabelText('Severity'), { target: { value: 'low' } });
      await waitFor(() => expect(table().queryByText('Threat-1')).toBeNull());
      expect(screen.queryByTestId('threats-selected-count')).toBeNull();
      select('2');
      expect(screen.getByTestId('threats-selected-count')).toHaveTextContent('1 selected');
      fireEvent.click(bulk('Remove'));
      expect(screen.getByTestId('threat-action-dialog')).toHaveTextContent('Remove the threat on HOST-2?');
      fireEvent.click(screen.getByTestId('threat-action-confirm'));
      await table().findByText('Removal sent, not confirmed by the device yet');
      expect(posts()).toEqual(['/security/threats/2/remove']);
    });

    it('a search takes no action on the old list while it waits for the new one', async () => {
      serve([threat('1'), threat('2')]);
      render(<VulnerabilitiesPage />);
      await screen.findAllByText('Threat-1');
      select('1');
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Threat-2' } });
      for (const button of [bulk('Remove'), bulk('Quarantine')]) {
        expect(button).toHaveAttribute('aria-disabled', 'true');
        fireEvent.click(button);
      }
      expect(screen.queryByTestId('threat-action-dialog')).toBeNull();
      await waitFor(() => expect(table().queryByText('Threat-1')).toBeNull());
      expect(screen.queryByTestId('threats-selected-count')).toBeNull();
    });

    it('a change of the organization reads its list and empties the selection of the other', async () => {
      serve([threat('1')]);
      render(<VulnerabilitiesPage />);
      await screen.findAllByText('Threat-1');
      select('1');
      serve([threat('2')]);
      act(() => useOrgStore.setState({ currentOrgId: 'org-b' }));
      await waitFor(() => expect(table().queryByText('Threat-1')).toBeNull());
      expect(await table().findByText('Threat-2')).toBeInTheDocument();
      expect(screen.queryByTestId('threats-selected-count')).toBeNull();
    });

    it('rows on other pages of the same list stay selected, are counted, named and sent', async () => {
      serve([threat('1'), threat('2'), threat('3')], 2);
      render(<VulnerabilitiesPage />);
      await screen.findAllByText('Threat-1');
      select('1');
      fireEvent.click(screen.getByRole('button', { name: 'Next' }));
      await table().findByText('Threat-3');
      fireEvent.click(table().getByRole('checkbox', { name: 'Select all threats' }));
      expect(screen.getByTestId('threats-selected-count')).toHaveTextContent('2 selected');
      fireEvent.click(bulk('Quarantine'));
      const dialog = screen.getByTestId('threat-action-dialog');
      expect(dialog).toHaveTextContent('Quarantine 2 threats?');
      expect(dialog).toHaveTextContent('“Threat-1” on HOST-1');
      expect(dialog).toHaveTextContent('“Threat-3” on HOST-3');
      expect(dialog).toHaveTextContent('On 2 devices.');
      expect(posts()).toEqual([]);
      fireEvent.click(screen.getByTestId('threat-action-confirm'));
      await waitFor(() => expect(posts()).toEqual(['/security/threats/1/quarantine', '/security/threats/3/quarantine']));
    });

    it('only an active threat can be ticked, and a ticked one that stopped being active is let go', async () => {
      const rows = [threat('1'), threat('2'), threat('3', 'quarantined')];
      serve(rows);
      render(<VulnerabilitiesPage />);
      await screen.findAllByText('Threat-1');
      const box = table().getByRole('checkbox', { name: 'Select threat Threat-3' });
      expect(box).toBeDisabled();
      expect(box).toHaveAttribute('title', 'Only an active threat can be quarantined or removed');
      fireEvent.click(table().getByRole('checkbox', { name: 'Select all threats' }));
      expect(screen.getByTestId('threats-selected-count')).toHaveTextContent('2 selected');
      rows[0] = threat('1', 'removed');
      fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
      await table().findByText('Removed');
      expect(screen.getByTestId('threats-selected-count')).toHaveTextContent('1 selected');
    });

    it('names the first ones and counts the rest', async () => {
      serve(NAMES.map((id) => threat(id)));
      render(<VulnerabilitiesPage />);
      await screen.findAllByText('Threat-1');
      fireEvent.click(table().getByRole('checkbox', { name: 'Select all threats' }));
      fireEvent.click(bulk('Remove'));
      const dialog = screen.getByTestId('threat-action-dialog');
      expect(dialog).toHaveTextContent('Remove 7 threats?');
      expect(dialog).toHaveTextContent('and 2 more');
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(posts()).toEqual([]);
      expect(screen.getByTestId('threats-selected-count')).toHaveTextContent('7 selected');
    });
  });
});

describe('VulnerabilitiesPage words and dates', () => {
  afterEach(async () => { await i18n.changeLanguage('en'); });

  const row = { id: 't1', deviceId: 'd1', deviceName: 'HOST-1', name: 'Evil.Exe', category: 'pup', severity: 'high',
    status: 'quarantined', detectedAt: '2026-09-21T12:00:00Z', filePath: 'C:\\evil.exe' };

  it('writes PUP, and says Not reported for a date that cannot be read', async () => {
    fetchWithAuth.mockResolvedValue(ok({ ...emptyListPayload, data: [{ ...row, detectedAt: '' }] }));
    render(<VulnerabilitiesPage />);
    const table = within(await screen.findByRole('table'));
    const cell = await table.findByText('PUP');
    expect(cell.className).not.toContain('capitalize');
    expect(table.getByText('Not reported')).toBeInTheDocument();
  });

  it('writes state, severity and date as the language of the console does', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    fetchWithAuth.mockResolvedValue(ok({ ...emptyListPayload, data: [row] }));
    render(<VulnerabilitiesPage />);
    await screen.findAllByText('Evil.Exe');
    const table = screen.getByRole('table');
    expect(table).toHaveTextContent('Hoch');
    expect(table).not.toHaveTextContent('quarantined');
    expect(table).toHaveTextContent(/21\.0?9\.2026/);
  });
});
