import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));
const nav = vi.hoisted(() => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/navigation', () => nav);
vi.mock('@/lib/authScope', async () => ({
  ...(await vi.importActual<typeof import('@/lib/authScope')>('@/lib/authScope')),
  getJwtClaims: () => ({ scope: 'organization', partnerId: 'p-1', orgId: 'org-1' }),
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'organization', partnerId: 'p-1', orgId: 'org-1' } }),
}));
vi.mock('../../stores/orgStore', () => {
  const state = { currentOrgId: 'org-1', allOrgs: false, error: null, organizationsLoaded: true, organizations: [{ id: 'org-1', name: 'Acme' }] };
  return { useOrgStore: (selector?: (s: typeof state) => unknown) => (selector ? selector(state) : state) };
});
vi.mock('../../stores/featuresStore', () => ({ useFlowsGate: () => ({ enabled: false, loaded: true }) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import AutomationEditPage from './AutomationEditPage';
import { fetchWithAuth } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status });

const STORED = {
  id: 'automation-1',
  orgId: 'org-1',
  name: 'Clear temp files',
  description: null,
  trigger: { type: 'schedule', cronExpression: '0 2 * * *', timezone: 'UTC' },
  conditions: { type: 'all' },
  onFailure: 'stop',
  notificationTargets: null,
  actions: [{ type: 'run_script', scriptId: 's1' }],
};

let stored = STORED;
let saveAnswer: () => Response | Promise<Response>;
const confirm = vi.fn();
const closeTab = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
const back = () => !document.dispatchEvent(new Event('astro:before-preparation', { cancelable: true }));
const link = (name: string) => () => !fireEvent.click(screen.getByRole('link', { name }));

beforeEach(() => {
  confirm.mockReset().mockReturnValue(false);
  vi.stubGlobal('confirm', confirm);
  nav.navigateTo.mockReset();
  stored = STORED;
  saveAnswer = () => json({ ...stored });
  fetchMock.mockReset().mockImplementation(async (url, init) => {
    if (init?.method) return saveAnswer();
    if (url === '/automations/automation-1') return json({ automation: stored });
    if (String(url).startsWith('/scripts')) return json({ data: [{ id: 's1', name: 'Clean' }], pagination: { total: 1 } });
    return json({ data: [] });
  });
});
afterEach(() => vi.unstubAllGlobals());

const open = async () => {
  render(<AutomationEditPage automationId="automation-1" />);
  const name = await screen.findByDisplayValue('Clear temp files');
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); }); // the lists the form offers have arrived
  return name;
};

describe('leaving a job with unsaved edits', () => {
  it.each([
    ['the back link', link('Back to Jobs')],
    ['Cancel', link('Cancel')],
    ['Back', back],
  ])('%s asks once, and staying keeps the edit', async (_way, leave) => {
    const name = await open();
    fireEvent.change(name, { target: { value: 'Renamed' } });
    expect(leave()).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0]![0]).toMatch(/unsaved changes/i);
    expect(name).toHaveValue('Renamed');
    expect(nav.navigateTo).not.toHaveBeenCalled();
  });

  it('closing the tab is held by the browser', async () => {
    fireEvent.change(await open(), { target: { value: 'Renamed' } });
    expect(closeTab()).toBe(true);
  });

  it('a schedule set with a preset button is an edit', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: /every hour/i }));
    expect(closeTab()).toBe(true);
  });

  it('says nothing without a change, nor for one that was taken back', async () => {
    const name = await open();
    expect([closeTab(), back()]).toEqual([false, false]);
    fireEvent.change(name, { target: { value: 'Renamed' } });
    fireEvent.change(name, { target: { value: 'Clear temp files' } });
    expect([closeTab(), back()]).toEqual([false, false]);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('a job on demand that was set to Event and back is no edit', async () => {
    stored = { ...STORED, trigger: { type: 'manual' } } as unknown as typeof stored;
    await open();
    fireEvent.click(screen.getByRole('button', { name: /^Event/ }));
    expect(closeTab()).toBe(true);
    fireEvent.change(document.getElementById('event-type')!, { target: { value: 'alert.triggered' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /critical/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Manual/ }));
    expect(closeTab()).toBe(false);
  });

  it('an action type that is changed and changed back is no edit', async () => {
    await open();
    const type = screen.getAllByRole('combobox').find((el) => (el as HTMLSelectElement).value === 'run_script')!;
    fireEvent.change(type, { target: { value: 'create_alert' } });
    expect(closeTab()).toBe(true);
    fireEvent.change(type, { target: { value: 'run_script' } });
    expect(closeTab()).toBe(false);
  });

  it('an alert filter that is ticked and unticked is no edit', async () => {
    stored = { ...STORED, trigger: { type: 'event', eventType: 'alert.triggered' } } as unknown as typeof stored;
    await open();
    const box = screen.getByRole('checkbox', { name: /critical/i });
    fireEvent.click(box);
    expect(closeTab()).toBe(true);
    fireEvent.click(box);
    expect(closeTab()).toBe(false);
  });

  it('takes no edit while a save is on the way, so none is lost', async () => {
    saveAnswer = () => new Promise(() => {});
    const name = await open();
    fireEvent.change(name, { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(name).toBeDisabled());
  });

  it('has let go when a save goes back to the list', async () => {
    let heldOnLeave: boolean | null = null;
    nav.navigateTo.mockImplementation(async () => { heldOnLeave = back(); });
    fireEvent.change(await open(), { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(nav.navigateTo).toHaveBeenCalledWith('/jobs'));
    expect(heldOnLeave).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('still asks after a save that failed', async () => {
    saveAnswer = () => json({ error: 'boom' }, 500);
    fireEvent.change(await open(), { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await screen.findByText('boom');
    expect(closeTab()).toBe(true);
    expect(nav.navigateTo).not.toHaveBeenCalled();
  });

  it('a new job warns once something is typed', async () => {
    render(<AutomationEditPage isNew />);
    await screen.findByRole('button', { name: /create/i });
    const name = document.getElementById('automation-name')!;
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(closeTab()).toBe(false);
    fireEvent.change(name, { target: { value: 'New job' } });
    expect(closeTab()).toBe(true);
  });
});
