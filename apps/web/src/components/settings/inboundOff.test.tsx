import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const { fetchWithAuth, showToast, account } = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  showToast: vi.fn(),
  account: { canManagePartnerWide: true, actions: new Set<string>() },
}));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: account }),
}));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => account.actions.has(`${r}:${a}`) }),
}));
vi.mock('../../lib/authScope', () => ({
  loginPathWithNext: () => '/login',
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: 'p-1' } }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast }));
vi.mock('./CustomerDomainsCard', () => ({ CustomerDomainsCard: () => null }));

import InboundEmailCard from './InboundEmailCard';
import M365MailboxCard from './M365MailboxCard';
import GmailMailboxCard from './GmailMailboxCard';
import { forgetInboundSwitch } from './inboundEmailConfig';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const CFG = {
  enabled: false, address: 'acme@tickets.example.com', inboundLocalPart: null, addressOverride: null,
  defaultTriageOrgId: null, autoresponderEnabled: true, unknownSenderMode: 'quarantine', dropUnverifiedSenders: false,
  autoresponseSubject: null, autoresponseBody: null, fullMessageReply: false, slug: 'acme', domainConfigured: true,
  connectedMailboxCount: 2,
};
const row = { displayName: null, lastPolledAt: null, lastMessageAt: null, status: 'connected' };
const M365 = { ...row, id: 'm1', provider: 'm365', mailboxAddress: 'support@example.com' };
const GMAIL = { ...row, id: 'g1', provider: 'gmail', orgId: 'o-1', orgName: 'Acme', mailboxAddress: 'help@example.com' };

let cfg: Record<string, unknown>;
let connections: () => Promise<Response>;
let save: () => Promise<Response>;
const saves = () =>
  fetchWithAuth.mock.calls
    .filter(([url]) => url === '/orgs/partners/me')
    .map(([, init]) => JSON.parse((init as { body: string }).body).settings.ticketing.inbound);

beforeEach(() => {
  vi.clearAllMocks();
  forgetInboundSwitch();
  account.canManagePartnerWide = true;
  account.actions = new Set(['organizations:write', 'ticket_mailbox:read', 'ticket_mailbox:admin']);
  cfg = { ...CFG };
  connections = async () => json({ connections: [M365, GMAIL] });
  save = async () => json({ id: 'p-1' });
  fetchWithAuth.mockImplementation(async (url: string, init?: { body?: string }) => {
    if (url === '/ticket-config') return json({ data: { inbound: cfg } });
    if (url === '/tickets/mailbox/connections') return connections();
    if (url === '/orgs/partners/me') {
      const answer = await save();
      if (answer.ok && init?.body) cfg = { ...cfg, ...JSON.parse(init.body).settings?.ticketing?.inbound };
      return answer;
    }
    return json({ data: [], pagination: { total: 0, page: 1, limit: 100 } });
  });
});

const page = () => render(<><InboundEmailCard /><M365MailboxCard /><GmailMailboxCard /></>);
const inAddress = async () => within(await screen.findByTestId('inbound-address-section'));
const turnOn = { name: 'Turn on email-to-ticket' };

describe('email-to-ticket is off', () => {
  it('says so at the address and on each connected mailbox, and the address can still be copied', async () => {
    page();
    expect((await inAddress()).getByTestId('inbound-off')).toHaveTextContent(
      'Email-to-ticket is off. Mail to this address does not become a ticket, and turning it on later does not bring it back.',
    );
    const m365 = within(await screen.findByTestId('m365-connection'));
    expect(m365.getByTestId('inbound-off')).toHaveTextContent('marked as read');
    const gmail = within(await screen.findByTestId('gmail-connection'));
    expect(gmail.getByTestId('inbound-off')).not.toHaveTextContent('marked as read');
    expect(screen.getAllByRole('button', turnOn)).toHaveLength(3);
    expect(screen.getByTestId('inbound-address-copy')).toBeEnabled();
  });

  it('says nothing while it is on', async () => {
    cfg.enabled = true;
    page();
    await screen.findByTestId('m365-connection');
    await screen.findByTestId('gmail-connection');
    await inAddress();
    expect(screen.queryByTestId('inbound-off')).toBeNull();
  });

  it('says nothing on a mailbox while the setting could not be read', async () => {
    const route = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string, init?: never) =>
      url === '/ticket-config' ? json({ error: 'no' }, 403) : route(url, init));
    page();
    await screen.findByTestId('m365-connection');
    await screen.findByTestId('inbound-email-error');
    expect(screen.queryByTestId('inbound-off')).toBeNull();
  });

  it('says nothing on a mailbox that is not connected', async () => {
    connections = async () => json({ connections: [{ ...M365, status: 'reauth_required' }, { ...GMAIL, status: 'error' }] });
    page();
    await screen.findByTestId('gmail-connection');
    await inAddress();
    expect(screen.getAllByTestId('inbound-off')).toHaveLength(1);
  });

  it('a person who may not change it gets no button, but the way to go on', async () => {
    account.actions.delete('organizations:write');
    page();
    await screen.findByTestId('m365-connection');
    const note = (await inAddress()).getByTestId('inbound-off');
    expect(note).toHaveTextContent('Ask somebody who may change these settings to turn it on.');
    expect(screen.queryByRole('button', turnOn)).toBeNull();
  });

  it('turning it on at a mailbox saves the whole setting, and every warning and the switch follow', async () => {
    cfg.defaultTriageOrgId = 'o-9';
    page();
    const mailbox = await screen.findByTestId('gmail-connection');
    await inAddress();
    const button = await within(mailbox).findByRole('button', turnOn);
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByTestId('inbound-off')).toBeNull());
    expect(saves()).toEqual([expect.objectContaining({ enabled: true, defaultTriageOrgId: 'o-9', unknownSenderMode: 'quarantine' })]);
    expect(screen.getByTestId('inbound-enabled-toggle')).toBeChecked();
    expect(document.activeElement).toBe(mailbox);

    // A later save in the card above does not turn it off again.
    fireEvent.click(screen.getByTestId('inbound-autoresponder-toggle'));
    await waitFor(() => expect(saves()).toHaveLength(2));
    expect(saves()[1]).toMatchObject({ enabled: true, autoresponderEnabled: false });
  });

  it('a second click, here or at another warning, saves once', async () => {
    let answer!: (r: Response) => void;
    save = () => new Promise((resolve) => { answer = resolve; });
    page();
    await screen.findByTestId('gmail-connection');
    await screen.findByTestId('m365-connection');
    await inAddress();
    for (const button of screen.getAllByRole('button', turnOn)) { fireEvent.click(button); fireEvent.click(button); }
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(screen.getByTestId('inbound-autoresponder-toggle')).toHaveAttribute('aria-disabled', 'true');
    for (const button of screen.getAllByTestId('inbound-off-turn-on')) expect(button).toHaveAttribute('aria-disabled', 'true');
    await act(async () => answer(json({ id: 'p-1' })));
    await waitFor(() => expect(screen.queryByTestId('inbound-off')).toBeNull());
    expect(saves()).toHaveLength(1);
  });

  it('a refused save leaves the warning, with the button to press again', async () => {
    save = async () => json({ error: 'no' }, 500);
    page();
    const button = await within(await screen.findByTestId('m365-connection')).findByRole('button', turnOn);
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    await waitFor(() => expect(button).not.toHaveAttribute('aria-disabled', 'true'));
    expect(document.activeElement).toBe(button);
    expect(screen.getByTestId('inbound-enabled-toggle')).not.toBeChecked();
  });

  it.each([
    ['DEFAULT_ASSIGNEE_NOT_ASSIGNABLE', "That user can't be the default assignee. Pick an active member of your team who has ticket access."],
    ['ORG_NOT_ACCESSIBLE', 'That organization is not available under your partner.'],
  ])('a save refused with %s says the same at the warning and at the switch', async (code, message) => {
    save = async () => json({ error: 'raw text of the server', code }, 400);
    page();
    const button = await within(await screen.findByTestId('m365-connection')).findByRole('button', turnOn);
    for (const control of [button, screen.getByTestId('inbound-enabled-toggle')]) {
      showToast.mockClear();
      fireEvent.click(control);
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message })));
      await waitFor(() => expect(screen.getByTestId('inbound-enabled-toggle')).toBeEnabled());
    }
  });

  it('the switch itself takes the warnings away and brings them back', async () => {
    page();
    await screen.findByTestId('m365-connection');
    await inAddress();
    fireEvent.click(screen.getByTestId('inbound-enabled-toggle'));
    await waitFor(() => expect(screen.queryByTestId('inbound-off')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('inbound-enabled-toggle')).toBeEnabled());
    fireEvent.click(screen.getByTestId('inbound-enabled-toggle'));
    await waitFor(() => expect(screen.getAllByTestId('inbound-off').length).toBeGreaterThan(1));
  });
});

describe('no address of its own, but a connected mailbox', () => {
  const noDomain = { address: '', domainConfigured: false, enabled: true };
  it.each([
    ['a Microsoft 365 mailbox', [M365], 'your connected Microsoft 365 mailbox', 'Google'],
    ['a Google mailbox', [GMAIL], 'your connected Google Workspace mailbox', 'Microsoft'],
    ['both', [M365, GMAIL], 'your connected Microsoft 365 and Google Workspace mailboxes', '—'],
  ])('%s is named', async (_name, list, words, other) => {
    Object.assign(cfg, noDomain);
    connections = async () => json({ connections: list });
    render(<InboundEmailCard />);
    await waitFor(() => expect(screen.getByTestId('inbound-address-via-mailbox')).toHaveTextContent(words));
    if (other !== '—') expect(screen.getByTestId('inbound-address-via-mailbox')).not.toHaveTextContent(other);
  });

  it('a list that could not be read names no kind', async () => {
    Object.assign(cfg, noDomain);
    connections = async () => json({ error: 'no' }, 403);
    render(<InboundEmailCard />);
    const text = await screen.findByTestId('inbound-address-via-mailbox');
    await act(async () => {});
    expect(text).toHaveTextContent('your connected mailbox');
    expect(text).not.toHaveTextContent(/Microsoft|Google/);
  });

  it('while it is off no mail arrives: the warning stands in place of that sentence', async () => {
    Object.assign(cfg, noDomain, { enabled: false });
    render(<InboundEmailCard />);
    expect(await screen.findByTestId('inbound-off')).toHaveTextContent('Mail from your connected mailboxes does not become a ticket');
    expect(screen.queryByTestId('inbound-address-via-mailbox')).toBeNull();
  });
});
