import '@/lib/i18n';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * What the cards of the settings pages offer a person whose role may not use
 * the route behind a button. Each one is drawn with and without the grant.
 */

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
  registerOrgIdProvider: vi.fn(),
}));
const claims = vi.hoisted(() => ({ scope: 'partner', orgId: null as string | null, partnerId: 'p-1' as string | null }));
vi.mock('@/lib/authScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/authScope')>()),
  useJwtClaims: () => ({ status: 'resolved', claims }),
  getJwtClaims: () => claims,
}));
const orgState = vi.hoisted(() => ({ currentOrgId: 'org-1', organizations: [{ id: 'org-1', name: 'Acme' }], fetchOrganizations: () => Promise.resolve() }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: Object.assign((select?: (s: unknown) => unknown) => (select ? select(orgState) : orgState), { getState: () => orgState, subscribe: () => () => {} }),
}));

import { useAuthStore } from '../../stores/auth';
import OrgBillingSettings from '../billing/OrgBillingSettings';
import BusinessHoursCard from './BusinessHoursCard';
import KnownGuestsSettings from './KnownGuestsSettings';
import OrgPortalSettingsEditor from './OrgPortalSettingsEditor';
import OrgSecuritySettings from './OrgSecuritySettings';
import OrgTicketSettingsEditor from './OrgTicketSettingsEditor';
import SsoProviderList from './SsoProviderList';

const signIn = (grants: string[], canManagePartnerWide = true) => useAuthStore.setState({
  user: { id: 'u-1', canManagePartnerWide, permissions: grants.map((g) => ({ resource: g.split(':')[0], action: g.split(':')[1] })) } as never,
});

let answers: Array<[part: string, body: unknown]>;
beforeEach(() => {
  window.history.replaceState({}, '', '/settings/partner');
  answers = [];
  fetchWithAuth.mockReset().mockImplementation(async (url: string) =>
    new Response(JSON.stringify(answers.find(([part]) => url.includes(part))?.[1] ?? { data: [] }), { status: 200 }));
});

/** Draws it for a reader, then for somebody with the grant. */
const forBoth = async (draw: () => void, grant: string, check: (mayChange: boolean) => Promise<void> | void) => {
  for (const mayChange of [false, true]) {
    cleanup();
    signIn(mayChange ? ['organizations:read', grant] : ['organizations:read']);
    draw();
    await check(mayChange);
  }
};
const expectUsable = (testId: string, usable: boolean) => {
  const el = screen.getByTestId(testId);
  if (usable) expect(el).toBeEnabled(); else expect(el).toBeDisabled();
};

describe('organization settings without the right to change them', () => {
  it('portal: reads the switches, and the preview still works', async () => {
    answers = [['portal-settings', { data: { enableTickets: true } }], ['portal-users', { data: [] }], ['portal-preview', { data: {} }]];
    await forBoth(() => render(<OrgPortalSettingsEditor orgId="org-1" />), 'organizations:write', async (mayChange) => {
      await screen.findByTestId('org-portal-settings');
      expectUsable('org-portal-support-email', mayChange);
      expectUsable('org-portal-enable-all-visibility', mayChange);
      fireEvent.change(screen.getByTestId('org-portal-support-email'), { target: { value: 'help@example.com' } });
      if (!mayChange) expectUsable('org-portal-save', false);
      expect(screen.queryAllByTestId('settings-read-only')).toHaveLength(mayChange ? 0 : 1);
    });
  });

  it('ticketing: Save and the fields need organizations:write, Retry does not', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => url.includes('/business-calendars')
      ? new Response('{}', { status: 500 })
      : new Response(JSON.stringify({ data: {}, settings: {} }), { status: 200 }));
    await forBoth(() => render(<OrgTicketSettingsEditor orgId="org-1" />), 'organizations:write', async (mayChange) => {
      await screen.findByTestId('org-ticket-settings');
      expectUsable('org-ticket-save', mayChange);
      expectUsable('org-ticket-sla-urgent-response', mayChange);
      const failed = await screen.findByTestId('org-business-calendar-load-error');
      expect(within(failed).getByRole('button')).toBeEnabled();
    });
  });

  it('billing: the currency, the tax fields and Save need invoices:write', async () => {
    answers = [['/orgs/organizations/org-1', { id: 'org-1', currencyCode: 'USD' }]];
    await forBoth(() => render(<OrgBillingSettings orgId="org-1" />), 'invoices:write', async (mayChange) => {
      await screen.findByTestId('org-billing-settings');
      for (const id of ['org-billing-currency', 'org-billing-taxid', 'org-billing-terms-days', 'org-billing-line1', 'org-billing-save']) expectUsable(id, mayChange);
    });
  });

  it('security: the certificate rule is locked apart from the sign-in rules', async () => {
    signIn(['organizations:write']);
    render(<OrgSecuritySettings orgId="org-1" security={undefined} mtls={undefined} onDirty={vi.fn()} onSave={vi.fn()} locked={[]} effective={undefined} /> as never);
    const spin = screen.getAllByRole('spinbutton');
    expect(spin[0]).toBeEnabled();
    expect(spin.at(-1)).toBeDisabled();
  });
});

describe('SSO providers', () => {
  const provider = (id: string, over = {}) => ({ id, name: id, type: 'oidc', status: 'active', enforceSSO: false, createdAt: '2026-01-01T00:00:00Z', partnerId: null, redirectUriMode: 'own', ...over });
  it('offers the actions of a row only to somebody who may change that provider', () => {
    const providers = [provider('mine'), provider('wide', { partnerId: 'p-1' })];
    render(<SsoProviderList providers={providers as never} mayChange={(p) => p.id === 'mine'} />);
    expect(screen.getAllByRole('button', { name: 'Delete' })).toHaveLength(1);
    expect(within(screen.getByText('mine').closest('tr')!).getByRole('button', { name: 'Edit' })).toBeInTheDocument();
  });
});

describe('known guests', () => {
  it('reads the list without a form and without Remove', async () => {
    answers = [['known-guests', { data: [{ id: 'g-1', macAddress: 'aa:bb:cc:dd:ee:ff', label: 'Printer', notes: null }] }]];
    await forBoth(() => render(<KnownGuestsSettings />), 'organizations:write', async (mayChange) => {
      await screen.findByText('Printer');
      expect(screen.queryAllByTestId('known-guests-add')).toHaveLength(mayChange ? 1 : 0);
      expect(screen.queryAllByTestId('known-guests-remove-aa:bb:cc:dd:ee:ff')).toHaveLength(mayChange ? 1 : 0);
    });
    cleanup();
    signIn(['organizations:write'], false);
    render(<KnownGuestsSettings />);
    await screen.findByText('Printer');
    expect(screen.queryByTestId('known-guests-add')).toBeNull();
  });
});

describe('business hours', () => {
  const calendar = (id: string, over = {}) => ({
    id, name: id, ownerScope: 'organization', orgId: 'org-1', isPartnerDefault: false, archivedAt: null, holidays: [{ id: 'h-1', date: '2026-12-25', name: 'Holiday' }],
    currentRevision: { timezone: 'UTC', intervals: [] }, ...over,
  });
  const select = async (id: string) => fireEvent.click(await screen.findByTestId(`business-hours-select-${id}`));

  it('reads a calendar without the buttons that need tickets:write', async () => {
    answers = [['/business-calendars', { data: [calendar('cal-acme')] }]];
    await forBoth(() => render(<BusinessHoursCard />), 'tickets:write', async (mayChange) => {
      await select('cal-acme');
      await screen.findByTestId('business-hours-summary');
      for (const id of ['business-hours-create', 'business-hours-edit', 'business-hours-delete', 'business-hours-holiday-add', 'business-hours-holiday-remove-h-1'])
        expect(screen.queryAllByTestId(id), id).toHaveLength(mayChange ? 1 : 0);
      await select('cal-acme');
      await waitFor(() => expect(screen.queryByTestId('business-hours-detail')).toBeNull());
    });
  });

  it('a person with some organizations changes no calendar for all of them, and creates only for one', async () => {
    answers = [['/business-calendars', { data: [calendar('cal-all', { ownerScope: 'partner', orgId: null })] }]];
    signIn(['tickets:write'], false);
    render(<BusinessHoursCard />);
    await select('cal-all');
    await screen.findByTestId('business-hours-summary');
    expect(screen.queryByTestId('business-hours-edit')).toBeNull();
    fireEvent.click(screen.getByTestId('business-hours-create'));
    expect(screen.getByTestId('business-hours-owner-scope')).toHaveValue('organization');
    expect(screen.getByTestId('business-hours-owner-scope').querySelector('option[value="partner"]')).toBeDisabled();
  });

  it('links the organization of a calendar, sorts and has pages', async () => {
    answers = [['/business-calendars', { data: Array.from({ length: 60 }, (_, i) => calendar(`Cal ${i}`)) }]];
    signIn(['organizations:read', 'tickets:write']);
    render(<BusinessHoursCard />);
    expect((await screen.findAllByRole('link', { name: 'Acme' }))[0]).toHaveAttribute('href', '/organizations/org-1');
    const rows = () => screen.getAllByTestId(/^business-hours-row-/);
    expect(rows()).toHaveLength(50);
    fireEvent.change(screen.getByTestId('business-hours-sort'), { target: { value: 'name:desc' } });
    await waitFor(() => expect(rows()[0]).toHaveTextContent('Cal 59'));
    fireEvent.click(screen.getByTestId('business-hours-pager-next'));
    expect(rows()).toHaveLength(10);
  });
});

