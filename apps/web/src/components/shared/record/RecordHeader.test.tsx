import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { RecordHeader } from './RecordHeader';
import type { RecordAction, RecordActionConfirm, RecordHeaderSpec } from './types';

const claims = vi.hoisted(() => ({ current: {} as unknown }));
const showToast = vi.hoisted(() => vi.fn());
const navigateTo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/authScope', () => ({ useJwtClaims: () => claims.current }));
vi.mock('@/lib/navigation', () => ({ navigateTo }));
vi.mock('../Toast', () => ({ showToast }));

const ORG = 'org-1';
const granted = new Set<string>();
const signIn = (...permissions: string[]) => useAuthStore.setState({
  user: { permissions: permissions.map((p) => { const [resource, action] = p.split(':'); return { resource, action }; }) } as never,
});
const scoped = (scope: string) => ({ status: 'resolved', claims: { scope, orgId: null, partnerId: null } });

type Extra = Partial<Omit<RecordAction<object>, 'confirm' | 'confirmation' | 'tone'>> & (RecordActionConfirm | object);
const action = (id: string, extra: Extra = {}) => ({
  id,
  label: id,
  appliesTo: () => true,
  run: vi.fn(async () => undefined),
  surfaces: ['record'],
  ...extra,
}) as RecordAction<object>;

const draw = (spec: Partial<RecordHeaderSpec<object>>, kind: 'site' | 'org' = 'site', id = 'rec-1') =>
  render(
    <RecordHeader
      kind={kind}
      id={id}
      record={{}}
      spec={{ title: 'Main Office', scope: { orgId: ORG }, actions: [], ...spec }}
      can={(r, a) => granted.has(`${r}:${a}`)}
      testId="rec"
    />,
  );
const openMore = () => {
  fireEvent.click(screen.getByTestId('rec-more'));
  return screen.getByRole('menu');
};

beforeEach(() => {
  granted.clear();
  showToast.mockClear();
  navigateTo.mockClear();
  claims.current = scoped('partner');
  signIn('organizations:read', 'sites:read');
  useOrgStore.setState({
    organizations: [{ id: ORG, name: 'Acme Corp' }, { id: 'org-2', name: 'Other Co' }] as never,
    organizationsLoaded: true,
    currentOrgId: ORG,
    allOrgs: false,
    error: null,
  });
});

describe('RecordHeader: actions', () => {
  it('one filled primary action, the rest under More', () => {
    const second = action('second', { primary: true });
    draw({ actions: [action('first', { primary: true }), second, action('third')] });
    expect(screen.getByTestId('rec-action-first').className).toContain('bg-primary');
    expect(document.querySelectorAll('.bg-primary')).toHaveLength(1);
    expect(screen.queryByTestId('rec-action-second')).toBeNull();
    const items = within(openMore()).getAllByRole('menuitem');
    expect(items.map((el) => el.textContent)).toEqual(['second', 'third']);
    fireEvent.click(items[0]!);
    expect(second.run).toHaveBeenCalledWith({ mode: 'ids', ids: ['rec-1'], facts: [] });
  });

  it('destructive last, after a separator, confirmed', async () => {
    const remove = action('Delete', { confirm: 'destructive', confirmation: {}, primary: true });
    draw({ actions: [remove, action('Copy')] });
    // Asking to be the primary does not put a destructive action in front.
    expect(screen.queryByTestId('rec-action-Delete')).toBeNull();
    const menu = openMore();
    expect([...menu.children].map((el) => el.getAttribute('role'))).toEqual(['menuitem', 'separator', 'menuitem']);
    const item = within(menu).getByTestId('rec-action-Delete');
    expect(item.className).toContain('text-destructive');
    fireEvent.click(item);
    expect(remove.run).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'Delete' })).toBeInTheDocument();
    expect(screen.getByTestId('rec-confirm-dialog')).toHaveTextContent('Main Office: this cannot be undone.');
    fireEvent.click(screen.getByTestId('rec-confirm'));
    expect(remove.run).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByTestId('rec-confirm')).toBeNull());
  });

  it("an action that confirms in its own dialog runs at once, and tone 'default' is not drawn as destructive", () => {
    const merge = action('Merge', { confirm: 'destructive', confirmation: 'own' });
    const archive = action('Archive', { confirm: 'destructive', confirmation: 'own', tone: 'default' });
    draw({ actions: [merge, archive] });
    fireEvent.click(within(openMore()).getByTestId('rec-action-Merge'));
    expect(merge.run).toHaveBeenCalledTimes(1);
    const item = within(openMore()).getByTestId('rec-action-Archive');
    expect(item.className).not.toContain('text-destructive');
  });

  it('a disabled action shows its reason as text', () => {
    const wake = action('Wake', { primary: true, appliesTo: () => ({ reason: 'The device is online' }) });
    const copy = action('Copy', { blockedReason: 'Not in this session' });
    draw({ actions: [wake, copy] });
    expect(screen.getByText('The device is online')).toBeVisible();
    expect(screen.getByTestId('rec-action-Wake')).toHaveAccessibleDescription('The device is online');
    fireEvent.click(screen.getByTestId('rec-action-Wake'));
    const item = within(openMore()).getByTestId('rec-action-Copy');
    expect(item).toHaveTextContent('Not in this session');
    fireEvent.click(item);
    expect(wake.run).not.toHaveBeenCalled();
    expect(copy.run).not.toHaveBeenCalled();
  });

  it('an action without its permission is absent, and so is one for another surface or kind of record', () => {
    const actions = [
      action('Edit', { permission: 'sites:write', primary: true }),
      action('Row', { surfaces: ['row'] }),
      action('Never', { visibleFor: () => false }),
    ];
    const view = draw({ actions });
    expect(screen.queryByTestId('rec-actions')).toBeNull();
    view.unmount();
    granted.add('sites:write');
    draw({ actions });
    expect(screen.getByTestId('rec-action-Edit')).toBeInTheDocument();
    expect(screen.queryByTestId('rec-more')).toBeNull();
  });

  it('an action with href is a link', () => {
    draw({ actions: [action('Edit', { primary: true, href: '/edit', run: undefined }), action('Settings', { href: '/settings', run: undefined })] });
    expect(screen.getByRole('link', { name: 'Edit' })).toHaveAttribute('href', '/edit');
    expect(within(openMore()).getByRole('menuitem', { name: 'Settings' })).toHaveAttribute('href', '/settings');
  });

  it('a destructive link navigates only once confirmed', async () => {
    draw({ actions: [action('Leave', { confirm: 'destructive', confirmation: {}, href: '/leave', run: undefined })] });
    const item = within(openMore()).getByTestId('rec-action-Leave');
    expect(item).not.toHaveAttribute('href');
    fireEvent.click(item);
    expect(navigateTo).not.toHaveBeenCalled();
    await act(async () => void fireEvent.click(screen.getByTestId('rec-confirm')));
    expect(navigateTo).toHaveBeenCalledWith('/leave');
  });

  it('a second click while an action runs does nothing; once it is done it can run again', async () => {
    let finish!: () => void;
    const sync = action('Sync', { primary: true, run: vi.fn(() => new Promise<void>((done) => { finish = done; })) });
    draw({ actions: [sync] });
    fireEvent.click(screen.getByTestId('rec-action-Sync'));
    fireEvent.click(screen.getByTestId('rec-action-Sync'));
    expect(sync.run).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    fireEvent.click(screen.getByTestId('rec-action-Sync'));
    expect(sync.run).toHaveBeenCalledTimes(2);
  });

  it('an action that throws is reported', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    draw({ actions: [action('Edit', { primary: true, run: async () => { throw new Error('boom'); } })] });
    await act(async () => void fireEvent.click(screen.getByTestId('rec-action-Edit')));
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });
});

describe('RecordHeader: identity and scope', () => {
  it('draws the title, status, machine identity, facts, banners and aside', () => {
    draw({
      status: { label: 'Paused', role: 'warning' },
      identity: [{ label: 'Hostname', value: 'ws-01', mono: true }],
      facts: [<span key="f">Pending reboot</span>],
      banners: [<p key="b">Archived</p>],
      aside: <span>Saved</span>,
    });
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByTestId('rec-status')).toHaveTextContent('Paused');
    expect(screen.getByText('ws-01').className).toContain('font-mono');
    expect(screen.getByTestId('rec-facts')).toHaveTextContent('Pending reboot');
    expect(screen.getByTestId('rec-banners')).toHaveTextContent('Archived');
    expect(screen.getByTestId('rec-actions')).toHaveTextContent('Saved');
  });

  it('the scope line links the organization only for a viewer who can open it', () => {
    const partner = draw({ scope: { orgId: ORG, siteId: 's1', siteName: 'Depot' } });
    expect(screen.getByTestId('rec-org-link')).toHaveAttribute('href', `/organizations/${ORG}`);
    expect(screen.getByRole('link', { name: 'Depot' })).toHaveAttribute('href', '/sites/s1');
    partner.unmount();
    for (const state of [scoped('organization'), { status: 'unresolved' }]) {
      claims.current = state;
      const view = draw({});
      expect(screen.queryByTestId('rec-org-link')).toBeNull();
      expect(screen.getByTestId('rec-scope-badge')).toHaveTextContent('Acme Corp');
      view.unmount();
    }
  });

  it('the organization and the site are links only with the right to open them', () => {
    const scope = { orgId: ORG, siteId: 's1', siteName: 'Depot' };
    signIn('sites:read');
    const siteOnly = draw({ scope });
    expect(screen.queryByTestId('rec-org-link')).toBeNull();
    expect(screen.getByTestId('rec-scope-badge')).toHaveTextContent('Acme Corp');
    expect(screen.getByRole('link', { name: 'Depot' })).toHaveAttribute('href', '/sites/s1');
    siteOnly.unmount();
    signIn('organizations:read');
    draw({ scope });
    expect(screen.getByTestId('rec-org-link')).toHaveAttribute('href', `/organizations/${ORG}`);
    expect(screen.queryByRole('link', { name: 'Depot' })).toBeNull();
    expect(screen.getByText('Depot')).toBeInTheDocument();
  });

  it('partner-wide shows its badge, and no other-organization line', () => {
    useOrgStore.setState({ currentOrgId: 'org-2' });
    draw({ scope: { orgId: null, partnerWide: true } });
    expect(screen.getByTestId('rec-scope-badge')).toHaveTextContent('Partner-wide');
    expect(screen.queryByTestId('rec-org-link')).toBeNull();
    expect(screen.queryByTestId('rec-scope-line')).toBeNull();
  });

  it("the organization's own record does not link to itself, and still says when the header shows another", () => {
    useOrgStore.setState({ currentOrgId: 'org-2' });
    draw({}, 'org', ORG);
    expect(screen.queryByTestId('rec-org-link')).toBeNull();
    expect(screen.getByTestId('rec-scope-line')).toHaveTextContent('The header shows Other Co; this page shows Acme Corp');
  });

  it('a long organization name without spaces breaks inside the header', () => {
    const orgName = 'Donaudampfschifffahrtsgesellschaft'.repeat(3);
    draw({ scope: { orgId: 'org-1', orgName, line: { show: true } } });
    expect(screen.getByTestId('rec-org-link')).toHaveClass('min-w-0', 'max-w-full');
    expect(screen.getByTestId('rec-scope-badge')).toHaveClass('max-w-full', '[overflow-wrap:anywhere]');
    expect(screen.getByTestId('rec-scope-line').firstElementChild).toHaveClass('min-w-0', '[overflow-wrap:anywhere]');
  });

  // The widths are measured in a browser; here the classes stand for them.
  it('the actions take their own line when the title has no room left beside them, at any window width', () => {
    draw({ actions: [action('Edit', { primary: true })] });
    const header = screen.getByTestId('rec-header');
    expect(header).toHaveClass('flex', 'flex-wrap');
    expect(header.className).not.toMatch(/\b(sm|md|lg|xl):(?!p-)/);
    expect(header.firstElementChild).toHaveClass('min-w-0', 'flex-[1_1_20rem]');
    expect(screen.getByTestId('rec-actions')).toHaveClass('flex-wrap', 'max-w-full');
    expect(screen.getByTestId('rec-actions').className).not.toContain('shrink-0');
    expect(header.lastElementChild).toBe(screen.getByTestId('rec-actions'));
  });

  it('gives everything below the title the whole width, under the actions and not beside them', () => {
    useOrgStore.setState({ currentOrgId: 'org-2' });
    draw({
      identity: [{ label: 'Agent', value: '1.2.3' }],
      facts: [<span key="f">Warranty expired</span>],
      actions: [action('Edit', { primary: true })],
    });
    const header = screen.getByTestId('rec-header');
    const [title, actions, details] = Array.from(header.children);
    expect(header.children).toHaveLength(3);
    expect(title).toContainElement(screen.getByRole('heading', { level: 1 }));
    expect(actions).toBe(screen.getByTestId('rec-actions'));
    expect(details).toHaveClass('basis-full', 'min-w-0');
    for (const part of ['rec-identity', 'rec-scope-line', 'rec-facts']) expect(details).toContainElement(screen.getByTestId(part));
  });

  it('leaves no empty row when a record has nothing below its title', () => {
    draw({ facts: [], identity: [] });
    expect(screen.getByTestId('rec-header').children).toHaveLength(1);
  });

  it('spaces the breadcrumbs once: their own margin does not add to the gap', () => {
    draw({});
    expect(screen.getByTestId('rec-header').parentElement).toHaveClass('gap-4', '[&>nav]:mb-0');
  });

  it('is a card, but not inside a pane that has its own frame', () => {
    // `p-6` by itself is the class that the compact and dense settings change, as on every other card.
    const card = ['rounded-lg', 'border', 'bg-card', 'shadow-xs', 'p-6', 'max-md:p-4'];
    const page = draw({});
    expect(screen.getByTestId('rec-header')).toHaveClass(...card, 'gap-3');
    page.unmount();
    render(
      <RecordHeader kind="ticket" id="t" record={{}} spec={{ title: 'Printer', scope: { orgId: ORG }, actions: [] }} can={() => true} framed={false} testId="rec" />,
    );
    for (const name of card) expect(screen.getByTestId('rec-header')).not.toHaveClass(name);
  });
});
