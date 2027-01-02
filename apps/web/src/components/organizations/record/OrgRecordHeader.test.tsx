import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@/lib/i18n';

const granted = vi.hoisted(() => new Set<string>());
const flags = vi.hoisted(() => ({ ENABLE_ENDPOINT_MESSAGING: true }));
vi.mock('@/lib/featureFlags', async (orig) => ({
  ...(await orig<typeof import('@/lib/featureFlags')>()),
  get ENABLE_ENDPOINT_MESSAGING() { return flags.ENABLE_ENDPOINT_MESSAGING; },
}));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => granted.has(`${r}:${a}`) }),
}));
// The real button self-gates on the Wisp flag + grant (its own suite covers that).
vi.mock('@/components/wisp/WispTalkButton', () => ({
  default: ({ kind, id, orgId, label }: { kind: string; id: string; orgId: string | null; label: string }) => (
    <div data-testid="wisp-talk-button-mock" data-kind={kind} data-id={id} data-org={orgId ?? ''} data-label={label} />
  ),
}));
import { useTranslation } from 'react-i18next';
import { RecordHeader } from '@/components/shared/record';
import { usePermissions } from '@/lib/permissions';
import { orgHeader, type OrgHeaderOptions } from './OrgRecordHeader';
import { installAstroClientRouterStandIn } from '../../../__tests__/astroClientRouterStandIn';
import type { OrgRecordOrg, OrgSummary } from './orgRecordFetch';

/** The organization's header as the record page draws it. */
function OrgRecordHeader({ org, ...options }: { org: OrgRecordOrg } & Omit<OrgHeaderOptions, 'can'>) {
  const { t } = useTranslation('organizations');
  const { can } = usePermissions();
  return (
    <RecordHeader kind="org" id={org.id} record={org} spec={orgHeader(t, org, { ...options, can })} can={can} testId="org-record" />
  );
}

const ORG: OrgRecordOrg = {
  id: 'org-1',
  name: 'Acme Dental',
  status: 'active',
  type: 'customer',
  createdAt: '2026-01-05T00:00:00.000Z',
};

const SUMMARY: OrgSummary = {
  orgId: 'org-1',
  sites: { count: 3 },
  contacts: { count: 2, primary: { id: 'c1', name: 'Dana Reed', email: 'dana@acme.test', phone: null } },
  lastActivityAt: null,
};

function renderHeader(props: Partial<React.ComponentProps<typeof OrgRecordHeader>> = {}) {
  return render(
    <OrgRecordHeader
      org={ORG}
      summary={SUMMARY}
      archived={false}
      mismatchedScopeOrgName={null}
      onWorkHere={vi.fn()}
      onArchive={vi.fn()}
      onMerge={vi.fn()}
      {...props}
    />,
  );
}

// What a Partner Viewer lacks; the tests of a reader take it away again.
beforeEach(() => {
  granted.clear();
  granted.add('organizations:write');
  granted.add('invoices:write');
});

describe('OrgRecordHeader for a person who may not change organizations', () => {
  const NO_CONTACT: OrgSummary = { ...SUMMARY, contacts: { count: 0, primary: null } };
  const SITE_CONTACT: OrgSummary = {
    ...SUMMARY,
    contacts: { count: 1, primary: null, sitePrimaries: [{ id: 'a', name: 'Sam Site', email: null, phone: null, siteId: 's-a', siteName: 'HQ' }] },
  };

  it.each([['nothing', []], ['organizations:read', ['organizations:read']]] as const)('has neither Archive nor Merge with %s', (_, grants) => {
    granted.clear();
    grants.forEach((grant) => granted.add(grant));
    renderHeader();
    expect(screen.queryByTestId('org-record-more')).toBeNull();
    expect(screen.queryByTestId('org-record-archive')).toBeNull();
    expect(screen.queryByTestId('org-record-merge')).toBeNull();
    // What leads to something to read stays.
    expect(screen.getByTestId('org-record-settings')).toBeInTheDocument();
    expect(screen.getByTestId('org-record-work-here')).toBeInTheDocument();
  });

  it('both are there with organizations:write', async () => {
    renderHeader();
    await userEvent.click(screen.getByTestId('org-record-more'));
    expect(screen.getByTestId('org-record-archive')).toBeInTheDocument();
    expect(screen.getByTestId('org-record-merge')).toBeInTheDocument();
  });

  it('states that a contact and a billing address are missing, without a link to add them', () => {
    granted.clear();
    renderHeader({ summary: NO_CONTACT });
    expect(screen.getByTestId('org-record-no-primary-contact').textContent).toBe('No primary contact');
    expect(screen.getByTestId('org-record-no-billing-address').textContent).toBe('No billing address');
    expect(screen.queryByTestId('org-record-primary-contact-link')).toBeNull();
    expect(screen.queryByTestId('org-record-billing-address-link')).toBeNull();
  });

  // The form behind the link and its route ask for invoices:write, whatever else the person may change.
  it.each([
    ['invoices:write', true],
    ['organizations:write', false],
  ])('the link to add a billing address, with organizations:read and %s: %s', (grant, offered) => {
    granted.clear();
    granted.add('organizations:read');
    granted.add(grant);
    renderHeader();
    expect(screen.getByTestId('org-record-no-billing-address')).toBeInTheDocument();
    expect(screen.queryByTestId('org-record-billing-address-link') !== null).toBe(offered);
  });

  it('shows the contact of a site, without a link to set one for the organization', () => {
    granted.clear();
    renderHeader({ summary: SITE_CONTACT });
    expect(screen.getByTestId('org-record-site-primary-contact')).toHaveTextContent('Sam Site');
    expect(screen.queryByTestId('org-record-primary-contact-link')).toBeNull();
  });
});

describe('OrgRecordHeader', () => {
  it('always states the status, including "active" (unlike the exception-only list pill)', () => {
    renderHeader();
    expect(screen.getByTestId('org-record-status').textContent).toBe('Active');
  });

  it('mounts the Talk-to-Wisp button with the organization as its own org (W08 Task 10)', () => {
    renderHeader();
    const button = screen.getByTestId('wisp-talk-button-mock');
    expect(button.getAttribute('data-label')?.trim()).toBeTruthy();
    expect(button).toHaveAttribute('data-kind', 'organization');
    expect(button).toHaveAttribute('data-id', 'org-1');
    expect(button).toHaveAttribute('data-org', 'org-1');
  });

  it('renders a status the client does not know about rather than an empty pill', () => {
    // A newly added server-side status must not blank the pill — the operator
    // seeing a raw token still learns more than seeing nothing.
    renderHeader({ org: { ...ORG, status: 'quarantined' } });
    expect(screen.getByTestId('org-record-status').textContent).toBe('quarantined');
  });

  it('shows the primary contact when the summary carries one', () => {
    renderHeader();
    const contact = screen.getByTestId('org-record-primary-contact');
    expect(contact.textContent).toContain('Dana Reed');
    expect(screen.getByRole('link', { name: /dana@acme.test/ }).getAttribute('href')).toBe('mailto:dana@acme.test');
  });

  it('the name of the primary contact and the number of sites open their tabs', () => {
    renderHeader();
    expect(screen.getByRole('link', { name: 'Dana Reed' })).toHaveAttribute('href', '#contacts');
    expect(screen.getByRole('link', { name: '3 sites' })).toHaveAttribute('href', '#sites');
  });

  it('the name of a site contact opens the contacts, and a contact without a name leaves no empty link', () => {
    const at = (name: string) => ({
      ...SUMMARY,
      contacts: { count: 1, primary: null, sitePrimaries: [{ id: 'a', name, email: null, phone: null, siteId: 's-a', siteName: 'HQ' }] },
    });
    const { unmount } = renderHeader({ summary: at('Sam Site') });
    expect(screen.getByRole('link', { name: 'Sam Site' })).toHaveAttribute('href', '#contacts');
    unmount();
    renderHeader({ summary: { ...SUMMARY, contacts: { count: 1, primary: { id: 'c1', name: '', email: 'ops@acme.test', phone: null } } } });
    expect(within(screen.getByTestId('org-record-primary-contact')).getAllByRole('link')).toHaveLength(1);
  });

  it.each(['customer', 'internal'] as const)('names the day the record was added for a %s organization, not since when it is a customer', (type) => {
    renderHeader({ org: { ...ORG, type } });
    expect(screen.getByText(/^Added on /)).toBeInTheDocument();
    expect(screen.queryByText(/Customer since/)).toBeNull();
  });

  it('says so explicitly when a loaded summary has no primary contact, with a way to add one', () => {
    renderHeader({ summary: { ...SUMMARY, contacts: { count: 0, primary: null } } });
    expect(screen.queryByTestId('org-record-primary-contact')).toBeNull();
    // #9024: symmetric with "No billing address · Add in Billing settings".
    const empty = screen.getByTestId('org-record-no-primary-contact');
    expect(empty.textContent).toBe('No primary contact · Add contact');
    expect(screen.getByTestId('org-record-primary-contact-link').getAttribute('href')).toBe('#contacts');
  });

  it('shows the site-level primary instead of "No primary contact" (#9317)', () => {
    const sp = (id: string, name: string, siteName: string) => ({
      id, name, email: `${id}@acme.test`, phone: null, siteId: `s-${id}`, siteName,
    });
    renderHeader({
      summary: { ...SUMMARY, contacts: { count: 2, primary: null, sitePrimaries: [sp('a', 'Sam Site', 'HQ'), sp('b', 'Pat Branch', 'Annex')] } },
    });
    const el = screen.getByTestId('org-record-site-primary-contact');
    expect(el.textContent).toContain('Sam Site');
    expect(el.textContent).toContain('HQ');
    expect(el.textContent).toContain('+1 more');
    expect(el.textContent).toContain('No primary contact for the organization');
    expect(screen.queryByText('No primary contact')).toBeNull();
    expect(screen.queryByTestId('org-record-no-primary-contact')).toBeNull();
    expect(screen.getByTestId('org-record-primary-contact-link').getAttribute('href')).toBe('#contacts');
  });

  it('single site primary: phone link, no "+N more", and the org primary wins when both exist (#9317)', () => {
    const one = { id: 'a', name: 'Sam Site', email: 'sam@acme.test', phone: '555-0100', siteId: 's-a', siteName: 'HQ' };
    renderHeader({ summary: { ...SUMMARY, contacts: { count: 1, primary: null, sitePrimaries: [one] } } });
    const el = screen.getByTestId('org-record-site-primary-contact');
    expect(el.textContent).not.toContain('more');
    expect(screen.getByRole('link', { name: /555-0100/ }).getAttribute('href')).toBe('tel:555-0100');
    expect(screen.getByRole('link', { name: /sam@acme.test/ }).getAttribute('href')).toBe('mailto:sam@acme.test');
  });

  it('org primary takes precedence over site primaries; empty sitePrimaries falls back to the empty state (#9317)', () => {
    const one = { id: 'a', name: 'Sam Site', email: null, phone: null, siteId: 's-a', siteName: 'HQ' };
    const { unmount } = renderHeader({
      summary: { ...SUMMARY, contacts: { count: 2, primary: SUMMARY.contacts!.primary, sitePrimaries: [one] } },
    });
    expect(screen.getByTestId('org-record-primary-contact')).toBeTruthy();
    expect(screen.queryByTestId('org-record-site-primary-contact')).toBeNull();
    unmount();
    renderHeader({ summary: { ...SUMMARY, contacts: { count: 0, primary: null, sitePrimaries: [] } } });
    expect(screen.getByTestId('org-record-no-primary-contact')).toBeTruthy();
    expect(screen.queryByTestId('org-record-site-primary-contact')).toBeNull();
  });

  it('stays quiet about contacts while the summary is still null', () => {
    renderHeader({ summary: null });
    expect(screen.queryByTestId('org-record-primary-contact')).toBeNull();
    expect(screen.queryByText('No primary contact')).toBeNull();
  });

  it('a summary that could not be read leaves the sites and the primary contact standing, without a claim', () => {
    renderHeader({ summary: null, summaryFailed: true });
    expect(screen.getByTestId('org-record-sites-failed')).toHaveTextContent('Sites: Could not be loaded');
    expect(screen.getByTestId('org-record-primary-contact-failed')).toHaveTextContent('Primary contact: Could not be loaded');
    expect(screen.queryByText('No primary contact')).toBeNull();
  });

  it('says nothing of it for an archived organization, which has no summary', () => {
    renderHeader({ summary: null, summaryFailed: true, archived: true });
    expect(screen.queryByText(/Could not be loaded/)).toBeNull();
  });

  it('renders the billing address on its own line under the contact line', () => {
    renderHeader({
      org: {
        ...ORG,
        billingAddressLine1: '1 Main St',
        billingAddressLine2: 'Suite 200',
        billingAddressCity: 'Springfield',
        billingAddressRegion: 'IL',
        billingAddressPostalCode: '62701',
        billingAddressCountry: 'US',
      },
    });
    expect(screen.getByTestId('org-record-billing-address').textContent).toContain(
      '1 Main St, Suite 200 · Springfield, IL 62701 · US',
    );
    expect(screen.queryByTestId('org-record-billing-address-link')).toBeNull();
  });

  it('drops the country when it matches the partner\'s own, and keeps it otherwise (#9024)', () => {
    const org = { ...ORG, billingAddressCity: 'Springfield', billingAddressRegion: 'IL', billingAddressCountry: 'US' };
    const { unmount } = renderHeader({ org, partnerCountry: 'US' });
    expect(screen.getByTestId('org-record-billing-address').textContent).toContain('Springfield, IL');
    expect(screen.getByTestId('org-record-billing-address').textContent).not.toContain('US');
    unmount();
    renderHeader({ org, partnerCountry: 'CA' });
    expect(screen.getByTestId('org-record-billing-address').textContent).toContain('Springfield, IL · US');
  });

  it('offers the billing settings tab when every address field is empty', () => {
    renderHeader();
    expect(screen.getByTestId('org-record-no-billing-address').textContent).toBe(
      'No billing address · Add in Billing settings',
    );
    expect(screen.getByTestId('org-record-billing-address-link').getAttribute('href')).toBe(
      '/settings/organizations/org-1#billing',
    );
  });

  it('renders a partial address rather than the empty state', () => {
    renderHeader({ org: { ...ORG, billingAddressCountry: 'US' } });
    expect(screen.getByTestId('org-record-billing-address').textContent).toContain('US');
    expect(screen.queryByText('No billing address')).toBeNull();
  });

  it('shows the address even while the summary is still null', () => {
    renderHeader({ summary: null, org: { ...ORG, billingAddressCity: 'Austin' } });
    expect(screen.getByTestId('org-record-billing-address')).toBeTruthy();
  });

  it('drops every write affordance when the org is archived', () => {
    renderHeader({ archived: true });
    expect(screen.queryByTestId('org-record-work-here')).toBeNull();
    expect(screen.queryByTestId('org-record-more')).toBeNull();
    // Settings stays: the archived org's settings page is itself read-only.
    expect(screen.getByTestId('org-record-settings')).toBeTruthy();
  });

  it('hides the overflow menu entirely when neither lifecycle action is offered', () => {
    renderHeader({ onArchive: undefined, onMerge: undefined });
    expect(screen.queryByTestId('org-record-more')).toBeNull();
  });

  it('offers only Archive when Merge is withheld (system-scope sessions)', async () => {
    const user = userEvent.setup();
    renderHeader({ onMerge: undefined });
    await user.click(screen.getByTestId('org-record-more'));
    expect(screen.getByTestId('org-record-archive')).toBeTruthy();
    expect(screen.queryByTestId('org-record-merge')).toBeNull();
  });

  it('states the mismatch as a visible line naming both orgs, and shows nothing when scopes agree', () => {
    const { unmount } = renderHeader({ mismatchedScopeOrgName: 'Beta Legal' });
    const line = screen.getByTestId('org-record-scope-chip');
    expect(line).toHaveClass('print:hidden'); // On paper there is no header to differ from.
    expect(line.textContent).toBe('Working in Beta Legal · this record is Acme Dental');
    // No tooltip-only meaning: the text is on the page, and the action it
    // explains points at it for screen readers.
    expect(line.getAttribute('title')).toBeNull();
    expect(screen.getByTestId('org-record-work-here').getAttribute('aria-describedby')).toBe(line.id);
    unmount();
    renderHeader({ mismatchedScopeOrgName: null });
    expect(screen.queryByTestId('org-record-scope-chip')).toBeNull();
  });

  // #9019: the filled button used to render identically whether or not the
  // working org already was this one.
  it('shows a quiet "Working here" state instead of the button when the working org is this one', () => {
    renderHeader({ workingHere: true });
    const pill = screen.getByTestId('org-record-working-here');
    expect(pill.textContent).toBe('Working here');
    expect(pill.tagName).not.toBe('BUTTON');
    expect(pill.getAttribute('aria-label')).toBe('Working in Acme Dental');
    expect(screen.queryByTestId('org-record-work-here')).toBeNull();
    expect(screen.queryByTestId('org-record-scope-chip')).toBeNull();
  });

  it('offers "Work in this organization" when the working org differs', async () => {
    const user = userEvent.setup();
    const onWorkHere = vi.fn();
    renderHeader({ workingHere: false, onWorkHere });
    expect(screen.queryByTestId('org-record-working-here')).toBeNull();
    await user.click(screen.getByTestId('org-record-work-here'));
    expect(onWorkHere).toHaveBeenCalledTimes(1);
  });

  it('gives every header action the same h-9 height', () => {
    granted.add('endpoint_messages:send').add('organizations:write');
    renderHeader({ onSendMessage: vi.fn() });
    for (const id of ['org-record-work-here', 'org-record-send-message', 'org-record-settings', 'org-record-more']) {
      expect(screen.getByTestId(id).className, id).toMatch(/\bh-9\b/);
    }
    granted.clear();
  });
});

describe('OrgRecordHeader - primary-contact links switch the tab (#9337)', () => {
  it.each([
    ['no primary at all', { contacts: { count: 0, primary: null } }],
    ['site-level primaries only', { contacts: { count: 1, primary: null, sitePrimaries: [{ id: 'a', name: 'Sam', email: null, phone: null, siteId: 's', siteName: 'HQ' }] } }],
  ])('%s: clicking fires hashchange to #contacts even with the Astro router claiming anchors', async (_n, patch) => {
    const router = installAstroClientRouterStandIn();
    window.location.hash = '';
    try {
      renderHeader({ summary: { ...SUMMARY, ...patch } as OrgSummary });
      const changed = new Promise<string>((resolve) => {
        window.addEventListener('hashchange', (e) => {
          if ((e as HashChangeEvent).newURL.endsWith('#contacts')) resolve('ok');
        }, { once: false });
      });
      await userEvent.click(screen.getByTestId('org-record-primary-contact-link'));
      expect(window.location.hash).toBe('#contacts');
      await expect(changed).resolves.toBe('ok');
    } finally {
      router.uninstall();
      window.location.hash = '';
    }
  });
});

describe('OrgRecordHeader - Send message is gated on endpoint_messages:send', () => {
  it('hides the button without the permission even when a handler is passed', () => {
    granted.clear();
    renderHeader({ onSendMessage: vi.fn() });
    expect(screen.queryByTestId('org-record-send-message')).toBeNull();
  });

  it('shows the button with the permission', () => {
    granted.clear();
    granted.add('endpoint_messages:send').add('organizations:write');
    renderHeader({ onSendMessage: vi.fn() });
    expect(screen.getByTestId('org-record-send-message')).toBeTruthy();
  });

  // #8968: the rollout flag cannot be switched on from any UI yet, so the
  // entry point stays hidden until the build enables endpoint messaging.
  it('hides the button when the build-time endpoint messaging flag is off', () => {
    flags.ENABLE_ENDPOINT_MESSAGING = false;
    try {
      granted.clear();
      granted.add('endpoint_messages:send').add('organizations:write');
      renderHeader({ onSendMessage: vi.fn() });
      expect(screen.queryByTestId('org-record-send-message')).toBeNull();
    } finally {
      flags.ENABLE_ENDPOINT_MESSAGING = true;
    }
  });

  describe('More menu keyboard handling (#9021)', () => {
    it('ArrowDown on the trigger opens the menu and focuses the first item', async () => {
      const user = userEvent.setup();
      renderHeader();
      screen.getByTestId('org-record-more').focus();
      await user.keyboard('{ArrowDown}');
      expect(screen.getByTestId('org-record-archive')).toHaveFocus();
    });

    it('click-open moves focus into the menu, arrows wrap, Home/End jump', async () => {
      const user = userEvent.setup();
      renderHeader();
      await user.click(screen.getByTestId('org-record-more'));
      expect(screen.getByTestId('org-record-archive')).toHaveFocus();
      await user.keyboard('{ArrowDown}');
      expect(screen.getByTestId('org-record-merge')).toHaveFocus();
      await user.keyboard('{ArrowDown}');
      expect(screen.getByTestId('org-record-archive')).toHaveFocus();
      await user.keyboard('{ArrowUp}');
      expect(screen.getByTestId('org-record-merge')).toHaveFocus();
      await user.keyboard('{Home}');
      expect(screen.getByTestId('org-record-archive')).toHaveFocus();
      await user.keyboard('{End}');
      expect(screen.getByTestId('org-record-merge')).toHaveFocus();
    });

    it('Escape closes the menu and returns focus to the trigger', async () => {
      const user = userEvent.setup();
      renderHeader();
      await user.click(screen.getByTestId('org-record-more'));
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('menu')).toBeNull();
      expect(screen.getByTestId('org-record-more')).toHaveFocus();
    });

    it('activating an item hands focus back to the trigger and fires the action', async () => {
      const user = userEvent.setup();
      const onArchive = vi.fn();
      renderHeader({ onArchive });
      await user.click(screen.getByTestId('org-record-more'));
      await user.keyboard('{Enter}');
      expect(onArchive).toHaveBeenCalled();
      expect(screen.getByTestId('org-record-more')).toHaveFocus();
    });

    it('Tab closes the menu', async () => {
      const user = userEvent.setup();
      renderHeader();
      await user.click(screen.getByTestId('org-record-more'));
      await user.keyboard('{Tab}');
      expect(screen.queryByRole('menu')).toBeNull();
    });

    it('Escape with focus still on the trigger also closes', async () => {
      const user = userEvent.setup();
      renderHeader();
      const more = screen.getByTestId('org-record-more');
      await user.click(more);
      more.focus();
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('menu')).toBeNull();
    });
  });
});

describe('OrgRecordHeader - on the shared record layout', () => {
  it('Work in this organization is the one filled button, and the last one before More', () => {
    granted.clear();
    granted.add('endpoint_messages:send').add('organizations:write');
    renderHeader({ onSendMessage: vi.fn() });
    const controls = [...screen.getByTestId('org-record-actions').querySelectorAll('button, a')];
    expect(controls.filter((el) => /(^| )bg-primary( |$)/.test(el.className))).toEqual([screen.getByTestId('org-record-work-here')]);
    expect(controls.slice(-2)).toEqual([screen.getByTestId('org-record-work-here'), screen.getByTestId('org-record-more')]);
    granted.clear();
  });

  it('Archive and Merge are under More; Merge is drawn as destructive after a separator, Archive is not', async () => {
    const user = userEvent.setup();
    renderHeader();
    expect(screen.queryByTestId('org-record-archive')).toBeNull();
    await user.click(screen.getByTestId('org-record-more'));
    const archive = screen.getByTestId('org-record-archive');
    const merge = screen.getByTestId('org-record-merge');
    expect(archive.className).not.toContain('text-destructive');
    expect(merge.className).toContain('text-destructive');
    expect(merge.previousElementSibling).toHaveAttribute('role', 'separator');
    expect(archive.previousElementSibling).toBeNull();
  });

  it.each([['org-record-archive', 'onArchive'], ['org-record-merge', 'onMerge']] as const)(
    '%s opens its own dialog, and the layout asks nothing before it',
    async (testId, handler) => {
      const user = userEvent.setup();
      const run = vi.fn();
      renderHeader({ [handler]: run });
      await user.click(screen.getByTestId('org-record-more'));
      await user.click(screen.getByTestId(testId));
      expect(run).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('org-record-confirm-dialog')).toBeNull();
    },
  );

  it('Settings is a link, so it opens in a new tab too', () => {
    renderHeader();
    const settings = screen.getByTestId('org-record-settings');
    expect(settings.tagName).toBe('A');
    expect(settings).toHaveAttribute('href', '/settings/organizations/org-1');
  });

  it('does not link the organization to itself, and says only once where the header works', () => {
    renderHeader({ mismatchedScopeOrgName: 'Beta Legal' });
    expect(screen.queryByTestId('org-record-org-link')).toBeNull();
    expect(screen.queryByTestId('org-record-scope-line')).toBeNull();
  });
});
