import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import OrgTicketSettingsEditor from './OrgTicketSettingsEditor';
import { fetchWithAuth } from '../../stores/auth';
import { __resetTicketConfigCacheForTests } from '@/lib/ticketConfigApi';
import { applyLocale } from '@/lib/i18n';

vi.mock('../../stores/auth', () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }),
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));

const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));

const fetchMock = vi.mocked(fetchWithAuth);

const ORG_ID = '7c0a1f7e-2222-4333-9444-555566667777';

const SETTINGS = {
  orgId: ORG_ID,
  slaOverrides: {
    urgent: { responseMinutes: 15, resolutionMinutes: 60 },
    high: { responseMinutes: 60, resolutionMinutes: 240 }
  },
};

const PARTNER_CONFIG = {
  data: {
    statuses: [],
    priorities: {
      urgent: { label: null, responseSlaMinutes: 30, resolutionSlaMinutes: 120 },
      high: { label: null, responseSlaMinutes: 120, resolutionSlaMinutes: 480 },
      normal: { label: null, responseSlaMinutes: 240, resolutionSlaMinutes: 960 },
      low: { label: null, responseSlaMinutes: null, resolutionSlaMinutes: null }
    }
  }
};

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

const APPROVAL_URL = `/orgs/${ORG_ID}/ticketing/approval-settings`;
const APPROVAL = {
  enabled: { value: true, source: 'org' },
  budgetTrigger: { value: true, source: 'default' },
  afterHoursTrigger: { value: true, source: 'default' },
  enforcement: { value: 'hard', source: 'partner' },
  requestTtlHours: { value: 48, source: 'org' },
};

function mockApi(settings: unknown = SETTINGS) {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === APPROVAL_URL) return makeJsonResponse({ data: APPROVAL });
    if (url === `/orgs/organizations/${ORG_ID}/ticket-settings` && !init?.method) {
      return makeJsonResponse({ data: settings });
    }
    if (url === `/orgs/organizations/${ORG_ID}/ticket-settings` && init?.method === 'PATCH') {
      return makeJsonResponse({ data: settings });
    }
    if (url === '/ticket-config') {
      return makeJsonResponse(PARTNER_CONFIG);
    }
    return makeJsonResponse({ error: 'unexpected' }, false, 404);
  });
}

describe('OrgTicketSettingsEditor', () => {
  const onDirty = vi.fn();
  const onSave = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    __resetTicketConfigCacheForTests();
  });

  it('names the priorities in the language of the page, and by the name the partner gave one', async () => {
    mockApi();
    PARTNER_CONFIG.data.priorities.low.label = 'eventually' as never;
    await applyLocale('de-DE');
    try {
      render(<OrgTicketSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
      expect(await screen.findByRole('cell', { name: 'Dringend' })).toBeInTheDocument();
      expect(screen.queryByRole('cell', { name: 'Urgent' })).toBeNull();
      const own = screen.getByRole('cell', { name: 'eventually' });
      expect(own).not.toHaveClass('capitalize');
    } finally {
      PARTNER_CONFIG.data.priorities.low.label = null;
      await applyLocale('en');
    }
  });

  it('loads and renders the fetched settings including existing overrides', async () => {
    mockApi();
    render(<OrgTicketSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
    await waitFor(() => expect(screen.getByTestId('org-ticket-settings')).toBeInTheDocument());

    // Existing override values should be pre-populated
    expect((screen.getByTestId('org-ticket-sla-urgent-response') as HTMLInputElement).value).toBe('15');
    expect((screen.getByTestId('org-ticket-sla-urgent-resolution') as HTMLInputElement).value).toBe('60');
    expect((screen.getByTestId('org-ticket-sla-high-response') as HTMLInputElement).value).toBe('60');
    expect((screen.getByTestId('org-ticket-sla-high-resolution') as HTMLInputElement).value).toBe('240');

    // Priorities without overrides should be blank
    expect((screen.getByTestId('org-ticket-sla-normal-response') as HTMLInputElement).value).toBe('');
    expect((screen.getByTestId('org-ticket-sla-low-response') as HTMLInputElement).value).toBe('');

    expect(screen.queryByTestId('org-ticket-rate')).not.toBeInTheDocument();
    expect(screen.queryByTestId('org-ticket-billable')).not.toBeInTheDocument();
  });

  it('shows the partner SLA number as the placeholder and a standard "inherits from" helper', async () => {
    mockApi();
    render(<OrgTicketSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
    await waitFor(() => expect(screen.getByTestId('org-ticket-settings')).toBeInTheDocument());

    // Partner config provides values — should show numbers as placeholders
    expect((screen.getByTestId('org-ticket-sla-urgent-response') as HTMLInputElement).placeholder).toBe('30');
    expect((screen.getByTestId('org-ticket-sla-urgent-resolution') as HTMLInputElement).placeholder).toBe('120');
    expect(screen.getAllByText(/inherits from partner default/i).length).toBeGreaterThan(0);

    // Low priority has null SLA in partner config — no inherited value at all
    expect((screen.getByTestId('org-ticket-sla-low-response') as HTMLInputElement).placeholder).toBe('');
    expect((screen.getByTestId('org-ticket-sla-low-resolution') as HTMLInputElement).placeholder).toBe('');
    expect(screen.getAllByText(/no partner default configured/i).length).toBeGreaterThan(0);
  });

  it('shows "no partner default configured" when no partner config is available', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === `/orgs/organizations/${ORG_ID}/ticket-settings` && !init?.method) {
        return makeJsonResponse({ data: SETTINGS });
      }
      if (url === `/orgs/organizations/${ORG_ID}/ticket-settings` && init?.method === 'PATCH') {
        return makeJsonResponse({ data: SETTINGS });
      }
      if (url === '/ticket-config') {
        return makeJsonResponse({ error: 'fail' }, false, 500);
      }
      return makeJsonResponse({ error: 'unexpected' }, false, 404);
    });

    render(<OrgTicketSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
    await waitFor(() => expect(screen.getByTestId('org-ticket-settings')).toBeInTheDocument());
    expect((screen.getByTestId('org-ticket-sla-urgent-response') as HTMLInputElement).placeholder).toBe('');
    expect(screen.getAllByText(/no partner default configured/i).length).toBeGreaterThan(0);
  });

  it('states that a ticket category SLA overrides this org-level SLA, alongside the InheritedField SLA cells', async () => {
    mockApi();
    render(<OrgTicketSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
    await waitFor(() => expect(screen.getByTestId('org-ticket-settings')).toBeInTheDocument());
    expect(screen.getByTestId('org-ticket-sla-low-response')).toBeInTheDocument();
    expect(screen.getByTestId('org-ticket-sla-direction-note')).toBeInTheDocument();
  });

  it('sends only wholesale SLA overrides, with no legacy billing fields', async () => {
    mockApi({
      orgId: ORG_ID,
      slaOverrides: {},
            });
    render(<OrgTicketSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
    await waitFor(() => expect(screen.getByTestId('org-ticket-save')).toBeInTheDocument());

    fireEvent.change(screen.getByTestId('org-ticket-sla-urgent-response'), { target: { value: '15' } });
    fireEvent.change(screen.getByTestId('org-ticket-sla-urgent-resolution'), { target: { value: '60' } });
    fireEvent.change(screen.getByTestId('org-ticket-sla-high-response'), { target: { value: '120' } });
    // high resolution left blank — key absent from urgent's object

    fireEvent.click(screen.getByTestId('org-ticket-save'));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const patchCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
    expect(patchCall).toBeDefined();
    const body = JSON.parse(String(patchCall![1]!.body));

    // slaOverrides replaces wholesale — only non-blank cells present
    expect(body.slaOverrides).toEqual({
      urgent: { responseMinutes: 15, resolutionMinutes: 60 },
      high: { responseMinutes: 120 }
    });

    expect(Object.keys(body)).toEqual(['slaOverrides']);
  });

  it('sends empty slaOverrides object when all cells are blank (clears all overrides)', async () => {
    // Start with existing overrides to confirm they get cleared
    mockApi();
    render(<OrgTicketSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
    await waitFor(() => expect(screen.getByTestId('org-ticket-save')).toBeInTheDocument());

    // Clear all the pre-populated override values
    fireEvent.change(screen.getByTestId('org-ticket-sla-urgent-response'), { target: { value: '' } });
    fireEvent.change(screen.getByTestId('org-ticket-sla-urgent-resolution'), { target: { value: '' } });
    fireEvent.change(screen.getByTestId('org-ticket-sla-high-response'), { target: { value: '' } });
    fireEvent.change(screen.getByTestId('org-ticket-sla-high-resolution'), { target: { value: '' } });

    fireEvent.click(screen.getByTestId('org-ticket-save'));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const patchCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
    const body = JSON.parse(String(patchCall![1]!.body));
    expect(body.slaOverrides).toEqual({});
  });

  it('shows an error state with retry when the load fails', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ error: 'boom' }, false, 500));
    render(<OrgTicketSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
    await waitFor(() => expect(screen.getByTestId('org-ticket-load-error')).toBeInTheDocument());
  });

  it('does not call onSave when the PATCH fails (runAction toasts the error)', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (init?.method === 'PATCH') return makeJsonResponse({ error: 'nope' }, false, 500);
      if (url === '/ticket-config') return makeJsonResponse(PARTNER_CONFIG);
      return makeJsonResponse({ data: SETTINGS });
    });
    render(<OrgTicketSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
    await waitFor(() => expect(screen.getByTestId('org-ticket-save')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('org-ticket-save'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(onSave).not.toHaveBeenCalled();
  });

  it('redirects to /login on 401 during load', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({}, false, 401));
    render(<OrgTicketSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/login', { replace: true }));
  });

  it('marks dirty when an SLA field changes', async () => {
    mockApi();
    render(<OrgTicketSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
    await waitFor(() => expect(screen.getByTestId('org-ticket-sla-normal-response')).toBeInTheDocument());
    expect(onDirty).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId('org-ticket-sla-normal-response'), { target: { value: '240' } });
    expect(onDirty).toHaveBeenLastCalledWith(true);
    fireEvent.change(screen.getByTestId('org-ticket-sla-normal-response'), { target: { value: '' } });
    expect(onDirty).toHaveBeenLastCalledWith(false);
  });

  it('save button is disabled while saving', async () => {
    // Use a slow PATCH to observe the in-flight state
    let resolvePatch!: (r: Response) => void;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (init?.method === 'PATCH') {
        return new Promise<Response>(resolve => { resolvePatch = resolve; });
      }
      if (url === '/ticket-config') return makeJsonResponse(PARTNER_CONFIG);
      return makeJsonResponse({ data: SETTINGS });
    });
    render(<OrgTicketSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
    await waitFor(() => expect(screen.getByTestId('org-ticket-save')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('org-ticket-save'));
    await waitFor(() => expect((screen.getByTestId('org-ticket-save') as HTMLButtonElement).disabled).toBe(true));

    // Resolve so the component doesn't linger
    resolvePatch(makeJsonResponse({ data: SETTINGS }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
  });


  describe('customer approval overrides', () => {
    const approvalPatch = () => {
      const call = fetchMock.mock.calls.find(([url, init]) => String(url) === APPROVAL_URL && init?.method === 'PATCH');
      return call ? JSON.parse(String(call[1]!.body)) : null;
    };

    it('shows overridden values and the inherited source for the rest', async () => {
      mockApi();
      render(<OrgTicketSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
      await screen.findByTestId('org-approval-ttl');
      expect((screen.getByTestId('org-approval-ttl') as HTMLInputElement).value).toBe('48');
      expect((screen.getByTestId('org-approval-enabled') as HTMLSelectElement).value).toBe('true');
      // enforcement is inherited from the partner: blank override, source shown
      expect((screen.getByTestId('org-approval-enforcement') as HTMLSelectElement).value).toBe('');
      expect(screen.getByTestId('org-approval-enforcement-source')).toHaveTextContent(/partner/i);
    });

    it('keeps an approval field edited while the save runs', async () => {
      mockApi();
      const onSaving = vi.fn();
      render(<OrgTicketSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSaving={onSaving} onSave={onSave} />);
      const ttl = (await screen.findByTestId('org-approval-ttl')) as HTMLInputElement;
      fireEvent.change(ttl, { target: { value: '72' } });
      fireEvent.click(screen.getByTestId('org-ticket-save'));
      expect(onSaving).toHaveBeenCalledTimes(1);
      fireEvent.change(ttl, { target: { value: '96' } });
      await waitFor(() => expect(onSave).toHaveBeenCalled());
      expect(ttl.value).toBe('96');
    });

    it('clearing an override sends null for that field only', async () => {
      mockApi();
      render(<OrgTicketSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
      await screen.findByTestId('org-approval-ttl');
      fireEvent.click(screen.getByTestId('org-approval-ttl-clear'));
      fireEvent.click(screen.getByTestId('org-ticket-save'));
      await waitFor(() => expect(approvalPatch()).not.toBeNull());
      expect(approvalPatch()).toEqual({ requestTtlHours: null });
    });

    it('first PATCH ok + approval PATCH 500: shows the specific message and no plain "saved" toast', async () => {
      mockApi();
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => {
        if (String(input) === APPROVAL_URL && init?.method === 'PATCH') return makeJsonResponse({}, false, 500);
        return base(input, init);
      });
      render(<OrgTicketSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
      await screen.findByTestId('org-approval-ttl');
      fireEvent.click(screen.getByTestId('org-approval-ttl-clear'));
      fireEvent.click(screen.getByTestId('org-ticket-save'));
      await waitFor(() => expect(approvalPatch()).not.toBeNull());
      await waitFor(() =>
        expect(showToast).toHaveBeenCalledWith(
          expect.objectContaining({ type: 'error', message: expect.stringContaining('saved, but the customer approval') }),
        ),
      );
      expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
      expect(onSave).not.toHaveBeenCalled();
    });

    it('does not PATCH approval settings when nothing changed', async () => {
      mockApi();
      render(<OrgTicketSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
      await screen.findByTestId('org-approval-ttl');
      fireEvent.click(screen.getByTestId('org-ticket-save'));
      await waitFor(() => expect(onSave).toHaveBeenCalled());
      expect(approvalPatch()).toBeNull();
    });

    it('setting an inherited field sends its typed value', async () => {
      mockApi();
      render(<OrgTicketSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
      await screen.findByTestId('org-approval-ttl');
      fireEvent.change(screen.getByTestId('org-approval-enforcement'), { target: { value: 'soft' } });
      fireEvent.change(screen.getByTestId('org-approval-budget-trigger'), { target: { value: 'false' } });
      fireEvent.click(screen.getByTestId('org-ticket-save'));
      await waitFor(() => expect(approvalPatch()).not.toBeNull());
      expect(approvalPatch()).toEqual({ enforcement: 'soft', budgetTrigger: false });
    });
  });

  describe('business calendar override (#8973)', () => {
    const CAL_A = '11111111-1111-4111-8111-111111111111';
    const CAL_B = '22222222-2222-4222-8222-222222222222';
    const OVERRIDE_URL = `/business-calendars/orgs/${ORG_ID}/override`;
    const cal = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
      id, name, ownerScope: 'partner', orgId: null, partnerId: 'p', isPartnerDefault: false,
      archivedAt: null, inherited: true, currentRevision: null, holidays: [], ...extra,
    });

    function mockCalendars(resolved: Record<string, unknown>, list: unknown[]) {
      mockApi();
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === `/business-calendars?orgId=${ORG_ID}`) return makeJsonResponse({ data: list });
        if (url === `/business-calendars/resolved?orgId=${ORG_ID}`) {
          return makeJsonResponse({ data: { calendarId: null, revisionId: null, ...resolved } });
        }
        if (url === OVERRIDE_URL && init?.method === 'PUT') return makeJsonResponse({ data: {} });
        return base(input, init);
      });
    }
    const overrideCalls = () =>
      fetchMock.mock.calls.filter(([u, init]) => String(u) === OVERRIDE_URL && (init as RequestInit)?.method === 'PUT');

    it('blank picker shows the inherited calendar and where it comes from', async () => {
      mockCalendars(
        { source: 'partner', calendarName: 'Support hours', overrideCalendarId: null },
        [cal(CAL_A, 'Support hours', { isPartnerDefault: true })],
      );
      render(<OrgTicketSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
      const source = await screen.findByTestId('org-business-calendar-source');
      expect(source.textContent).toBe('Inherited: Support hours (partner default)');
      expect((screen.getByTestId('org-business-calendar') as HTMLSelectElement).value).toBe('');
    });

    it.each([
      ['a missing right', 403, "You don't have permission to view this.", false],
      ['a failure', 500, 'Business calendar failed to load.', true],
    ])('says %s in its own words', async (_what, status, text, retry) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      mockApi();
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => (
        String(input).startsWith('/business-calendars') ? makeJsonResponse({ error: 'x' }, false, status) : base(input, init)));
      render(<OrgTicketSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
      const section = await screen.findByTestId('org-business-calendar-section');
      await waitFor(() => expect(section).toHaveTextContent(text));
      expect(within(section).queryByRole('button', { name: 'Retry' }) !== null).toBe(retry);
      if (!retry) expect(section).not.toHaveTextContent('failed to load');
    });

    it('shows 24x7 when there is no partner default', async () => {
      mockCalendars({ source: 'none', calendarName: null, overrideCalendarId: null }, []);
      render(<OrgTicketSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
      const source = await screen.findByTestId('org-business-calendar-source');
      expect(source.textContent).toBe('Inherited: 24×7 (no partner default)');
    });

    it('saving a chosen calendar PUTs its id; archived calendars are not offered', async () => {
      mockCalendars(
        { source: 'partner', calendarName: 'Support hours', overrideCalendarId: null },
        [cal(CAL_A, 'Support hours', { isPartnerDefault: true }), cal(CAL_B, 'Old', { archivedAt: '2026-01-01T00:00:00Z' })],
      );
      render(<OrgTicketSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
      await screen.findByTestId('org-business-calendar-source');
      const select = screen.getByTestId('org-business-calendar') as HTMLSelectElement;
      expect(Array.from(select.options).map((o) => o.value)).toEqual(['', CAL_A]);
      fireEvent.change(select, { target: { value: CAL_A } });
      fireEvent.click(screen.getByTestId('org-ticket-save'));
      await waitFor(() => expect(overrideCalls()).toHaveLength(1));
      expect(JSON.parse((overrideCalls()[0][1] as RequestInit).body as string)).toEqual({ calendarId: CAL_A });
    });

    it('clearing an override PUTs calendarId null; an unchanged picker does not PUT', async () => {
      mockCalendars(
        { source: 'org', calendarName: 'Support hours', overrideCalendarId: CAL_A },
        [cal(CAL_A, 'Support hours')],
      );
      render(<OrgTicketSettingsEditor orgId={ORG_ID} onDirty={onDirty} onSave={onSave} />);
      await screen.findByTestId('org-business-calendar');
      await waitFor(() => expect((screen.getByTestId('org-business-calendar') as HTMLSelectElement).value).toBe(CAL_A));
      fireEvent.click(screen.getByTestId('org-ticket-save'));
      await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
      expect(overrideCalls()).toHaveLength(0);

      fireEvent.change(screen.getByTestId('org-business-calendar'), { target: { value: '' } });
      fireEvent.click(screen.getByTestId('org-ticket-save'));
      await waitFor(() => expect(overrideCalls()).toHaveLength(1));
      expect(JSON.parse((overrideCalls()[0][1] as RequestInit).body as string)).toEqual({ calendarId: null });
    });
  });
});
