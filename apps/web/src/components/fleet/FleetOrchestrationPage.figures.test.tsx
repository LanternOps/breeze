import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { applyLocale } from '@/lib/i18n';
import type { SupportedLocale } from '@breeze/shared';
import { encodeAlertsHash, parseAlertsHash } from '../alerts/alertsHash';
import { statusOrder } from '../alerts/alertConfig';
import { parseListHash } from '../configurationPolicies/policyListQuery';

// A figure opens the rows it counts, whoever looks at it; Breeze AI is asked
// with a control of its own.

const h = vi.hoisted(() => ({
  permissions: [] as Array<{ resource: string; action: string }>,
  askOnPickedTab: vi.fn(),
  setPageContext: vi.fn(),
  refused: null as RegExp | null,
}));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(async (url: string) => {
    if (h.refused?.test(url)) return new Response('{}', { status: 403 });
    const path = url.split('?')[0];
    const body =
      path === '/alerts/summary' ? { total: 9, bySeverity: { critical: 2, high: 1 }, byStatus: { active: 4, resolved: 5 } }
      : path === '/deployments' ? { data: [], total: 5, byStatus: { failed: 1, running: 1, installing: 1 } }
      : path === '/patches/compliance' ? { data: { summary: { pending: 6, installed: 3, failed: 2 } } }
      : { data: [], total: 7 };
    return new Response(JSON.stringify(body), { status: 200 });
  }),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { permissions: h.permissions } }),
}));
vi.mock('@/hooks/useOrgScope', () => ({
  getOrgScope: () => ({ scope: 'org', orgId: 'org-1' }),
  useOrgScope: () => ({ ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null }),
  orgScopeKey: () => 'org:org-1',
}));
vi.mock('@/stores/aiStore', () => ({
  useAiStore: { getState: () => ({ setPageContext: h.setPageContext, askOnPickedTab: h.askOnPickedTab }) },
}));
vi.mock('./FindingsFeed', () => ({ default: () => <div>Findings</div> }));
vi.mock('./FixPickerModal', () => ({ default: () => null }));

import FleetOrchestrationPage from './FleetOrchestrationPage';

async function show() {
  render(<FleetOrchestrationPage />);
  await waitFor(() => expect(screen.queryByTestId('fleet-stats-loading')).not.toBeInTheDocument());
}
const chip = (id: string) => screen.getByTestId(`fleet-stat-${id}`);
const linkIn = (id: string) => within(chip(id)).getByRole('link');

beforeEach(() => {
  // Everything that the figures count, and no AI.
  h.permissions = ['devices', 'alerts', 'automations', 'reports'].map((resource) => ({ resource, action: 'read' }));
  h.refused = null;
  h.askOnPickedTab.mockClear();
  h.setPageContext.mockClear();
});

describe('a figure opens the rows it counts, without the right to use AI', () => {
  it('alerts: every status the total counts', async () => {
    await show();
    expect(linkIn('alerts')).toHaveTextContent('9');
    const [path, hash] = linkIn('alerts').getAttribute('href')!.split('#');
    expect(path).toBe('/alerts');
    expect(parseAlertsHash(hash!).filter).toEqual(parseAlertsHash(encodeAlertsHash({ status: statusOrder })).filter);
  });

  it('policies and organization groups', async () => {
    await show();
    expect(linkIn('policies')).toHaveAttribute('href', '/configuration-policies');
    expect(linkIn('policies')).toHaveTextContent('7');
    // The page alone lists the partner-wide groups too, which the figure leaves out.
    expect(linkIn('groups')).toHaveAttribute('href', '/devices/groups#owner=organization');
  });

  it('the alerts of one severity: the active ones, which are the ones counted', async () => {
    await show();
    const link = screen.getByTestId('fleet-alerts-critical');
    expect(link).toHaveTextContent('2');
    const { filter } = parseAlertsHash(link.getAttribute('href')!.split('#')[1]!);
    expect(filter?.conditions).toEqual([
      { field: 'status', operator: 'equals', value: 'active' },
      { field: 'severity', operator: 'equals', value: 'critical' },
    ]);
  });

  it('the active policies', async () => {
    await show();
    const [path, hash] = screen.getByTestId('fleet-policies-active').getAttribute('href')!.split('#');
    expect(path).toBe('/configuration-policies');
    expect(parseListHash(hash!)).toMatchObject({ status: 'active', org: undefined, search: '' });
  });

  it('a figure without a list of its rows is no link; patches name the devices they open', async () => {
    await show();
    for (const id of ['deployments', 'maintenance']) expect(within(chip(id)).queryByRole('link')).toBeNull();
    for (const id of ['patches', 'automations', 'reports']) {
      // The name opens the page of that name. The number promises nothing.
      expect(linkIn(id)).not.toHaveTextContent(/\d/);
    }
    expect(screen.getByRole('link', { name: 'View devices with pending patches' })).toHaveAttribute('href', '/patches#compliance&status=needs-patches');
    expect(screen.getByRole('link', { name: 'View devices with failed patches' })).toHaveAttribute('href', '/patches#compliance&status=failed');
  });

  it('the deployments say that only the active ones are counted', async () => {
    await show();
    // 5 in all, of which 2 are under way.
    expect(chip('deployments')).toHaveTextContent(/^2\s*Active deployments/);
  });

  it('a figure that was refused opens nothing', async () => {
    h.refused = /^\/alerts/;
    await show();
    expect(within(chip('alerts')).queryByRole('link')).toBeNull();
  });
});

describe('asking Breeze AI', () => {
  it('is a control of its own, for who may use it', async () => {
    h.permissions = [{ resource: '*', action: '*' }];
    await show();
    fireEvent.click(chip('alerts'));
    expect(h.askOnPickedTab).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Alert overview' }));
    await waitFor(() => expect(h.askOnPickedTab).toHaveBeenCalledWith('Give me a summary of active alerts by severity'));
    expect(h.askOnPickedTab).toHaveBeenCalledTimes(1);
  });
});

describe('asking Breeze AI in another language', () => {
  afterEach(async () => { await act(() => applyLocale('en')); });

  it('sends the question in the language that was applied after the page was drawn', async () => {
    h.permissions = [{ resource: '*', action: '*' }];
    await show();
    await act(async () => { await applyLocale('de-DE'); });
    fireEvent.click(screen.getByRole('button', { name: 'Alarmübersicht' }));
    await waitFor(() => expect(h.askOnPickedTab).toHaveBeenCalledWith('Gib mir eine Übersicht über die aktiven Warnungen nach Schweregrad'));
    expect(h.askOnPickedTab).toHaveBeenCalledTimes(1);
  });
});

describe('the mark above the chat (#14905)', () => {
  afterEach(async () => { await act(() => applyLocale('en')); });

  it.each<[SupportedLocale, string]>([['en', 'Findings'], ['de-DE', 'Erkenntnisse']])('has the title of the page in %s', async (locale, title) => {
    await act(async () => { await applyLocale(locale); });
    await show();
    await waitFor(() => expect(h.setPageContext).toHaveBeenCalled());
    expect(h.setPageContext.mock.calls.at(-1)![0]).toMatchObject({ label: title, data: { page: 'fleet' } });
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(title);
  });

  it('follows a language whose texts arrive after the figures', async () => {
    await show();
    await waitFor(() => expect(h.setPageContext.mock.calls.at(-1)?.[0]).toMatchObject({ label: 'Findings' }));
    const { data } = h.setPageContext.mock.calls.at(-1)![0];
    await act(async () => { await applyLocale('de-DE'); });
    expect(h.setPageContext.mock.calls.at(-1)![0]).toMatchObject({ label: 'Erkenntnisse', data });
  });
});
