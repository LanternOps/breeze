import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.fn();

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
}));

const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({
  showToast: (...args: unknown[]) => showToast(...args),
}));

import ThreatDetail from './ThreatDetail';

function ok(body: unknown): Response {
  return { ok: true, status: 200, statusText: 'OK', json: async () => body } as Response;
}
function fail(status: number): Response {
  return { ok: false, status, statusText: String(status), json: async () => ({}) } as Response;
}

const quarantinedThreat = {
  id: 't1',
  deviceId: 'dev-1',
  deviceName: 'Workstation 1',
  name: 'Emotet',
  category: 'trojan',
  severity: 'critical',
  status: 'quarantined',
  detectedAt: '2026-06-20T00:00:00Z',
  filePath: 'C:\\temp\\evil.exe',
};

const yaraRule = {
  engine: 'yara',
  ruleName: 'ioc_advisory_md5_0123456789abcdef',
  ruleId: 'r1',
  ruleSetId: 's1',
  ruleSet: { id: 's1', name: 'Advisory set', isBuiltin: false, partnerWide: false },
  tags: ['ioc'],
  matchedStrings: [],
  sha256: 'b'.repeat(64),
  quarantinedTo: null,
  quarantineFailed: false,
};

/** Routes `/details` and the list separately, like the real API. */
function route({ details, list }: { details: Response; list: Response }) {
  fetchWithAuth.mockImplementation(async (url: string) => (url.endsWith('/details') ? details : list));
}

/** Serves `threat` from /details (the PR's source of truth) and as the sole list item. */
function detailsFor(threat: Record<string, unknown>) {
  route({ details: ok({ data: { threat, rule: yaraRule } }), list: ok({ data: [threat] }) });
}

async function settle() {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

beforeEach(() => {
  fetchWithAuth.mockReset();
  showToast.mockReset();
});

describe('ThreatDetail', () => {
  it('as a page has its heading, its actions and each part in a frame of its own', async () => {
    route({
      details: ok({ data: { threat: { ...quarantinedThreat, status: 'active' }, rule: yaraRule } }),
      list: ok({ data: [quarantinedThreat], pagination: { total: 1 } }),
    });
    const { container } = render(<ThreatDetail threatId="t1" />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Threat Detail' })).toBeInTheDocument();
    const frames = [...container.querySelectorAll('.shadow-xs')];
    expect(frames.map((frame) => frame.querySelector('h2, h3')?.textContent)).toEqual([
      'Emotet', 'Timeline', 'Device Info', 'Detection rule', 'Related Threats',
    ]);
    for (const frame of frames) expect(frame).toHaveClass('rounded-lg', 'border', 'bg-card', 'p-6');
    expect(screen.getByRole('button', { name: 'Quarantine' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove' })).toBeInTheDocument();
  });

  // #6685 -- status/severity rendered the raw lowercase enum value instead of
  // a human label.
  it('renders human-readable status and severity labels, not raw enum values', async () => {
    route({ details: ok({ data: { threat: quarantinedThreat, rule: yaraRule } }), list: ok({ data: [quarantinedThreat] }) });

    render(<ThreatDetail threatId="t1" />);

    await screen.findByText('Emotet');

    const statusLabels = screen.getAllByText('Quarantined');
    expect(statusLabels.length).toBeGreaterThan(0);
    const severityLabels = screen.getAllByText('Critical');
    expect(severityLabels.length).toBeGreaterThan(0);
    expect(screen.queryByText('quarantined')).toBeNull();
    expect(screen.queryByText('critical')).toBeNull();
  });

  // #6267 W04-5: the selected threat comes from /details, so a threat beyond
  // the first 100 list items (or absent from the list) still renders.
  it('names the device by its display name with the hostname beside it (#14760)', async () => {
    detailsFor({ ...quarantinedThreat, deviceDisplayName: 'Front desk' });
    render(<ThreatDetail threatId="t1" />);
    expect(await screen.findByText('Front desk (Workstation 1)')).toBeInTheDocument();
    expect(screen.getByText('Emotet was detected on Front desk.')).toBeInTheDocument();
  });

  describe('an action that the device could not do', () => {
    const failure = { action: 'restore', error: 'there is already a file at C:\\temp\\evil.exe', at: '2026-06-21T00:00:00Z' };
    const show = async (threat: Record<string, unknown>, lastActionFailure: unknown) => {
      route({ details: ok({ data: { threat, rule: yaraRule, lastActionFailure } }), list: ok({ data: [threat] }) });
      render(<ThreatDetail threatId="t1" />);
      await settle();
      return screen.queryByTestId('security-threat-action-failure')?.textContent ?? null;
    };

    it('says which one and why', async () => {
      const text = await show(quarantinedThreat, failure);
      expect(text).toContain('The device could not restore this file.');
      expect(text).toContain('there is already a file at C:\\temp\\evil.exe');
    });

    it('without a reason it says that the device gave none', async () => {
      expect(await show(quarantinedThreat, { ...failure, error: '' })).toContain('The device gave no reason.');
    });

    it('is not shown once the action is no longer offered, or when there was none', async () => {
      expect(await show({ ...quarantinedThreat, status: 'removed' }, failure)).toBeNull();
      expect(await show(quarantinedThreat, null)).toBeNull();
    });
  });

  it('a restore that needs a newer agent says so in plain words', async () => {
    detailsFor(quarantinedThreat);
    render(<ThreatDetail threatId="t1" />);
    await settle();
    fetchWithAuth.mockResolvedValueOnce({
      ok: false, status: 409, statusText: 'Conflict',
      json: async () => ({ error: 'server text', code: 'RESTORE_AGENT_UPDATE_REQUIRED', minAgentVersion: '0.134.0' }),
    } as Response);
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    await settle();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error', message: 'The Breeze agent on this device is too old to restore a quarantined file. Update the agent first, then restore the file.',
    }));
  });

  it('renders a threat that is not in the first 100 list items, with its rule panel', async () => {
    const others = Array.from({ length: 100 }, (_, i) => ({ ...quarantinedThreat, id: `other-${i}`, name: `Other ${i}` }));
    route({ details: ok({ data: { threat: quarantinedThreat, rule: yaraRule } }), list: ok({ data: others }) });

    render(<ThreatDetail threatId="t1" />);
    await settle();

    expect(screen.getByRole('heading', { name: 'Emotet' })).toBeTruthy();
    expect(fetchWithAuth).toHaveBeenCalledWith('/security/threats/t1/details');
    expect(screen.getByTestId('threat-rule-name').textContent).toBe('ioc_advisory_md5_0123456789abcdef');
  });

  it('passes agent-escaped matched strings through untouched — a stored \\x00 renders as four characters', async () => {
    const rule = { ...yaraRule, matchedStrings: [{ id: '$i0', offset: 12, data: 'MZ\\x00\\x90' }] };
    route({ details: ok({ data: { threat: quarantinedThreat, rule } }), list: ok({ data: [quarantinedThreat] }) });

    render(<ThreatDetail threatId="t1" />);
    await settle();

    const row = screen.getByTestId('threat-rule-string-0').textContent ?? '';
    expect(row).toContain('MZ\\x00\\x90');
    expect(row).not.toContain('\\\\x00');
    expect(row).not.toContain('\u0000');
  });

  it('a 404 from /details is not found, never another threat from the list', async () => {
    route({ details: fail(404), list: ok({ data: [{ ...quarantinedThreat, id: 'x9', name: 'Somebody else' }] }) });

    render(<ThreatDetail threatId="t1" />);
    await settle();

    expect(screen.queryByText('Somebody else')).toBeNull();
    expect(screen.getByTestId('security-threat-detail-not-found')).toBeInTheDocument();
  });

  describe('related threats say what was looked at (F2)', () => {
    const others = (n: number) => Array.from({ length: n }, (_, i) => ({ ...quarantinedThreat, id: `o-${i}`, name: `Other ${i}` }));
    const listOf = (data: unknown[], total?: number) =>
      ok({ data, ...(total === undefined ? {} : { pagination: { page: 1, limit: 100, total, totalPages: 1 } }) });
    const show = async (list: Response) => {
      route({ details: ok({ data: { threat: quarantinedThreat, rule: yaraRule } }), list });
      render(<ThreatDetail threatId="t1" />);
      await settle();
      return screen.getByTestId('security-threat-related');
    };

    it('reads the threats of this device, not a page of every device', async () => {
      await show(listOf([quarantinedThreat], 1));
      const urls = fetchWithAuth.mock.calls.map(([url]) => String(url));
      expect(urls).toContain('/security/threats/dev-1?limit=100');
      expect(urls).not.toContain('/security/threats?limit=100');
    });

    it('says there are none when the whole list of the device was read', async () => {
      const el = await show(listOf([quarantinedThreat], 1));
      expect(el).toHaveTextContent('No related threats.');
    });

    it('does not say "none" when the answer does not say how many there are', async () => {
      const el = await show(listOf([quarantinedThreat]));
      expect(el).not.toHaveTextContent('No related threats.');
      expect(el).toHaveTextContent('No other threat was found among the threats of this device that were looked at. There may be more.');
    });

    it('does not say "none" when the list does not even count this threat', async () => {
      const el = await show(listOf([], 0));
      expect(el).not.toHaveTextContent('No related threats.');
      expect(el).toHaveTextContent('There may be more.');
    });

    it('reads the list in the organization of the threat, not the selected one', async () => {
      route({ details: ok({ data: { threat: { ...quarantinedThreat, orgId: 'org-t' }, rule: yaraRule } }), list: listOf([quarantinedThreat], 1) });
      render(<ThreatDetail threatId="t1" />);
      await settle();
      const call = fetchWithAuth.mock.calls.find(([url]) => String(url).startsWith('/security/threats/dev-1?'));
      expect(call?.[1]).toMatchObject({ orgIdOverride: 'org-t' });
    });

    it('does not say "none" when the device has more threats than were read', async () => {
      const el = await show(listOf([quarantinedThreat], 101));
      expect(el).not.toHaveTextContent('No related threats.');
      expect(el).toHaveTextContent('There may be more.');
    });

    it('says how many of the device\'s other threats are shown', async () => {
      const el = await show(listOf([quarantinedThreat, ...others(8)], 9));
      expect(el).toHaveTextContent('Other 4');
      expect(el).not.toHaveTextContent('Other 5');
      expect(el).toHaveTextContent('Showing 5 of 8 other threats on this device.');
    });

    it('counts the ones beyond the page that was read', async () => {
      const el = await show(listOf([quarantinedThreat, ...others(99)], 250));
      expect(el).toHaveTextContent('Showing 5 of 249 other threats on this device.');
    });

    it('adds nothing when all of them are on screen', async () => {
      const el = await show(listOf([quarantinedThreat, ...others(3)], 4));
      expect(el).toHaveTextContent('Other 2');
      expect(el).not.toHaveTextContent('Showing');
      expect(el).not.toHaveTextContent('There may be more');
    });
  });

  it('a failed related-threats read is surfaced, not shown as "no related threats"', async () => {
    route({ details: ok({ data: { threat: quarantinedThreat, rule: yaraRule } }), list: fail(500) });

    render(<ThreatDetail threatId="t1" />);
    await settle();

    expect(screen.getByRole('heading', { name: 'Emotet' })).toBeTruthy();
    expect(screen.getByTestId('security-threat-related-error')).toBeInTheDocument();
    expect(screen.queryByText('No related threats.')).toBeNull();
  });

  // #9660 -- the timeline was synthesized from status and stamped every entry
  // with the detection time, plus an unconditional "Analyst review".
  it('shows only events that have a record: no invented analyst review, no fake timestamps', async () => {
    detailsFor({ ...quarantinedThreat, status: 'active' });
    render(<ThreatDetail threatId="t1" />);
    await screen.findByText('Emotet');

    expect(screen.queryByText('Analyst review')).toBeNull();
    expect(screen.queryByText('Threat quarantined')).toBeNull();
    expect(screen.queryByText('Threat removed')).toBeNull();
    expect(screen.getByText('Threat detected')).toBeTruthy();
  });

  it('does not stamp a quarantine event with the detection time', async () => {
    detailsFor(quarantinedThreat);
    render(<ThreatDetail threatId="t1" />);
    await screen.findByText('Emotet');

    const entry = screen.getByText('Threat quarantined').parentElement as HTMLElement;
    // title + description only; no timestamp line.
    expect(entry.querySelectorAll('p')).toHaveLength(2);
  });

  it('stamps a removal event with removedAt, not detectedAt', async () => {
    detailsFor({ ...quarantinedThreat, status: 'removed', removedAt: '2026-06-21T12:00:00Z' });
    render(<ThreatDetail threatId="t1" />);
    await screen.findByText('Emotet');

    const entry = screen.getByText('Threat removed').parentElement as HTMLElement;
    expect(entry.querySelectorAll('p')).toHaveLength(3);
    const detected = screen.getByText('Threat detected').parentElement as HTMLElement;
    expect(entry.querySelectorAll('p')[2].textContent).not.toBe(detected.querySelectorAll('p')[2].textContent);
  });

  // The file is back on the device: "Removed" would say the opposite.
  it('a restored threat says Restored and when, not that its file was removed', async () => {
    detailsFor({ ...quarantinedThreat, status: 'restored', removedAt: null, restoredAt: '2026-06-21T12:00:00Z' });
    render(<ThreatDetail threatId="t1" />);
    await screen.findByText('Emotet');

    // The badge and the facts.
    expect(screen.getAllByText('Restored')).toHaveLength(2);
    const entry = screen.getByText('File restored').parentElement as HTMLElement;
    expect(entry).toHaveTextContent('The file was put back where the threat was found.');
    expect(entry.querySelectorAll('p')).toHaveLength(3);
    expect(screen.queryByText('Removed')).toBeNull();
    expect(screen.queryByText('Threat removed')).toBeNull();
  });

  it('shows the catalog provider name instead of the raw id', async () => {
    detailsFor({
      ...quarantinedThreat,
      providerId: 'breeze',
      provider: { id: 'breeze', name: 'Breeze IOC scan' },
    });
    render(<ThreatDetail threatId="t1" />);
    await screen.findByText('Emotet');

    expect(screen.getByText('Breeze IOC scan')).toBeTruthy();
    expect(screen.queryByText('breeze')).toBeNull();
  });

  it.each([
    ['Quarantine', 'quarantine', 'active', /moves the file into quarantine/i],
    ['Restore', 'restore', 'quarantined', /put the file back where it was found.*If it cannot, the file stays in quarantine/i],
    ['Remove', 'remove', 'active', /deletes the file from its disk/i],
  ])('%s asks first, and a request in flight blocks a second one', async (name, action, status, effect) => {
    const sent: Array<(r: Response) => void> = [];
    route({ details: ok({ data: { threat: { ...quarantinedThreat, status }, rule: null } }), list: ok({ data: [], pagination: { total: 0 } }) });
    const reads = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) =>
      init?.method === 'POST' ? new Promise<Response>((resolve) => sent.push(resolve)) : reads(url, init));
    render(<ThreatDetail threatId="t1" />);
    fireEvent.click(await screen.findByRole('button', { name }));
    const dialog = screen.getByTestId('threat-action-dialog');
    expect(dialog).toHaveTextContent('“Emotet” on Workstation 1');
    expect(dialog).toHaveTextContent(effect);
    expect(sent).toHaveLength(0);
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(fetchWithAuth).toHaveBeenCalledWith(`/security/threats/t1/${action}`, expect.objectContaining({ method: 'POST' }));
    for (const other of status === 'active' ? ['Quarantine', 'Remove'] : ['Restore']) {
      expect(screen.getByRole('button', { name: other })).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(screen.getByRole('button', { name: other }));
      expect(screen.queryByTestId('threat-action-dialog')).toBeNull();
    }
    sent[0](ok({ data: {} }));
    await waitFor(() => expect(showToast).toHaveBeenCalled());
  });

  it.each([
    ['THREAT_NOT_QUARANTINED', 'This threat is not in quarantine, so there is no file to restore.'],
    ['QUARANTINED_FILE_LOCATION_UNKNOWN', 'Breeze does not know where the device keeps this quarantined file, so it cannot restore it. The file stays in quarantine on the device.'],
  ])('a restore refused with %s says why', async (code, message) => {
    detailsFor(quarantinedThreat);
    const reads = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? ({ ok: false, status: 409, statusText: 'Conflict', json: async () => ({ error: 'raw', code }) } as Response)
        : reads(url, init));
    render(<ThreatDetail threatId="t1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message })));
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['active', ['Quarantine', 'Remove']],
    ['quarantined', ['Restore']],
    ['removed', []],
    ['restored', []],
  ])('offers for a threat that is %s only what the device can still do', async (status, offered) => {
    route({ details: ok({ data: { threat: { ...quarantinedThreat, status }, rule: null } }), list: ok({ data: [], pagination: { total: 0 } }) });
    render(<ThreatDetail threatId="t1" />);
    await screen.findByRole('heading', { name: 'Emotet' });
    expect(['Quarantine', 'Restore', 'Remove'].filter((name) => screen.queryByRole('button', { name }))).toEqual(offered);
  });

  // #3695 -- the server refuses to restore a file that Defender holds, and no
  // Breeze rule fired on it.
  it.each([
    ['Defender quarantined', 'windows_defender', null, false, false],
    ['Breeze quarantined after Defender found it', 'windows_defender', 'C:\\q\\1', true, false],
    ['the Breeze scanner found', 'breeze', null, true, true],
  ])('a file that %s', async (_name, providerId, quarantinedTo, restore, rulePanel) => {
    const rule = { ...yaraRule, engine: 'legacy', ruleName: null, quarantinedTo };
    route({ details: ok({ data: { threat: { ...quarantinedThreat, providerId }, rule } }), list: ok({ data: [], pagination: { total: 0 } }) });
    render(<ThreatDetail threatId="t1" />);
    await screen.findByText('Emotet');
    expect(screen.queryByRole('button', { name: 'Restore' }) !== null).toBe(restore);
    expect(screen.queryByTestId('threat-rule-panel') !== null).toBe(rulePanel);
  });

  it('an action on an earlier threat does not bring that threat back under a later one', async () => {
    let settle!: (r: Response) => void;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return new Promise<Response>((resolve) => { settle = resolve; });
      const id = /threats\/(t\d)\/details/.exec(url)?.[1];
      return Promise.resolve(id
        ? ok({ data: { threat: { ...quarantinedThreat, status: 'active', id, name: `Name ${id}` }, rule: null } })
        : ok({ data: [], pagination: { total: 0 } }));
    });
    const { rerender } = render(<ThreatDetail threatId="t1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    await waitFor(() => expect(settle).toBeDefined());
    rerender(<ThreatDetail threatId="t2" />);
    await screen.findByRole('heading', { name: 'Name t2' });
    settle(ok({ data: {} }));
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await screen.findByRole('heading', { name: 'Name t2' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Name t1' })).toBeNull();
  });

  it('toasts a queued action as queued, not as completed', async () => {
    fetchWithAuth.mockImplementation(async (url: string, init?: { method?: string }) =>
      init?.method === 'POST'
        ? ok({ data: { id: 't1' } })
        : url.endsWith('/details')
          ? ok({ data: { threat: { ...quarantinedThreat, status: 'active' }, rule: yaraRule } })
          : ok({ data: [{ ...quarantinedThreat, status: 'active' }] }),
    );
    render(<ThreatDetail threatId="t1" />);
    await screen.findByText('Emotet');

    fireEvent.click(screen.getByRole('button', { name: 'Quarantine' }));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));

    await waitFor(() => expect(showToast).toHaveBeenCalled());
    const toast = showToast.mock.calls[0][0] as { message: string };
    expect(toast.message).toMatch(/queued/i);
    expect(toast.message).not.toBe('Threat quarantined');
  });
});
