import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AutomationEditPage from './AutomationEditPage';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign((selector: (s: unknown) => unknown) => selector({ user: {} }), { getState: () => ({ user: {} }) }),
}));
vi.mock('../../stores/orgStore', () => {
  const state = { currentOrgId: 'org-1', allOrgs: false, error: null, organizationsLoaded: true, organizations: [] };
  return { useOrgStore: (selector?: (s: typeof state) => unknown) => (selector ? selector(state) : state) };
});
const claims = vi.hoisted(() => ({ scope: null as string | null }));
vi.mock('../../lib/authScope', async (original) => ({
  ...(await original<typeof import('../../lib/authScope')>()),
  getJwtClaims: () => ({ scope: claims.scope, partnerId: 'p-1', orgId: null }),
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: claims.scope, partnerId: 'p-1', orgId: null } }),
}));
vi.mock('@/hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ({ isPartnerScope: false, defaultOwnerScope: 'organization' }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;
const channelId = (n: number) => `a0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const LAST = channelId(120);
const GONE = channelId(999);

let stored: string;
let onFailure: string;
let targets: Record<string, unknown> | null;
let failChannels: (page: number) => boolean;
let saved: Record<string, unknown> | null;

beforeEach(() => {
  claims.scope = null;
  stored = GONE;
  onFailure = 'notify';
  targets = null;
  failChannels = () => false;
  saved = null;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    if (input === '/automations/a1' && init?.method === 'PUT') {
      saved = JSON.parse(init.body as string);
      return json({ data: { id: 'a1' } });
    }
    if (input === '/automations/a1') {
      return json({
        id: 'a1', name: 'Nightly', orgId: 'org-9', trigger: { type: 'manual' }, conditions: [],
        actions: [{ type: 'send_notification', notificationChannelId: stored }],
        onFailure, notificationTargets: targets ?? { channelIds: [stored] },
      });
    }
    if (input.startsWith('/alerts/channels')) {
      const query = new URL(input, 'http://x').searchParams;
      const limit = Math.min(100, Number(query.get('limit') ?? 50));
      const page = Number(query.get('page') ?? 1);
      if (failChannels(page)) return json({ error: 'x' }, 500);
      const all = Array.from({ length: 120 }, (_, i) => ({ id: channelId(i + 1), name: `Channel ${i + 1}`, type: 'email' }));
      return json({ data: all.slice((page - 1) * limit, page * limit), pagination: { page, limit, total: 120 } });
    }
    return json({ data: [] });
  });
});

const actionChannel = () => document.getElementById('action-0-notification-channel') as HTMLSelectElement;
const failureChannel = () => screen.getByTestId('automation-failure-channel') as HTMLSelectElement;
const shown = (select: HTMLSelectElement) => select.selectedOptions[0]?.textContent;

async function open() {
  render(<AutomationEditPage automationId="a1" />);
  await screen.findByDisplayValue('Nightly');
}
async function save() {
  fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
  await waitFor(() => expect(saved).not.toBeNull());
}

describe('what a failed action does', () => {
  it('says that "notify" stops the remaining actions on that device, like "stop"', async () => {
    await open();
    const choice = (name: RegExp) => screen.getByRole('button', { name }).textContent;
    expect(choice(/^Stop Execution/)).toMatch(/remaining actions do not run on that device/i);
    expect(choice(/^Continue/)).toMatch(/remaining actions still run on that device/i);
    expect(choice(/notify/i)).toMatch(/^Stop & Notify/);
    expect(choice(/notify/i)).toMatch(/remaining actions do not run on that device/i);
    expect(choice(/notify/i)).not.toMatch(/continue/i);
    const meaning = screen.getByTestId('automation-failed-step-meaning');
    expect(meaning).toHaveTextContent(/only an action that cannot be started or sent counts as failed/i);
    expect(meaning).toHaveTextContent(/skipped for an offline device set to Skip, a maintenance window, an unsupported system or an already current version does not/i);
    // An offline skip is no failure, yet Stop and Notify still end that device's run (#15407).
    expect(meaning).toHaveTextContent(/after an offline device set to Skip, the remaining actions run on that device only with Continue/i);
    // Only the listed skips are not failures: no general word about skipping.
    expect(meaning).not.toHaveTextContent(/a skipped action/i);
    expect(meaning).toHaveTextContent(/afterwards stops nothing and notifies nobody/i);
  });
});

describe('Automation editor channels (#14908)', () => {
  it('names a stored channel of the second page in both selects', async () => {
    stored = LAST;
    await open();
    await waitFor(() => expect(shown(actionChannel())).toContain('Channel 120'));
    expect(shown(failureChannel())).toContain('Channel 120');
  });

  it('keeps a channel that is in no list after a tab through both selects', async () => {
    await open();
    await waitFor(() => expect(actionChannel().options.length).toBeGreaterThan(50));
    for (const select of [actionChannel(), failureChannel()]) {
      fireEvent.focus(select);
      fireEvent.blur(select);
    }
    await save();
    expect(saved).toMatchObject({
      actions: [{ type: 'send_notification', notificationChannelId: GONE }],
      notificationTargets: { channelIds: [GONE] },
    });
    expect(shown(failureChannel())).toBe(`${GONE} (not in the list)`);
  });

  it('removes it on purpose', async () => {
    await open();
    await waitFor(() => expect(actionChannel().options.length).toBeGreaterThan(50));
    fireEvent.change(actionChannel(), { target: { value: channelId(1) } });
    fireEvent.change(failureChannel(), { target: { value: channelId(2) } });
    await save();
    expect(saved).toMatchObject({
      actions: [{ notificationChannelId: channelId(1) }],
      notificationTargets: { channelIds: [channelId(2)] },
    });
  });

  // Only a list read whole can say that a stored channel is gone.
  it('a job that does not notify keeps a stored channel of the second page', async () => {
    stored = LAST;
    onFailure = 'stop';
    await open();
    await waitFor(() => expect(shown(actionChannel())).toContain('Channel 120'));
    await save();
    expect(saved).not.toHaveProperty('notificationTargets');
  });

  it('a job that does not notify keeps its stored channels when the list was not read', async () => {
    onFailure = 'stop';
    failChannels = () => true;
    await open();
    await screen.findByTestId('automation-channels-failed');
    await save();
    expect(saved).not.toHaveProperty('notificationTargets');
  });

  it('changes only the first failure channel and keeps the other stored targets', async () => {
    targets = { channelIds: [channelId(1), GONE], emails: ['noc@example.com'] };
    await open();
    await waitFor(() => expect(shown(failureChannel())).toContain('Channel 1'));
    await save();
    expect(saved?.notificationTargets).toEqual(targets);

    saved = null;
    fireEvent.change(failureChannel(), { target: { value: channelId(2) } });
    await save();
    expect(saved).toMatchObject({
      notificationTargets: { channelIds: [channelId(2), GONE], emails: ['noc@example.com'] },
    });
  });

  it("reads the channels of the automation's own organization", async () => {
    await open();
    await waitFor(() => expect(actionChannel().options.length).toBeGreaterThan(50));
    const reads = fetchMock.mock.calls.map(([url]) => url).filter((url) => url.startsWith('/alerts/channels'));
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((url) => url.includes('orgId=org-9'))).toBe(true);
  });

  it('says that a page of the channels failed, with Retry', async () => {
    stored = LAST;
    failChannels = (page) => page === 2;
    await open();
    expect(await screen.findAllByTestId('automation-channels-failed')).toHaveLength(2);
    expect(shown(actionChannel())).toBe(LAST);
    failChannels = () => false;
    fireEvent.click(screen.getAllByTestId('automation-channels-retry')[0]);
    await waitFor(() => expect(shown(failureChannel())).toContain('Channel 120'));
    expect(screen.queryByTestId('automation-channels-failed')).toBeNull();
  });
});

describe('a job that names a channel that does not exist any more, seen by one who is shown every channel', () => {
  beforeEach(() => {
    claims.scope = 'partner';
  });
  const press = () => fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

  it('says so at the action, holds the save there, and saves once it is replaced', async () => {
    onFailure = 'stop';
    await open();
    expect(await screen.findByTestId('action-0-channel-removed')).toHaveTextContent('no longer exists');
    expect(actionChannel()).toHaveAttribute('aria-invalid', 'true');
    fireEvent.change(screen.getByDisplayValue('Nightly'), { target: { value: 'Nightly 2' } });
    press();
    await waitFor(() => expect(actionChannel()).toHaveFocus());
    expect(saved).toBeNull();

    fireEvent.change(actionChannel(), { target: { value: channelId(1) } });
    expect(screen.queryByTestId('action-0-channel-removed')).toBeNull();
    await save();
    expect(saved).toMatchObject({ actions: [{ notificationChannelId: channelId(1) }] });
  });

  it('says so at the failure channel too, and at each further one', async () => {
    targets = { channelIds: [GONE, channelId(998)] };
    stored = channelId(1);
    await open();
    expect(await screen.findByTestId('automation-failure-channel-error')).toHaveTextContent('no longer exists');
    press();
    await waitFor(() => expect(failureChannel()).toHaveFocus());
    fireEvent.change(failureChannel(), { target: { value: channelId(2) } });
    expect(screen.queryByTestId('automation-failure-channel-error')).toBeNull();
    press();
    const remove = document.getElementById(`failure-channel-remove-${channelId(998)}`)!;
    await waitFor(() => expect(remove).toHaveFocus());
    expect(saved).toBeNull();
    fireEvent.click(remove);
    await save();
    expect(saved).toMatchObject({ notificationTargets: { channelIds: [channelId(2)] } });
  });

  it('holds nothing while the channels were not read, or for one who is not shown the channels of all organizations', async () => {
    failChannels = () => true;
    await open();
    await screen.findAllByTestId('automation-channels-failed');
    expect(screen.queryByTestId('action-0-channel-removed')).toBeNull();
    await save();
    expect(saved).toMatchObject({ actions: [{ notificationChannelId: GONE }] });
  });

  it('leaves it to the server for a user of one organization', async () => {
    claims.scope = 'organization';
    await open();
    await waitFor(() => expect(actionChannel().options.length).toBeGreaterThan(50));
    expect(screen.queryByTestId('action-0-channel-removed')).toBeNull();
    await save();
    expect(saved).toMatchObject({ actions: [{ notificationChannelId: GONE }] });
  });
});
