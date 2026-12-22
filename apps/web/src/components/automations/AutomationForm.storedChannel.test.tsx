import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AutomationEditPage from './AutomationEditPage';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: {} }),
}));
vi.mock('../../stores/orgStore', () => {
  const state = { currentOrgId: 'org-1', allOrgs: false, error: null, organizationsLoaded: true, organizations: [] };
  return { useOrgStore: (selector?: (s: typeof state) => unknown) => (selector ? selector(state) : state) };
});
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
let failChannels: (page: number) => boolean;
let saved: Record<string, unknown> | null;

beforeEach(() => {
  stored = GONE;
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
        id: 'a1', name: 'Nightly', orgId: 'org-1', trigger: { type: 'manual' }, conditions: [],
        actions: [{ type: 'send_notification', notificationChannelId: stored }],
        onFailure: 'notify', notificationTargets: { channelIds: [stored] },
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
    expect(shown(failureChannel())).toBe(`Unknown channel (${GONE})`);
  });

  it('removes it on purpose', async () => {
    await open();
    await waitFor(() => expect(actionChannel().options.length).toBeGreaterThan(50));
    fireEvent.change(actionChannel(), { target: { value: channelId(1) } });
    fireEvent.change(failureChannel(), { target: { value: '' } });
    await save();
    expect(saved).toMatchObject({ actions: [{ notificationChannelId: channelId(1) }] });
    expect(saved).not.toHaveProperty('notificationTargets');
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
