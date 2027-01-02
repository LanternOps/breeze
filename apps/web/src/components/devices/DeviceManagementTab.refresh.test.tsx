import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceManagementTab from './DeviceManagementTab';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
const posture = (tool: string) => ({
  deviceId: 'dev-1', hostname: 'host-1', collected: true,
  posture: {
    collectedAt: '2026-09-12T10:00:00.000Z', scanDurationMs: 120,
    categories: { backup: [{ name: tool, status: 'active' }] },
    identity: { joinType: 'none', azureAdJoined: false, domainJoined: false, workplaceJoined: false, source: 'dsregcmd' },
  },
});
const NOTHING = { deviceId: 'dev-1', hostname: 'host-1', collected: false, posture: null };

let answers: ((r: Response) => void)[];
const answer = (i: number, r: Response) => act(async () => { answers[i]!(r); });
const refresh = () => screen.getByRole('button', { name: 'Refresh' });

beforeEach(() => {
  answers = [];
  vi.mocked(fetchWithAuth).mockReset().mockImplementation(() => new Promise<Response>((resolve) => { answers.push(resolve); }));
});

async function pressRefresh() {
  const user = userEvent.setup();
  render(<DeviceManagementTab deviceId="dev-1" />);
  await answer(0, json(posture('Tool A')));
  await user.tab();
  expect(refresh()).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(answers).toHaveLength(2);
  return user;
}

describe('Refresh on the Management tab', () => {
  it('keeps the tab and the focus while it reads, and takes no second press', async () => {
    const user = await pressRefresh();
    expect(screen.getByText('Tool A')).toBeInTheDocument();
    expect(refresh()).toHaveFocus();
    expect(refresh()).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    expect(answers).toHaveLength(2);
    await answer(1, json(posture('Tool B')));
    expect(screen.getByText('Tool B')).toBeInTheDocument();
    expect(screen.queryByText('Tool A')).toBeNull();
    expect(refresh()).toHaveFocus();
    expect(refresh()).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('that fails keeps what was shown and says so', async () => {
    await pressRefresh();
    await answer(1, json({ error: 'no' }, 500));
    expect(screen.getByText('Tool A')).toBeInTheDocument();
    expect(screen.getByTestId('device-management-stale')).toBeInTheDocument();
    expect(refresh()).toHaveFocus();
  });

  it.each([
    ['is refused', json({ error: 'no' }, 403), 'device-management-denied'],
    ['finds nothing any more', json(NOTHING), 'device-management-empty'],
  ])('that %s takes the focus to the tab, not to the page', async (_name, response, testId) => {
    await pressRefresh();
    await answer(1, response);
    expect(screen.getByTestId(testId)).toBeInTheDocument();
    expect(screen.queryByText('Tool A')).toBeNull();
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    expect(screen.getByTestId('device-management')).toContainElement(document.activeElement as HTMLElement);
  });
});

it('the late answer of another device is not drawn', async () => {
  const { rerender } = render(<DeviceManagementTab deviceId="dev-1" />);
  rerender(<DeviceManagementTab deviceId="dev-2" />);
  await answer(1, json(posture('Tool of 2')));
  await answer(0, json(posture('Tool of 1')));
  expect(screen.getByText('Tool of 2')).toBeInTheDocument();
  expect(screen.queryByText('Tool of 1')).toBeNull();
});

it('a failed first read says what failed, and Retry reads again', async () => {
  const user = userEvent.setup();
  render(<DeviceManagementTab deviceId="dev-1" />);
  await answer(0, json({ error: 'no' }, 500));
  expect(screen.getByText('The management data could not be loaded')).toBeInTheDocument();
  await user.tab();
  await user.keyboard('{Enter}');
  await answer(1, json(posture('Tool A')));
  expect(screen.getByText('Tool A')).toBeInTheDocument();
  await waitFor(() => expect(document.activeElement).not.toBe(document.body));
});
