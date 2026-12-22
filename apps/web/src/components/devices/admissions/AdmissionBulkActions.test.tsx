import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GroupAdmissionState } from '@breeze/shared';

const h = vi.hoisted(() => ({ granted: new Set<string>() }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => h.granted.has(`${r}:${a}`) }),
  hasPermission: (_p: unknown, r: string, a: string) => h.granted.has(`${r}:${a}`),
}));
const fetchWithAuth = vi.fn();
vi.mock('@/stores/auth', () => ({
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  useAuthStore: (sel: (s: { tokens: null; user: undefined }) => unknown) => sel({ tokens: null, user: undefined }),
}));
const showToast = vi.fn();
vi.mock('../../shared/Toast', async () => {
  const actual = await vi.importActual<typeof import('../../shared/Toast')>('../../shared/Toast');
  return { ...actual, showToast: (...args: unknown[]) => showToast(...args) };
});

import { AdmissionBulkActions, type AdmissionBulkActionsProps } from './AdmissionBulkActions';

const GROUP = '11111111-1111-4111-8111-111111111111';
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}-${i}`);
const rows = (list: string[], state: GroupAdmissionState | null) => list.map((id) => ({ id, state }));

function postedBody(call = 0): { action: string; deviceIds: string[]; groupRevision: number } {
  const [url, init] = fetchWithAuth.mock.calls[call] as [string, RequestInit];
  expect(url).toBe(`/groups/${GROUP}/admissions`);
  expect(init.method).toBe('POST');
  return JSON.parse(init.body as string);
}

function renderBar(overrides: Partial<AdmissionBulkActionsProps> = {}) {
  const props: AdmissionBulkActionsProps = {
    groupId: GROUP,
    groupName: 'Finance laptops',
    groupRevision: 7,
    selected: [],
    onDecided: vi.fn(),
    onRevisionChanged: vi.fn(),
    ...overrides,
  };
  render(<AdmissionBulkActions {...props} />);
  return props;
}

beforeEach(() => {
  fetchWithAuth.mockReset();
  showToast.mockReset();
  h.granted.clear();
  h.granted.add('devices:write');
  h.granted.add('devices:execute');
});

describe('AdmissionBulkActions', () => {
  it('admits the selected eligible devices at the loaded revision after a confirm naming the count and group', async () => {
    const proposed = ids('p', 120);
    const pinned = ids('u', 13);
    const admitted = ids('a', 4);
    fetchWithAuth.mockResolvedValueOnce(json(200, {
      results: [
        ...proposed.map((deviceId) => ({ deviceId, outcome: 'ok' })),
        ...pinned.map((deviceId) => ({ deviceId, outcome: 'not_member' })),
      ],
      groupRevision: 7,
    }));
    const props = renderBar({
      selected: [...rows(proposed, 'proposed'), ...rows(pinned, 'pinned_unmatched'), ...rows(admitted, 'admitted')],
    });

    await userEvent.click(screen.getByTestId('admission-bulk-admit'));
    expect(fetchWithAuth).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toHaveTextContent('Admit 133 devices to Finance laptops?');
    expect(screen.getByRole('dialog')).toHaveTextContent('Jobs on this group will run on them.');

    await userEvent.click(screen.getByTestId('admission-bulk-confirm'));
    await waitFor(() => expect(props.onDecided).toHaveBeenCalledTimes(1));

    const body = postedBody();
    expect(body).toEqual({ action: 'admit', deviceIds: [...proposed, ...pinned], groupRevision: 7 });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: '120 admitted, 13 not members' }));
    expect(props.onDecided).toHaveBeenCalledWith(expect.objectContaining({
      outcomes: expect.objectContaining({ ok: 120, not_member: 13 }),
    }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('shows how many of the selection each action applies to', () => {
    renderBar({ selected: [...rows(ids('p', 3), 'proposed'), ...rows(ids('a', 2), 'admitted'), ...rows(ids('x', 1), null)] });
    expect(screen.getByTestId('admission-bulk-admit')).toHaveTextContent('3 of 6');
    expect(screen.getByTestId('admission-bulk-remove')).toHaveTextContent('2 of 6');
  });

  it('dismisses without a confirm and sends only the devices dismiss applies to', async () => {
    fetchWithAuth.mockResolvedValueOnce(json(200, {
      results: [{ deviceId: 'p-0', outcome: 'ok' }, { deviceId: 'u-0', outcome: 'ok' }],
      groupRevision: 7,
    }));
    const props = renderBar({
      selected: [{ id: 'p-0', state: 'proposed' }, { id: 'a-0', state: 'admitted' }, { id: 'u-0', state: 'pinned_unmatched' }],
    });

    await userEvent.click(screen.getByTestId('admission-bulk-dismiss'));
    await waitFor(() => expect(props.onDecided).toHaveBeenCalledTimes(1));

    expect(screen.queryByRole('dialog')).toBeNull();
    const body = postedBody();
    expect(body.action).toBe('dismiss');
    expect(body.deviceIds).toEqual(['p-0', 'u-0']);
    expect(body.deviceIds).not.toContain('a-0');
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: '2 dismissed' }));
  });

  it('removes admitted and proposed-for-removal devices after a confirm', async () => {
    fetchWithAuth.mockResolvedValueOnce(json(200, {
      results: [{ deviceId: 'a-0', outcome: 'ok' }, { deviceId: 'r-0', outcome: 'not_admitted' }],
      groupRevision: 7,
    }));
    const props = renderBar({
      selected: [{ id: 'a-0', state: 'admitted' }, { id: 'r-0', state: 'removal_proposed' }, { id: 'p-0', state: 'proposed' }],
    });

    await userEvent.click(screen.getByTestId('admission-bulk-remove'));
    expect(screen.getByRole('dialog')).toHaveTextContent('Remove 2 devices from Finance laptops?');
    await userEvent.click(screen.getByTestId('admission-bulk-confirm'));
    await waitFor(() => expect(props.onDecided).toHaveBeenCalledTimes(1));

    expect(postedBody()).toEqual({ action: 'remove', deviceIds: ['a-0', 'r-0'], groupRevision: 7 });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: '1 removed, 1 not admitted' }));
  });

  it('offers Keep only for devices proposed for removal and Undo dismissal only for dismissed devices', async () => {
    fetchWithAuth.mockResolvedValueOnce(json(200, { results: [{ deviceId: 'r-0', outcome: 'ok' }], groupRevision: 7 }));
    renderBar({ selected: [{ id: 'r-0', state: 'removal_proposed' }, { id: 'a-0', state: 'admitted' }] });

    expect(screen.queryByTestId('admission-bulk-undismiss')).toBeNull();
    expect(screen.queryByTestId('admission-bulk-admit')).toBeNull();
    await userEvent.click(screen.getByTestId('admission-bulk-keep'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(1));
    expect(postedBody()).toEqual({ action: 'keep', deviceIds: ['r-0'], groupRevision: 7 });
  });

  it('uses a warning toast when no device was decided', async () => {
    fetchWithAuth.mockResolvedValueOnce(json(200, {
      results: [{ deviceId: 'd-0', outcome: 'no_access' }, { deviceId: 'd-1', outcome: 'not_dismissed' }],
      groupRevision: 7,
    }));
    const props = renderBar({ selected: rows(['d-0', 'd-1'], 'dismissed') });

    await userEvent.click(screen.getByTestId('admission-bulk-undismiss'));
    await waitFor(() => expect(props.onDecided).toHaveBeenCalledTimes(1));
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'warning',
      message: '1 outside your access, 1 not dismissed',
    }));
  });

  it('reloads the list and says why when the group rule changed since it loaded', async () => {
    fetchWithAuth.mockResolvedValueOnce(json(409, { error: 'Group revision changed', code: 'GROUP_REVISION_CHANGED', groupRevision: 8 }));
    const props = renderBar({ selected: rows(['p-0'], 'proposed') });

    await userEvent.click(screen.getByTestId('admission-bulk-dismiss'));
    await waitFor(() => expect(props.onRevisionChanged).toHaveBeenCalledTimes(1));

    expect(props.onDecided).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      message: expect.stringContaining('rule changed after you loaded it'),
    }));
    expect(screen.getByTestId('admission-bulk-dismiss')).toBeEnabled();
  });

  it('renders nothing for a user without devices:execute', () => {
    h.granted.delete('devices:execute');
    renderBar({ selected: rows(['p-0'], 'proposed') });
    expect(screen.queryByTestId('admission-bulk-admit')).toBeNull();
    expect(screen.queryByTestId('admission-bulk-dismiss')).toBeNull();
  });

  it('renders nothing for a user without devices:write', () => {
    h.granted.delete('devices:write');
    renderBar({ selected: rows(['p-0'], 'proposed') });
    expect(screen.queryByTestId('admission-bulk-admit')).toBeNull();
  });

  it('keeps the actions visible but disabled with the server reason after an interactive-session refusal', async () => {
    fetchWithAuth.mockResolvedValueOnce(json(403, { error: 'Interactive user session required' }));
    const props = renderBar({ selected: [{ id: 'p-0', state: 'proposed' }, { id: 'd-0', state: 'dismissed' }] });

    await userEvent.click(screen.getByTestId('admission-bulk-dismiss'));
    const reason = await screen.findByTestId('admission-bulk-blocked-reason');

    expect(reason).toHaveTextContent('Interactive user session required');
    for (const testId of ['admission-bulk-admit', 'admission-bulk-dismiss', 'admission-bulk-undismiss']) {
      const button = screen.getByTestId(testId);
      expect(button).toBeDisabled();
      expect(button).toHaveAttribute('aria-describedby', reason.id);
    }
    expect(props.onDecided).not.toHaveBeenCalled();
    expect(props.onRevisionChanged).not.toHaveBeenCalled();
  });

  it('keeps the actions visible but disabled with the server reason after MFA_REQUIRED', async () => {
    fetchWithAuth.mockResolvedValueOnce(json(403, { error: 'MFA required', code: 'MFA_REQUIRED' }));
    renderBar({ selected: [{ id: 'a-0', state: 'admitted' }] });

    await userEvent.click(screen.getByTestId('admission-bulk-remove'));
    await userEvent.click(screen.getByTestId('admission-bulk-confirm'));
    const reason = await screen.findByTestId('admission-bulk-blocked-reason');

    expect(reason).toHaveTextContent('Multi-factor authentication is required');
    expect(screen.getByTestId('admission-bulk-remove')).toBeDisabled();
    expect(screen.getByTestId('admission-bulk-remove')).toHaveAttribute('aria-describedby', reason.id);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('disables the actions while a decision is in flight', async () => {
    let answer: (r: Response) => void = () => {};
    fetchWithAuth.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
    const props = renderBar({ selected: [{ id: 'p-0', state: 'proposed' }] });

    await userEvent.click(screen.getByTestId('admission-bulk-dismiss'));
    expect(screen.getByTestId('admission-bulk-dismiss')).toBeDisabled();
    expect(screen.getByTestId('admission-bulk-admit')).toBeDisabled();

    answer(json(200, { results: [{ deviceId: 'p-0', outcome: 'ok' }], groupRevision: 7 }));
    await waitFor(() => expect(props.onDecided).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('admission-bulk-dismiss')).toBeEnabled();
  });

  it('renders nothing when no selected device is in the review list', () => {
    renderBar({ selected: rows(['x-0'], null) });
    expect(screen.queryByRole('group')).toBeNull();
  });
  it('reloads the list when a later batch of a large decision fails, since earlier batches were saved', async () => {
    const many = ids('d', 1500);
    fetchWithAuth
      .mockResolvedValueOnce(json(200, { results: many.slice(0, 1000).map((deviceId) => ({ deviceId, outcome: 'ok' })), groupRevision: 7 }))
      .mockResolvedValueOnce(json(500, { error: 'boom' }));
    const props = renderBar({ selected: rows(many, 'proposed') });

    await userEvent.click(screen.getByTestId('admission-bulk-dismiss'));
    await waitFor(() => expect(props.onRevisionChanged).toHaveBeenCalledTimes(1));
    expect(fetchWithAuth).toHaveBeenCalledTimes(2);
    expect(props.onDecided).not.toHaveBeenCalled();
  });
  it('says how many were decided before a later batch failed', async () => {
    const many = ids('d', 1500);
    fetchWithAuth
      .mockResolvedValueOnce(json(200, { results: many.slice(0, 1000).map((deviceId) => ({ deviceId, outcome: 'ok' })), groupRevision: 7 }))
      .mockResolvedValueOnce(json(500, { error: 'boom' }));
    renderBar({ selected: rows(many, 'proposed') });
    await userEvent.click(screen.getByTestId('admission-bulk-dismiss'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'warning',
      message: expect.stringContaining('1000 dismissed'),
    })));
  });

  it('reloads the list on 409 GROUP_NOT_REVIEWED', async () => {
    fetchWithAuth.mockResolvedValueOnce(json(409, { error: 'not reviewed', code: 'GROUP_NOT_REVIEWED' }));
    const props = renderBar({ selected: rows(['p-1'], 'proposed') });
    await userEvent.click(screen.getByTestId('admission-bulk-dismiss'));
    await waitFor(() => expect(props.onRevisionChanged).toHaveBeenCalledTimes(1));
  });

  it('a failed small decision neither reloads the list nor disables the actions', async () => {
    fetchWithAuth.mockResolvedValueOnce(json(500, { error: 'boom' }));
    const props = renderBar({ selected: rows(['p-1'], 'proposed') });
    await userEvent.click(screen.getByTestId('admission-bulk-dismiss'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(props.onRevisionChanged).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId('admission-bulk-dismiss')).not.toBeDisabled());
    expect(screen.queryByTestId('admission-bulk-blocked-reason')).toBeNull();
  });

});
