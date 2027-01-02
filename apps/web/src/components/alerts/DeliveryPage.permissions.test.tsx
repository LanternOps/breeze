// The Delivery page for a person who may read alerts and not write them, and for one who may do both.
import '@/lib/i18n';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const { auth } = vi.hoisted(() => ({ auth: { state: {} as { user?: { permissions?: { resource: string; action: string }[] } }, listeners: new Set<() => void>() } }));
vi.mock('../../stores/auth', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    useAuthStore: (select: (state: unknown) => unknown) => select(useSyncExternalStore((listener) => { auth.listeners.add(listener); return () => auth.listeners.delete(listener); }, () => auth.state)),
    fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(),
  };
});
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../stores/orgStore', () => ({ useOrgStore: () => ({ currentOrgId: 'org-1' }) }));
vi.mock('@/hooks/useDefaultOwnerScope', () => ({ useDefaultOwnerScope: () => ({ isPartnerScope: false, defaultOwnerScope: 'organization' }) }));
const { site } = vi.hoisted(() => ({ site: { limit: 'none' as 'unknown' | 'none' | 'limited' } }));
vi.mock('@/lib/siteLimit', async (original) => ({ ...await original<typeof import('@/lib/siteLimit')>(), useSiteLimit: () => site.limit }));
vi.mock('./AlertsTabStrip', () => ({ default: () => null }));
import { fetchWithAuth } from '../../stores/auth';
import DeliveryPage from './DeliveryPage';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;
const READ = { resource: 'alerts', action: 'read' };
const WRITE = { resource: 'alerts', action: 'write' };
const become = (permissions?: { resource: string; action: string }[]) => {
  auth.state = { user: { ...(permissions ? { permissions } : {}) } };
  auth.listeners.forEach((listener) => listener());
};
const MISSING = 'You can read this but not change it. Changing alert delivery needs the permission to write alerts (alerts:write).';

let lists: Record<string, unknown[]>;
beforeEach(() => {
  vi.clearAllMocks();
  site.limit = 'none';
  become([READ]);
  window.history.replaceState(null, '', '/alerts/delivery');
  lists = {
    channels: [{ id: 'ch-1', orgId: 'org-1', name: 'Ops mail', type: 'email', enabled: true, config: { recipients: ['a@example.com'] }, createdAt: '', updatedAt: '' }],
    routing: [
      { id: 'r-1', orgId: 'org-1', partnerId: null, name: 'Night shift', priority: 5, enabled: true, isDefault: false, conditions: { severities: ['high'] }, channelIds: ['ch-1', 'gone'], missingChannelIds: ['gone'], escalationPolicyId: 'ep-1' },
      { id: 'r-0', orgId: 'org-1', partnerId: null, name: 'Default', priority: 100, enabled: true, isDefault: true, conditions: {}, channelIds: ['ch-1'], escalationPolicyId: null },
    ],
    escalation: [{ id: 'ep-1', orgId: 'org-1', partnerId: null, name: 'On-call', steps: [{ delayMinutes: 5, channelIds: ['ch-1'], userIds: [] }] }],
    users: [],
  };
  fetchMock.mockImplementation(async (url) => {
    const rail = /rail=(\w+)/.exec(String(url))?.[1];
    if (rail) return json({ data: lists[rail] });
    if (String(url).startsWith('/orgs/sites')) return json({ data: [{ id: 's-1', name: 'Head office' }] });
    return json({ data: {} });
  });
});

const open = async (hash = '') => {
  window.history.replaceState(null, '', `/alerts/delivery${hash}`);
  render(<DeliveryPage />);
  await screen.findByTestId('routing-row-r-1');
  await act(() => new Promise((resolve) => { setTimeout(resolve, 20); }));
};
const writes = {
  channels: () => [screen.queryByTestId('delivery-new-channel'), ...['Test', 'Edit', 'Delete'].map((what) => screen.queryByRole('button', { name: `${what}: Ops mail` }))],
  routing: () => ['routing-add-rule', 'routing-row-edit', 'routing-row-delete', 'routing-default-edit', 'routing-default-use-partner'].map((id) => screen.queryByTestId(id)),
  escalation: () => ['escalation-new', 'escalation-row-edit', 'escalation-row-delete'].map((id) => screen.queryByTestId(id)),
};
const SECTIONS = [
  { section: 'channels', hash: '#channel=ch-1', form: 'channel-drawer', title: 'View: Ops mail' },
  { section: 'routing', hash: '#rule=r-1', form: 'routing-rule-drawer', title: 'View: Night shift' },
  { section: 'escalation', hash: '#escalation=ep-1', form: 'escalation-policy-drawer', title: 'View escalation policy' },
] as const;

/** What can still be changed in a form: a field that is neither disabled nor read-only, or a button that chooses. */
const changeable = (form: HTMLElement) => [...form.querySelectorAll<HTMLInputElement>('input, select, textarea, button[aria-pressed]')]
  .filter((field) => !field.matches(':disabled') && !field.readOnly);

describe.each(SECTIONS)('the section "$section"', ({ section, hash, form, title }) => {
  it('offers a reader nothing that the server refuses', async () => {
    await open();
    expect(writes[section]().filter(Boolean)).toEqual([]);
  });

  it('offers a writer everything', async () => {
    become([READ, WRITE]);
    await open();
    expect(writes[section]()).not.toContain(null);
    expect(screen.queryByTestId('settings-read-only')).toBeNull();
  });

  it('opens a record to a reader with every field locked, and says which permission is missing', async () => {
    await open(hash);
    const drawer = screen.getByTestId(form);
    expect(screen.getByRole('dialog')).toHaveAccessibleName(title);
    expect(within(drawer).getAllByText(MISSING)).toHaveLength(1);
    expect(changeable(drawer)).toEqual([]);
    for (const save of within(drawer).queryAllByRole('button', { name: 'Save' })) expect(save).toBeDisabled();
  });

  it('opens it to a writer as a form to fill in', async () => {
    become([READ, WRITE]);
    await open(hash);
    const drawer = screen.getByTestId(form);
    expect(within(drawer).queryByText(MISSING)).toBeNull();
    expect(changeable(drawer)).not.toEqual([]);
    expect(within(drawer).getByRole('button', { name: 'Save' })).toBeInTheDocument();
  });

  it.each([['a reader', [READ]], ['a writer', [READ, WRITE]]])('shows neither buttons, a note nor a form until it is known that the person is %s', async (_who, permissions) => {
    become();
    await open(hash);
    expect(writes[section]().filter(Boolean)).toEqual([]);
    expect(screen.queryByTestId('settings-read-only')).toBeNull();
    expect(screen.queryByTestId(form)).toBeNull();
    act(() => become(permissions));
    expect(await screen.findByTestId(form)).toBeInTheDocument();
  });

  it('closes nothing and locks the form, without what was typed, when the permission is taken away', async () => {
    become([READ, WRITE]);
    await open(hash);
    const name = () => within(screen.getByTestId(form)).getAllByRole<HTMLInputElement>('textbox')[0]!;
    const stored = name().value;
    expect(stored).toMatch(/^(Ops mail|Night shift|On-call)$/);
    fireEvent.change(name(), { target: { value: `${stored} and Ops mail` } });
    act(() => become([READ]));
    expect(name()).toHaveValue(stored);
    expect(changeable(screen.getByTestId(form))).toEqual([]);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(screen.queryByText('What you entered has not been saved.')).toBeNull();
  });
});

describe('a reader', () => {
  it('is told once, and not that the reason is a limit by site', async () => {
    await open();
    expect(screen.getAllByTestId('settings-read-only')).toHaveLength(1);
    expect(screen.queryByTestId('site-limit-notice')).toBeNull();
  });

  it('opens a routing rule and an escalation policy by a button that says so', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'View: Night shift' }));
    expect(within(await screen.findByTestId('routing-rule-drawer')).getByText('Deleted channel')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('routing-rule-drawer-cancel'));
    fireEvent.click(screen.getByRole('button', { name: 'View: On-call' }));
    expect(await screen.findByTestId('escalation-policy-drawer')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('escalation-policy-drawer-cancel'));
    fireEvent.click(screen.getByRole('button', { name: 'View: Everything else' }));
    const drawer = await screen.findByTestId('routing-rule-drawer');
    expect(within(drawer).getByText(MISSING)).toBeInTheDocument();
    expect(changeable(drawer)).toEqual([]);
  });

  it('is offered nothing to create where there is nothing yet', async () => {
    lists.channels = []; lists.escalation = [];
    await open();
    expect(screen.queryByTestId('escalation-empty-new')).toBeNull();
    expect(screen.queryByRole('button', { name: /channel/i })).toBeNull();
  });

  it('who is also limited to some sites reads the permission as the reason', async () => {
    site.limit = 'limited';
    await open('#rule=r-1');
    expect(screen.queryByTestId('site-limit-notice')).toBeNull();
    expect(screen.getAllByTestId('settings-read-only')).toHaveLength(1);
    for (const section of Object.values(writes)) expect(section().filter(Boolean)).toEqual([]);
    expect(changeable(screen.getByTestId('routing-rule-drawer'))).toEqual([]);
  });
});

it('a writer limited to some sites keeps the sentence about the sites, and no other', async () => {
  become([READ, WRITE]); site.limit = 'limited';
  await open('#escalation=ep-1');
  expect(screen.getAllByTestId('site-limit-notice')).toHaveLength(1);
  expect(screen.queryByTestId('settings-read-only')).toBeNull();
  expect(screen.getByTestId('escalation-policy-drawer')).toBeInTheDocument();
  expect(screen.queryByText(MISSING)).toBeNull();
});

describe('a person who may only read a channel, with the keyboard', () => {
  it('opens it with View, scrolls the form, and leaves it with Close', async () => {
    const user = userEvent.setup();
    await open();
    const view = screen.getByRole('button', { name: 'View: Ops mail' });
    view.focus();
    await user.keyboard('{Enter}');
    const drawer = screen.getByTestId('channel-drawer');
    expect(within(drawer).queryByRole('button', { name: /^(Save|Cancel)$/ })).toBeNull();
    const fields = within(drawer).getByRole('region', { name: 'View: Ops mail' });
    // The X in the head has the name "Close" too; the one of the form is the last.
    const close = within(drawer).getAllByRole('button', { name: 'Close' }).at(-1)!;
    expect(drawer.querySelector('form')).toContainElement(close);
    fields.focus();
    expect(fields).toHaveFocus();
    await user.tab();
    expect(close).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.queryByTestId('channel-drawer')).toBeNull();
    expect(view).toHaveFocus();
  });

  it('a writer has no View, and a form without a stop on the part that scrolls', async () => {
    become([READ, WRITE]);
    await open('#channel=ch-1');
    expect(screen.queryByRole('button', { name: 'View: Ops mail' })).toBeNull();
    const drawer = screen.getByTestId('channel-drawer');
    expect(within(drawer).queryByRole('region')).toBeNull();
    expect(within(drawer).getByRole('button', { name: 'Cancel' })).toBeEnabled();
  });

  it('a reader who is limited to some sites is offered no View, since no form opens for them', async () => {
    site.limit = 'limited';
    await open();
    expect(screen.queryByRole('button', { name: 'View: Ops mail' })).toBeNull();
  });
});

it('asks for no result of the rules until it is known whether the person is limited to some sites', async () => {
  const resolves = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/alerts/delivery/resolve'));
  site.limit = 'unknown';
  await open();
  expect(resolves()).toEqual([]);
  site.limit = 'limited';
  act(() => become([READ, WRITE]));
  await act(async () => {});
  expect(resolves()).toHaveLength(1);
  expect(resolves()[0]).toContain('siteId=s-1');
});
