import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { navigateTo } from '@/lib/navigation';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({ useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }), fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../lib/authScope', () => ({ loginPathWithNext: () => '/login' }));
// pass-through runAction so the request fn (and thus fetchWithAuth) runs
vi.mock('../../lib/runAction', () => ({
  runAction: async (o: { request: () => Promise<Response> }) => {
    const r = await o.request();
    return r.json().catch(() => null);
  },
  handleActionError: vi.fn(),
}));
// CustomerDomainsCard does its own fetches; stub it out — not under test here.
vi.mock('./CustomerDomainsCard', () => ({ CustomerDomainsCard: () => null }));

import InboundEmailCard from './InboundEmailCard';
import { showToast } from '../shared/Toast';
import { PageWithGuard, asksBeforeLeaving } from './unsavedFormsFixture';

function jsonRes(body: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => body, blob: async () => new Blob() } as unknown as Response;
}

interface CfgShape {
  enabled: boolean;
  address: string;
  inboundLocalPart: string | null;
  addressOverride: string | null;
  defaultTriageOrgId: string | null;
  autoresponderEnabled: boolean;
  unknownSenderMode: 'quarantine' | 'triage' | 'drop';
  dropUnverifiedSenders: boolean;
  staffForwardRouting?: boolean;
  defaultAssigneeUserId?: string | null;
  autoresponseSubject: string | null;
  autoresponseBody: string | null;
  slug: string;
  domainConfigured: boolean;
  connectedMailboxCount?: number;
  isHosted?: boolean;
}

const CFG: CfgShape = {
  enabled: false,
  address: 'acme@tickets.example.com',
  inboundLocalPart: null,
  addressOverride: null,
  defaultTriageOrgId: null,
  autoresponderEnabled: true,
  unknownSenderMode: 'quarantine',
  dropUnverifiedSenders: false,
  autoresponseSubject: null,
  autoresponseBody: null,
  slug: 'acme',
  domainConfigured: true,
};

// GET /orgs/partners/me/default-assignee-candidates: the server already
// filtered to users the save accepts.
const CANDIDATES = [{ id: 'u-1', name: 'Tess Tech', email: 'tess@msp.example' }];

function routeFetch(cfg: CfgShape = CFG) {
  fetchWithAuth.mockImplementation((url: string) => {
    if (url === '/ticket-config') return Promise.resolve(jsonRes({ data: { inbound: cfg } }));
    if (url === '/orgs/partners/me/default-assignee-candidates') return Promise.resolve(jsonRes({ data: CANDIDATES }));
    if (url === '/orgs/organizations?page=1&limit=100')
      return Promise.resolve(jsonRes({ data: [{ id: 'o-1', name: 'Acme Org' }] }));
    if (url === '/orgs/partners/me') return Promise.resolve(jsonRes({ id: 'p-1' }));
    return Promise.resolve(jsonRes({ data: [] }));
  });
}

function lastInboundPatch() {
  const call = fetchWithAuth.mock.calls.find((c) => c[0] === '/orgs/partners/me')!;
  return JSON.parse((call[1] as { body: string }).body).settings.ticketing.inbound;
}

beforeEach(() => {
  fetchWithAuth.mockReset();
  vi.mocked(navigateTo).mockClear();
});

describe('InboundEmailCard', () => {
  it('separates the autosaving toggles from the explicit-Save address form into distinct sections', async () => {
    routeFetch();
    render(<InboundEmailCard />);
    await screen.findByTestId('inbound-email-card');
    const toggles = screen.getByTestId('inbound-toggles-section');
    const addressForm = screen.getByTestId('inbound-address-section');
    expect(toggles.closest('section')).not.toBe(addressForm.closest('section'));

    // Load-bearing check: the explicit-Save address controls live INSIDE the
    // address section, not the autosaving toggles section, and the enable
    // toggle (an autosaving control) is NOT inside the address section.
    expect(addressForm.querySelector('[data-testid="inbound-localpart-save"]')).not.toBeNull();
    expect(toggles.querySelector('[data-testid="inbound-enabled-toggle"]')).not.toBeNull();
    expect(addressForm.querySelector('[data-testid="inbound-enabled-toggle"]')).toBeNull();
    expect(toggles.querySelector('[data-testid="inbound-localpart-save"]')).toBeNull();
  });

  it('renders the inbound address and the unknown-sender mode control', async () => {
    routeFetch();
    render(<InboundEmailCard />);
    expect(await screen.findByTestId('inbound-email-card')).toBeTruthy();
    expect((screen.getByTestId('inbound-localpart') as HTMLInputElement).value).toBe('acme');
    expect(screen.getByTestId('inbound-unknown-sender-mode')).toBeTruthy();
    // The review queue no longer lives in settings (moved to the Tickets area).
    expect(screen.queryByTestId('inbound-review-queue')).toBeNull();
  });

  it('quarantine is selected by default; triage is disabled until a triage org is set', async () => {
    routeFetch();
    render(<InboundEmailCard />);
    await screen.findByTestId('inbound-email-card');
    expect((screen.getByTestId('inbound-unknown-quarantine') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('inbound-unknown-triage') as HTMLInputElement).disabled).toBe(true);
  });

  it('triage becomes selectable once a default triage org is configured', async () => {
    routeFetch({ ...CFG, defaultTriageOrgId: 'o-1', unknownSenderMode: 'triage' });
    render(<InboundEmailCard />);
    await screen.findByTestId('inbound-email-card');
    expect((screen.getByTestId('inbound-unknown-triage') as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByTestId('inbound-unknown-triage') as HTMLInputElement).checked).toBe(true);
  });

  it('saving "Drop silently" PATCHes unknownSenderMode=drop in the complete inbound object', async () => {
    routeFetch();
    render(<InboundEmailCard />);
    await screen.findByTestId('inbound-email-card');
    fireEvent.click(screen.getByTestId('inbound-unknown-drop'));
    fireEvent.click(screen.getByTestId('inbound-unknown-save'));
    await waitFor(() =>
      expect(fetchWithAuth).toHaveBeenCalledWith('/orgs/partners/me', expect.objectContaining({ method: 'PATCH' })),
    );
    const inbound = lastInboundPatch();
    expect(inbound.unknownSenderMode).toBe('drop');
    expect(inbound).not.toHaveProperty('triageUnknownSenders'); // legacy key retired
    expect(inbound).toHaveProperty('dropUnverifiedSenders');
  });

  it('toggling "drop unverified senders" PATCHes dropUnverifiedSenders=true', async () => {
    routeFetch();
    render(<InboundEmailCard />);
    await screen.findByTestId('inbound-email-card');
    fireEvent.click(screen.getByTestId('inbound-drop-unverified-toggle'));
    await waitFor(() =>
      expect(fetchWithAuth).toHaveBeenCalledWith('/orgs/partners/me', expect.objectContaining({ method: 'PATCH' })),
    );
    expect(lastInboundPatch().dropUnverifiedSenders).toBe(true);
  });

  it('toggling staff-forward routing PATCHes staffForwardRouting=true', async () => {
    routeFetch();
    render(<InboundEmailCard />);
    await screen.findByTestId('inbound-email-card');
    expect((screen.getByTestId('inbound-staff-forward-toggle') as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByTestId('inbound-staff-forward-toggle'));
    await waitFor(() =>
      expect(fetchWithAuth).toHaveBeenCalledWith('/orgs/partners/me', expect.objectContaining({ method: 'PATCH' })),
    );
    expect(lastInboundPatch().staffForwardRouting).toBe(true);
  });

  it('preserves staffForwardRouting=true when another inbound setting is saved (wholesale replace)', async () => {
    routeFetch({ ...CFG, staffForwardRouting: true });
    render(<InboundEmailCard />);
    await screen.findByTestId('inbound-email-card');
    expect((screen.getByTestId('inbound-staff-forward-toggle') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByTestId('inbound-drop-unverified-toggle'));
    await waitFor(() =>
      expect(fetchWithAuth).toHaveBeenCalledWith('/orgs/partners/me', expect.objectContaining({ method: 'PATCH' })),
    );
    expect(lastInboundPatch().staffForwardRouting).toBe(true);
  });

  it('no longer renders the default-assignee picker (it moved to the Routing tab)', async () => {
    routeFetch();
    render(<InboundEmailCard />);
    await screen.findByTestId('inbound-email-card');
    expect(screen.queryByTestId('inbound-default-assignee')).not.toBeInTheDocument();
    expect(fetchWithAuth.mock.calls.some((c) => c[0] === '/orgs/partners/me/default-assignee-candidates')).toBe(false);
  });

  it('a card save still PATCHes the existing defaultAssigneeUserId so it is not wiped', async () => {
    routeFetch({ ...CFG, defaultAssigneeUserId: 'u-2', staffForwardRouting: true });
    render(<InboundEmailCard />);
    await screen.findByTestId('inbound-email-card');
    fireEvent.click(screen.getByTestId('inbound-drop-unverified-toggle'));
    await waitFor(() =>
      expect(fetchWithAuth).toHaveBeenCalledWith('/orgs/partners/me', expect.objectContaining({ method: 'PATCH' })),
    );
    const inbound = lastInboundPatch();
    expect(inbound.defaultAssigneeUserId).toBe('u-2');
    expect(inbound.staffForwardRouting).toBe(true);
    expect(inbound.dropUnverifiedSenders).toBe(true);
  });

  it('a card save with no stored default assignee PATCHes null', async () => {
    routeFetch();
    render(<InboundEmailCard />);
    await screen.findByTestId('inbound-email-card');
    fireEvent.click(screen.getByTestId('inbound-drop-unverified-toggle'));
    await waitFor(() =>
      expect(fetchWithAuth).toHaveBeenCalledWith('/orgs/partners/me', expect.objectContaining({ method: 'PATCH' })),
    );
    expect(lastInboundPatch().defaultAssigneeUserId).toBeNull();
  });

  it('toggling enable PATCHes /orgs/partners/me with the COMPLETE ticketing.inbound (no address when override is null)', async () => {
    routeFetch();
    render(<InboundEmailCard />);
    await screen.findByTestId('inbound-email-card');
    fireEvent.click(screen.getByTestId('inbound-enabled-toggle'));
    await waitFor(() =>
      expect(fetchWithAuth).toHaveBeenCalledWith('/orgs/partners/me', expect.objectContaining({ method: 'PATCH' })),
    );
    const inbound = lastInboundPatch();
    expect(inbound.enabled).toBe(true);
    expect(inbound).toHaveProperty('defaultTriageOrgId');
    expect(inbound).toHaveProperty('autoresponderEnabled');
    expect(inbound).toHaveProperty('unknownSenderMode');
    expect(inbound).toHaveProperty('autoresponseSubject');
    expect(inbound).toHaveProperty('autoresponseBody');
    expect(inbound).not.toHaveProperty('address'); // derived address is NOT re-sent as an override
  });

  it('re-sends a self-hosted address override on save so the merge does not destroy it (blocker #1)', async () => {
    routeFetch({ ...CFG, address: 'support@tickets.acme.com', addressOverride: 'support@tickets.acme.com' });
    render(<InboundEmailCard />);
    await screen.findByTestId('inbound-email-card');
    fireEvent.click(screen.getByTestId('inbound-autoresponder-toggle'));
    await waitFor(() =>
      expect(fetchWithAuth).toHaveBeenCalledWith('/orgs/partners/me', expect.objectContaining({ method: 'PATCH' })),
    );
    expect(lastInboundPatch().address).toBe('support@tickets.acme.com');
  });

  it('replaces the auto-reply editor with a link to email templates', async () => {
    routeFetch();
    render(<InboundEmailCard />);
    await screen.findByTestId('inbound-email-card');
    expect(screen.queryByTestId('inbound-autoreply-subject')).toBeNull();
    expect(screen.queryByTestId('inbound-autoreply-body')).toBeNull();
    expect(screen.queryByTestId('inbound-autoreply-editor')).toBeNull();
    fireEvent.click(screen.getByTestId('inbound-edit-email-templates'));
    expect(navigateTo).toHaveBeenCalledWith('/settings/partner#email-templates');
  });

  it('keeps the email-templates link when the autoresponder is disabled', async () => {
    routeFetch({ ...CFG, autoresponderEnabled: false });
    render(<InboundEmailCard />);
    await screen.findByTestId('inbound-email-card');
    expect(screen.queryByTestId('inbound-autoreply-body')).toBeNull();
    expect(screen.getByTestId('inbound-edit-email-templates')).toBeTruthy();
  });

  it('shows the unconfigured-domain hint when domainConfigured is false', async () => {
    routeFetch({ ...CFG, address: '', domainConfigured: false });
    render(<InboundEmailCard />);
    expect(await screen.findByTestId('inbound-address-unconfigured')).toBeTruthy();
  });

  // #3599: "Contact your administrator" is a dead end on self-host, where the
  // reader IS the administrator. Name the variable and link the setup docs.
  it('names TICKETS_INBOUND_DOMAIN and links the docs when the instance is self-hosted', async () => {
    routeFetch({ ...CFG, address: '', domainConfigured: false, isHosted: false });
    render(<InboundEmailCard />);
    const hint = await screen.findByTestId('inbound-address-unconfigured');
    expect(hint.textContent).toContain('TICKETS_INBOUND_DOMAIN');
    expect(hint.textContent).toContain('Microsoft 365');
    const link = screen.getByTestId('inbound-address-unconfigured-docs') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe(
      'https://docs.breezermm.com/deploy/environment/#inbound-email-to-ticket-mailgun',
    );
    expect(link.getAttribute('rel')).toContain('noopener');
  });

  // #3598: an operator running ONLY the M365 mailbox path needs no inbound
  // domain — the amber "isn't configured" error told them their working setup
  // was broken. Only the native address is missing; say that instead.
  it.each([undefined, false] as const)(
    'suppresses the unconfigured error when a mailbox is connected (isHosted=%s)',
    async (isHosted) => {
      routeFetch({ ...CFG, enabled: true, address: '', domainConfigured: false, connectedMailboxCount: 1, isHosted });
      render(<InboundEmailCard />);
      const hint = await screen.findByTestId('inbound-address-via-mailbox');
      expect(hint.textContent).toContain('your connected mailbox');
      expect(screen.queryByTestId('inbound-address-unconfigured')).toBeNull();
      expect(screen.queryByTestId('inbound-address-unconfigured-docs')).toBeNull();
    },
  );

  it('still shows the unconfigured error when no mailbox is connected', async () => {
    routeFetch({ ...CFG, address: '', domainConfigured: false, connectedMailboxCount: 0 });
    render(<InboundEmailCard />);
    expect(await screen.findByTestId('inbound-address-unconfigured')).toBeTruthy();
    expect(screen.queryByTestId('inbound-address-via-mailbox')).toBeNull();
  });

  // A connected mailbox must not hide the native address editor — both paths
  // can run at once, and the local part is still editable.
  it('keeps the native address editor when the domain IS configured and a mailbox is connected', async () => {
    routeFetch({ ...CFG, connectedMailboxCount: 1 });
    render(<InboundEmailCard />);
    expect(await screen.findByTestId('inbound-localpart')).toBeTruthy();
    expect(screen.queryByTestId('inbound-address-via-mailbox')).toBeNull();
    expect(screen.queryByTestId('inbound-address-unconfigured')).toBeNull();
  });

  it.each([true, undefined])(
    'keeps the generic "contact your administrator" copy when isHosted is %s',
    async (isHosted) => {
      routeFetch({ ...CFG, address: '', domainConfigured: false, isHosted });
      render(<InboundEmailCard />);
      const hint = await screen.findByTestId('inbound-address-unconfigured');
      expect(hint.textContent).not.toContain('TICKETS_INBOUND_DOMAIN');
      expect(screen.queryByTestId('inbound-address-unconfigured-docs')).toBeNull();
    },
  );
});

describe('InboundEmailCard: changing the address', () => {
  async function askToChange(cfg: Partial<CfgShape>, value: string) {
    const nativeConfirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    fetchWithAuth.mockReset().mockImplementation(async (url: string) =>
      jsonRes(url === '/ticket-config' ? { data: { inbound: { ...CFG, ...cfg } } } : { data: [] }));
    render(<InboundEmailCard />);
    fireEvent.change(await screen.findByTestId('inbound-localpart'), { target: { value } });
    fireEvent.click(screen.getByTestId('inbound-localpart-save'));
    const dialog = await screen.findByTestId('inbound-address-dialog');
    expect(nativeConfirm).not.toHaveBeenCalled();
    return dialog;
  }
  const patches = () => fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'PATCH');

  it('says that a chosen address stops working, and which one never does', async () => {
    const dialog = await askToChange({ inboundLocalPart: 'help', address: 'help@tickets.example.com' }, 'support');
    expect(dialog).toHaveTextContent('Mail to help@tickets.example.com stops reaching you');
    expect(dialog).toHaveTextContent('acme@tickets.example.com always keeps working');
    expect(dialog).not.toHaveTextContent('will still reach you');
    expect(patches()).toHaveLength(0);
    fireEvent.click(screen.getByTestId('inbound-address-confirm'));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(JSON.parse(patches()[0]![1].body)).toEqual({ inboundLocalPart: 'support' });
  });

  it.each([
    ['the first change', { inboundLocalPart: null }],
    ['the original address chosen by hand', { inboundLocalPart: 'acme' }],
  ])('promises that the current address keeps working for %s', async (_name, cfg) => {
    const dialog = await askToChange(cfg, 'support');
    expect(dialog).toHaveTextContent('acme@tickets.example.com will still reach you');
    expect(dialog).not.toHaveTextContent('stops');
  });

  it('changes nothing when the question is cancelled', async () => {
    await askToChange({}, 'support');
    fireEvent.click(screen.getByText('Cancel'));
    expect(patches()).toHaveLength(0);
  });
});

describe('InboundEmailCard: copying the address', () => {
  afterEach(() => vi.unstubAllGlobals());
  const copy = async (clipboard: unknown) => {
    vi.mocked(showToast).mockClear();
    vi.stubGlobal('navigator', { ...navigator, clipboard });
    routeFetch();
    render(<InboundEmailCard />);
    fireEvent.click(await screen.findByTestId('inbound-address-copy'));
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    return vi.mocked(showToast).mock.calls[0][0];
  };

  it('says that the address was copied once it was', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    expect(await copy({ writeText })).toEqual({ type: 'success', message: 'Inbound address copied' });
    expect(writeText).toHaveBeenCalledWith('acme@tickets.example.com');
  });

  it.each([
    ['the browser refuses', { writeText: () => Promise.reject(new Error('NotAllowedError')) }],
    ['the page has no clipboard', undefined],
  ])('says that nothing was copied when %s', async (_, clipboard) => {
    expect(await copy(clipboard)).toEqual({ type: 'error', message: 'The address was not copied. Select it and copy it yourself.' });
  });
});

describe('InboundEmailCard: leaving the page', () => {
  it('asks while the typed address is not saved, not once it is put back or saved', async () => {
    routeFetch();
    render(<PageWithGuard><InboundEmailCard /></PageWithGuard>);
    const localPart = await screen.findByTestId('inbound-localpart');
    expect(asksBeforeLeaving()).toBe(false);
    fireEvent.change(localPart, { target: { value: 'help' } });
    expect(asksBeforeLeaving()).toBe(true);
    fireEvent.change(localPart, { target: { value: 'acme' } });
    expect(asksBeforeLeaving()).toBe(false);
  });
});

describe('InboundEmailCard: unknown senders', () => {
  const patches = () => fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'PATCH');
  const radio = (mode: string) => screen.getByTestId(`inbound-unknown-${mode}`);
  const save = () => screen.getByRole('button', { name: 'Save: Unknown senders' });
  const open = async (cfg: CfgShape = { ...CFG, defaultTriageOrgId: 'o-1' }) => {
    routeFetch(cfg);
    render(<PageWithGuard><InboundEmailCard /></PageWithGuard>);
    await screen.findByTestId('inbound-email-card');
  };

  it('looking through the choices sends nothing; Save sends the last one, once', async () => {
    await open();
    expect(save()).toHaveAttribute('aria-disabled', 'true');
    for (const mode of ['triage', 'drop']) fireEvent.click(radio(mode));
    expect(radio('drop')).toBeChecked();
    expect(patches()).toHaveLength(0);
    expect(asksBeforeLeaving()).toBe(true);

    save().focus();
    fireEvent.click(save());
    fireEvent.click(save());
    await waitFor(() => expect(save()).toHaveAttribute('aria-disabled', 'true'));
    await waitFor(() => expect(asksBeforeLeaving()).toBe(false));
    expect(patches()).toHaveLength(1);
    expect(lastInboundPatch().unknownSenderMode).toBe('drop');
    expect(save()).toHaveFocus();
  });

  it('Discard brings the saved choice back', async () => {
    await open();
    fireEvent.click(radio('drop'));
    fireEvent.click(screen.getByRole('button', { name: 'Discard: Unknown senders' }));
    expect(radio('quarantine')).toBeChecked();
    expect(asksBeforeLeaving()).toBe(false);
    expect(patches()).toHaveLength(0);
  });

  it('another setting that saves itself neither sends the choice nor drops it', async () => {
    await open();
    fireEvent.click(radio('drop'));
    fireEvent.click(screen.getByTestId('inbound-drop-unverified-toggle'));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(lastInboundPatch().unknownSenderMode).toBe('quarantine');
    await waitFor(() => expect(radio('drop')).not.toHaveAttribute('aria-disabled'));
    expect(radio('drop')).toBeChecked();
  });

  it('a choice whose save failed stays, to send again', async () => {
    await open();
    const answer = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string, init?: { method?: string }) =>
      (init?.method === 'PATCH' ? Promise.reject(new TypeError('Failed to fetch')) : answer(url, init)));
    fireEvent.click(radio('drop'));
    fireEvent.click(save());
    await waitFor(() => expect(patches()).toHaveLength(1));
    await waitFor(() => expect(save()).not.toHaveAttribute('aria-disabled', 'true'));
    expect(radio('drop')).toBeChecked();
  });

  it('"Route to triage" that is not saved goes with the triage organization', async () => {
    await open();
    fireEvent.click(radio('triage'));
    fireEvent.change(screen.getByTestId('inbound-triage-org'), { target: { value: '' } });
    await waitFor(() => expect(radio('quarantine')).toBeChecked());
    expect(save()).toHaveAttribute('aria-disabled', 'true');
    // Nor does it come back with the next one.
    await waitFor(() => expect(screen.getByTestId('inbound-triage-org')).not.toHaveAttribute('aria-disabled'));
    fireEvent.change(screen.getByTestId('inbound-triage-org'), { target: { value: 'o-1' } });
    await waitFor(() => expect(radio('triage')).toBeEnabled());
    expect(radio('quarantine')).toBeChecked();
  });
});

describe('while a setting saves itself', () => {
  const settle = async (answer: Response) => {
    let finish!: (value: Response) => void;
    routeFetch({ ...CFG, defaultTriageOrgId: 'o-1' });
    const read = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string, init?: { method?: string }) =>
      (init?.method === 'PATCH' ? new Promise<Response>((resolve) => { finish = resolve; }) : read(url, init)));
    render(<InboundEmailCard />);
    await screen.findByTestId('inbound-email-card');
    return () => finish(answer);
  };
  const patches = () => fetchWithAuth.mock.calls.filter((call) => (call[1] as { method?: string } | undefined)?.method === 'PATCH');
  const change = (testId: string) => {
    const control = screen.getByTestId(testId);
    if (control instanceof HTMLSelectElement) fireEvent.change(control, { target: { value: '' } });
    else fireEvent.click(control);
  };

  it.each(['inbound-enabled-toggle', 'inbound-triage-org', 'inbound-drop-unverified-toggle', 'inbound-staff-forward-toggle', 'inbound-autoresponder-toggle'])(
    '%s keeps the focus, and a second change waits', async (testId) => {
      const finish = await settle(jsonRes({}));
      const control = screen.getByTestId(testId);
      control.focus();
      change(testId);
      await waitFor(() => expect(control).toHaveAttribute('aria-disabled', 'true'));
      expect(control).toBeEnabled();
      expect(control).toHaveFocus();

      for (const other of ['inbound-enabled-toggle', 'inbound-drop-unverified-toggle', 'inbound-unknown-drop']) fireEvent.click(screen.getByTestId(other));
      expect(patches()).toHaveLength(1);
      expect(screen.getByTestId('inbound-unknown-quarantine')).toBeChecked();

      finish();
      await waitFor(() => expect(control).not.toHaveAttribute('aria-disabled'));
      expect(control).toHaveFocus();
      expect(patches()).toHaveLength(1);
    });

  it('Save of the address keeps the focus, also once nothing is left to save', async () => {
    const finish = await settle(jsonRes({}));
    const save = screen.getByTestId('inbound-localpart-save');
    expect(save).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(save);
    expect(screen.queryByTestId('inbound-address-dialog')).toBeNull();

    fireEvent.change(screen.getByTestId('inbound-localpart'), { target: { value: 'help' } });
    save.focus();
    fireEvent.click(save);
    fireEvent.click(await screen.findByTestId('inbound-address-confirm'));
    await waitFor(() => expect(patches()).toHaveLength(1));
    await waitFor(() => expect(save).toHaveFocus());
    finish();
    await waitFor(() => expect(save).toHaveAttribute('aria-disabled', 'true'));
    expect(save).toHaveFocus();
  });
});
