import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import MonitorEditor from './MonitorEditor';
import { defaultConditionFor } from './monitorKindFields';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { permissions: [{ resource: 'alerts', action: 'write' }] } }),
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: { currentOrgId: string | null }) => unknown) => selector({ currentOrgId: 'org-1' }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'organization', orgId: 'org-1', partnerId: null } }),
}));
vi.mock('@/hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ({ isPartnerScope: false, defaultOwnerScope: 'organization' }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const id = (kind: string, n: number) => `${kind}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const LISTED = id('a', 1);
const OTHER = id('a', 2);
const GONE = id('a', 9);
const POLICY = id('b', 1);
const GONE_POLICY = id('b', 9);

const MONITOR = {
  id: 'm1', name: 'Disk full', description: '', kind: 'disk', enabled: true,
  condition: { operator: 'gt', value: 90, durationMinutes: 5 }, severity: 'high',
  cooldownMinutes: 5, autoResolve: false,
  responses: [
    { type: 'send_notification', notificationChannelId: LISTED },
    { type: 'send_notification', notificationChannelId: GONE },
  ],
  deliveryMode: 'channels', deliveryChannelIds: [LISTED, GONE], escalationPolicyId: GONE_POLICY,
  recurrenceThreshold: null, recurrenceWindowHours: null, recurrenceActions: [], pauseResponsesOnEscalation: true,
  aiAgentId: null, orgId: 'org-1', partnerId: null, attachments: [],
};

let monitor: Record<string, unknown>;
let railStatus: number;
let patched: Record<string, unknown> | null;

beforeEach(() => {
  monitor = MONITOR;
  railStatus = 200;
  patched = null;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    if (input === '/monitor-definitions/m1' && init?.method === 'PATCH') {
      patched = JSON.parse(init.body as string);
      return json({ data: { id: 'm1' } });
    }
    if (input === '/monitor-definitions/m1') return json({ data: monitor });
    if (input.startsWith('/alerts/delivery/rails?rail=channels')) {
      return json({ data: [{ id: LISTED, name: 'NOC', type: 'slack' }, { id: OTHER, name: 'Mail', type: 'email' }], inherited: [] }, railStatus);
    }
    if (input.startsWith('/alerts/delivery/rails?rail=escalation')) {
      return json({ data: [{ id: POLICY, name: 'On call', orgId: 'org-1', partnerId: null }] }, railStatus);
    }
    return json({ data: [] });
  });
});

const channels = () => screen.getByTestId('monitor-editor-channels');
const channelBox = (channelId: string) => screen.getByTestId(`monitor-editor-channel-${channelId}`) as HTMLInputElement;
const policy = () => screen.getByTestId('monitor-editor-escalation-policy') as HTMLSelectElement;
const actionChannel = (index: number) => screen.getAllByRole<HTMLSelectElement>('combobox', { name: 'Notification Channel' })[index]!;
const shown = (select: HTMLSelectElement) => select.selectedOptions[0]?.textContent;

function tabThrough(control: Element) {
  for (const element of [control, ...control.querySelectorAll('input')]) {
    fireEvent.focus(element);
    fireEvent.blur(element);
  }
}
async function open() {
  render(<MonitorEditor monitorId="m1" />);
  await screen.findByTestId('monitor-editor-name');
}
const listsRead = () => screen.findByRole('option', { name: 'On call' });
async function save() {
  fireEvent.change(screen.getByTestId('monitor-editor-name'), { target: { value: 'Renamed' } });
  fireEvent.click(screen.getByTestId('monitor-editor-save'));
  await waitFor(() => expect(patched).not.toBeNull());
}

describe('MonitorEditor stored choices that the lists do not show (#14908)', () => {
  it('keeps the delivery channels after a tab through them', async () => {
    await open();
    await listsRead();
    tabThrough(channels());
    await save();
    expect(patched).toMatchObject({ deliveryChannelIds: [LISTED, GONE] });
  });

  it('keeps the escalation policy after a tab through it', async () => {
    await open();
    await listsRead();
    tabThrough(policy());
    await save();
    expect(patched).toMatchObject({ escalationPolicyId: GONE_POLICY });
  });

  it('shows the channel of an action that loads after the monitor, and keeps both after a tab through them', async () => {
    await open();
    await listsRead();
    tabThrough(actionChannel(0));
    tabThrough(actionChannel(1));
    await save();
    expect(patched).toMatchObject({ responses: MONITOR.responses });
    expect(shown(actionChannel(0))).toContain('NOC');
    expect(shown(actionChannel(1))).toBe(`${GONE} (not in the list)`);
  });

  it('keeps the script of a script monitor that is not in the list after a tab through it', async () => {
    monitor = { ...MONITOR, kind: 'script', condition: { ...defaultConditionFor('script'), scriptId: GONE } };
    await open();
    await listsRead();
    tabThrough(screen.getByTestId('condition-field-scriptId'));
    await save();
    expect((patched?.condition as { scriptId: string }).scriptId).toBe(GONE);
  });

  it('names what is unknown with its id, once the lists are read', async () => {
    await open();
    await listsRead();
    expect(channelBox(GONE)).toBeChecked();
    expect(channelBox(GONE).closest('label')).toHaveTextContent(`${GONE} (not in the list)`);
    expect(shown(policy())).toBe(`Unknown escalation policy (${GONE_POLICY})`);
  });

  it('adding a channel changes nothing else', async () => {
    await open();
    await listsRead();
    fireEvent.click(channelBox(OTHER));
    await save();
    expect(patched).toMatchObject({ deliveryChannelIds: [LISTED, GONE, OTHER], escalationPolicyId: GONE_POLICY });
  });

  it('removes each of them on purpose', async () => {
    await open();
    await listsRead();
    fireEvent.click(channelBox(GONE));
    fireEvent.change(policy(), { target: { value: '' } });
    fireEvent.change(actionChannel(1), { target: { value: OTHER } });
    expect(screen.queryByTestId(`monitor-editor-channel-${GONE}`)).toBeNull();
    await save();
    expect(patched).toMatchObject({
      deliveryChannelIds: [LISTED],
      escalationPolicyId: null,
      responses: [MONITOR.responses[0], { type: 'send_notification', notificationChannelId: OTHER }],
    });
  });

  it('a failed read is said at each control, calls nothing unknown, and Retry names the choices', async () => {
    railStatus = 500;
    await open();
    expect(await screen.findAllByTestId('monitor-editor-action-channels-failed')).toHaveLength(2);
    expect(shown(actionChannel(0))).toBe(LISTED);
    expect(shown(policy())).toBe(GONE_POLICY);
    expect(channels()).toHaveTextContent(GONE);
    expect(document.body).not.toHaveTextContent('Unknown');

    railStatus = 200;
    fireEvent.click(screen.getAllByTestId('monitor-editor-action-channels-retry')[0]);
    await waitFor(() => expect(shown(actionChannel(0))).toContain('NOC'));
    fireEvent.click(screen.getByTestId('monitor-editor-delivery-rail-1-retry'));
    await listsRead();
    await save();
    expect(patched).toMatchObject({ deliveryChannelIds: [LISTED, GONE], escalationPolicyId: GONE_POLICY, responses: MONITOR.responses });
  });
});
