import '@/lib/i18n';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ScriptExecutionModal, { type Device } from './ScriptExecutionModal';
import type { Script } from './ScriptList';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError } from '../../lib/runAction';
import type { ScriptExecuteResult } from '../../lib/scriptExecute';

// The group picker reads the signed-in user's partner-wide access; none here.
vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), getAmbientOrgId: () => null, fetchWithAuth: vi.fn(), useAuthStore: (selector: (s: { user: null }) => unknown) => selector({ user: null }) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);

const script: Script = {
  id: 'sc-1',
  name: 'Rotate token',
  language: 'powershell',
  category: 'Maintenance',
  osTypes: ['windows'],
  createdAt: '2026-08-13T00:00:00.000Z',
  updatedAt: '2026-08-13T00:00:00.000Z',
};

const devices: Device[] = [
  { id: 'd-1', hostname: 'ws-01', os: 'windows', status: 'online', siteId: 's-1', siteName: 'HQ' },
];

const groups = [
  { id: 'g-1', name: 'Front desk', type: 'static', filterFieldsUsed: [], deviceCount: 2, siteId: null },
  { id: 'g-2', name: 'Servers', type: 'dynamic', filterFieldsUsed: ['osType'], deviceCount: 2, siteId: null },
];

function respond(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function member(id: string, status = 'online') {
  return { deviceId: id, hostname: `host-${id}`, status, osType: 'windows' };
}

function installFetch(membersByGroup: Record<string, unknown[]>) {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/scripts/group-target/preview') {
      const { target } = JSON.parse(String(init!.body)) as { target: { groupIds: string[] } };
      const rowsOf = (id: string) => (membersByGroup[id] ?? []) as Array<{ deviceId: string }>;
      const count = new Set(target.groupIds.flatMap((id) => rowsOf(id).map((row) => row.deviceId))).size;
      return respond({ data: {
        count,
        previewDigest: count > 0 && count <= 500 ? 'a'.repeat(64) : null,
        maxTargets: 500,
        groups: target.groupIds.map((groupId) => {
          const memberCount = rowsOf(groupId).length;
          return { groupId, count: memberCount, refused: false, execution: { source: 'members', memberCount } };
        }),
        organizations: [],
        osTypes: [],
        outsideSites: 0,
      } });
    }
    if (url.startsWith('/device-groups?') || url === '/device-groups') return respond({ data: groups });
    const match = url.match(/^\/device-groups\/([^/]+)\/devices/);
    if (match) {
      const rows = membersByGroup[match[1]!] ?? [];
      return respond({ data: rows, total: rows.length });
    }
    return respond({}, 404);
  });
}

const admitted = (warnings?: string[]): ScriptExecuteResult => ({
  requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  status: 'queued',
  targets: [{ requestedDeviceId: 'd-1', admission: 'admitted', executionId: 'e-1', commandId: 'c-1', batchId: 'b-1' }],
  ...(warnings ? { warnings } : {}),
});

function renderModal(onExecute = vi.fn().mockResolvedValue(admitted())) {
  render(
    <ScriptExecutionModal script={script} devices={devices} isOpen onClose={vi.fn()} onExecute={onExecute} />,
  );
  return onExecute;
}

async function chooseGroups() {
  fireEvent.click(screen.getByTestId('run-target-mode-groups'));
  return screen.findByTestId('group-checkbox-g-1');
}

describe('ScriptExecutionModal device-group targets (#8599)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installFetch({ 'g-1': [member('d-1'), member('d-2')], 'g-2': [member('d-2'), member('d-3', 'offline')] });
  });

  it('offers a device-group mode and keeps the device picker as the default', () => {
    renderModal();
    expect(screen.getByTestId('run-target-mode-devices').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('run-target-mode-groups').getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByTestId('group-checkbox-g-1')).toBeNull();
  });

  it('sends a groups target (and no device ids) after a confirm that states the group count', async () => {
    const onExecute = renderModal();
    fireEvent.click(await chooseGroups());
    fireEvent.click(screen.getByTestId('group-checkbox-g-2'));
    await waitFor(() => expect(screen.getByTestId('group-summary').textContent).toContain('3'));

    fireEvent.click(screen.getByText('Execute'));
    const confirm = await screen.findByTestId('group-confirm-text');
    expect(confirm.textContent).toContain('2 device groups');
    // d-2 sits in both groups: 3 unique devices, never 4.
    expect(confirm.textContent).toContain('3 unique devices');

    fireEvent.click(await screen.findByText('Confirm Execute'));
    await waitFor(() => expect(onExecute).toHaveBeenCalledTimes(1));
    expect(onExecute).toHaveBeenCalledWith(
      'sc-1',
      { type: 'groups', groupIds: ['g-1', 'g-2'] },
      expect.anything(),
      'system',
    );
  });

  /** From now on the server knows these groups only. A group that is gone: 404 from the preview and from its members. */
  function nowThere(found: typeof groups, change: (url: string) => Response | Promise<Response> | undefined = () => undefined) {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const other = change(url);
      if (other) return other;
      if (url === '/device-groups') return respond({ data: found });
      if (url === '/scripts/group-target/preview') {
        const { target } = JSON.parse(String(init!.body)) as { target: { groupIds: string[] } };
        const groupIds = target.groupIds.filter((id) => !found.some((group) => group.id === id));
        if (groupIds.length > 0) return respond({ error: 'gone', code: 'GROUP_NOT_FOUND', groupIds }, 404);
      }
      return base(url, init);
    });
  }
  const goneText = (name: string) => `This group no longer exists, or you have no access to it: ${name}. It was taken out of your selection.`;
  const executeButton = () => screen.getByRole('button', { name: /^(Confirm )?Execute$/ });
  const ticked = (id: string) => (screen.getByTestId(`group-checkbox-${id}`) as HTMLInputElement).checked;
  async function chosen(...ids: string[]) {
    await chooseGroups();
    for (const id of ids) fireEvent.click(screen.getByTestId(`group-checkbox-${id}`));
    await screen.findByTestId('group-summary');
  }

  it('the question counts and names what is there when it opens, not what was there when the window opened', async () => {
    renderModal();
    await chosen('g-1');
    installFetch({ 'g-1': [member('d-1'), member('d-2'), member('d-3', 'offline')] });
    nowThere([{ ...groups[0]!, name: 'Reception' }]);
    fireEvent.click(executeButton());
    const question = await screen.findByTestId('group-confirm-text');
    expect(question).toHaveTextContent('3 unique devices');
    expect(screen.getByTestId('group-confirm-names')).toHaveTextContent('Reception');
    expect(question).not.toHaveTextContent('could not be read again');
  });

  it('while the groups are read again the button waits: it keeps the focus and takes no second press', async () => {
    const onExecute = renderModal();
    await chosen('g-1');
    let answer: (response: Response) => void = () => {};
    nowThere(groups, (url) => (url === '/device-groups' ? new Promise((resolve) => { answer = resolve; }) : undefined));
    const button = executeButton();
    button.focus();
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    const asked = fetchMock.mock.calls.length;
    fireEvent.click(button);
    await act(async () => {});
    expect(fetchMock.mock.calls.slice(asked).filter(([url]) => url === '/device-groups')).toEqual([]);
    expect(screen.queryByTestId('group-confirm-text')).toBeNull();
    // The list stays on screen.
    expect(ticked('g-1')).toBe(true);
    await act(async () => answer(respond({ data: groups })));
    await screen.findByTestId('group-confirm-text');
    expect(button).toHaveFocus();
    expect(button).not.toHaveAttribute('aria-busy');
    expect(onExecute).not.toHaveBeenCalled();
  });

  it('the question takes no press at once: one made out of impatience must not answer it', async () => {
    const onExecute = renderModal();
    await chosen('g-1');
    vi.useFakeTimers();
    try {
      nowThere(groups, (url) => (url === '/device-groups' ? new Promise((resolve) => { setTimeout(() => resolve(respond({ data: groups })), 300); }) : undefined));
      fireEvent.click(executeButton());
      await act(async () => { await vi.advanceTimersByTimeAsync(310); });
      expect(screen.getByTestId('group-confirm-text')).toBeInTheDocument();
      fireEvent.click(executeButton());
      expect(onExecute).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      fireEvent.click(screen.getByRole('button', { name: 'Confirm Execute' }));
      expect(onExecute).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['the list', '/device-groups', true],
    ['the count', '/scripts/group-target/preview', true],
    // The names and the count are of now, so the question says nothing else.
    ['the members', '/device-groups/g-1/devices', false],
  ])('the button does not wait without end when %s never answers', async (_what, silent, said) => {
    renderModal();
    await chosen('g-1');
    vi.useFakeTimers();
    try {
      nowThere(groups, (url) => (url === silent ? new Promise(() => {}) : undefined));
      fireEvent.click(executeButton());
      await act(async () => { await vi.advanceTimersByTimeAsync(9000); });
      expect(screen.queryByTestId('group-confirm-text')).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(screen.getByTestId('group-confirm-text').textContent?.includes('could not be read again')).toBe(said);
      expect(screen.getByRole('button', { name: 'Confirm Execute' })).not.toHaveAttribute('aria-disabled');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['another choice', () => fireEvent.click(screen.getByTestId('group-checkbox-g-2'))],
    ['the other way to choose', () => fireEvent.click(screen.getByTestId('run-target-mode-devices'))],
  ])('an answer that arrives after %s opens no question', async (_what, change) => {
    renderModal();
    await chosen('g-1');
    let answer: (response: Response) => void = () => {};
    nowThere(groups, (url) => (url === '/device-groups' ? new Promise((resolve) => { answer = resolve; }) : undefined));
    fireEvent.click(executeButton());
    change();
    await act(async () => answer(respond({ data: groups })));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(screen.queryByTestId('group-confirm-text')).toBeNull();
    expect(executeButton()).not.toHaveAttribute('aria-busy');
  });

  it.each([
    ['the list', '/device-groups'],
    ['the count', '/scripts/group-target/preview'],
  ])('when %s cannot be read again the question says so, and the run can still be sent', async (_what, failing) => {
    const onExecute = renderModal();
    await chosen('g-1');
    nowThere(groups, (url) => (url === failing ? respond({ error: 'boom' }, 500) : undefined));
    fireEvent.click(executeButton());
    const question = await screen.findByTestId('group-confirm-text');
    expect(question).toHaveTextContent('The selected groups could not be read again and may have changed. The server decides which devices the script runs on.');
    expect(screen.getByTestId('group-confirm-names')).toHaveTextContent('Front desk');
    // What was read before stays to choose from.
    expect(ticked('g-1')).toBe(true);
    fireEvent.click(await screen.findByText('Confirm Execute'));
    await waitFor(() => expect(onExecute).toHaveBeenCalledWith('sc-1', { type: 'groups', groupIds: ['g-1'] }, expect.anything(), 'system'));
  });

  it('a group that is gone is taken out and named before the question; the others go on', async () => {
    const onExecute = renderModal();
    await chosen('g-1', 'g-2');
    nowThere(groups.slice(0, 1));
    const button = executeButton();
    button.focus();
    fireEvent.click(button);
    expect((await screen.findByTestId('script-execute-error')).textContent).toBe(goneText('Servers'));
    expect(screen.queryByTestId('group-confirm-text')).toBeNull();
    expect(screen.queryByTestId('group-checkbox-g-2')).toBeNull();
    expect(ticked('g-1')).toBe(true);
    expect(button).toHaveFocus();
    fireEvent.click(button);
    expect(await screen.findByTestId('group-confirm-text')).toHaveTextContent('on 1 device group');
    expect(screen.queryByTestId('script-execute-error')).toBeNull();
    fireEvent.click(await screen.findByText('Confirm Execute'));
    await waitFor(() => expect(onExecute).toHaveBeenCalledWith('sc-1', { type: 'groups', groupIds: ['g-1'] }, expect.anything(), 'system'));
  });

  it('the only group is gone: nothing is left to run on, and choosing another clears the text', async () => {
    renderModal();
    await chosen('g-2');
    nowThere(groups.slice(0, 1));
    fireEvent.click(executeButton());
    expect((await screen.findByTestId('script-execute-error')).textContent).toBe(goneText('Servers'));
    expect(executeButton()).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByTestId('group-checkbox-g-1'));
    expect(screen.queryByTestId('script-execute-error')).toBeNull();
  });

  it('a group that the server refuses at the run is taken out and named, and it leaves the list', async () => {
    const onExecute = vi.fn().mockRejectedValueOnce(new ActionError('x', 404, 'GROUP_NOT_FOUND', { groupIds: ['g-2'] }));
    renderModal(onExecute);
    await chosen('g-1', 'g-2');
    fireEvent.click(executeButton());
    const confirm = await screen.findByText('Confirm Execute');
    nowThere(groups.slice(0, 1));
    fireEvent.click(confirm);
    expect((await screen.findByTestId('script-execute-error')).textContent).toBe(goneText('Servers'));
    await waitFor(() => expect(screen.queryByTestId('group-checkbox-g-2')).toBeNull());
    expect(ticked('g-1')).toBe(true);
    expect(screen.getByTestId('script-execute-error')).toBeInTheDocument();
  });

  it('what was chosen while the run was sent stays when the server refuses another group', async () => {
    let refuse: (reason: unknown) => void = () => {};
    renderModal(vi.fn(() => new Promise<never>((_resolve, reject) => { refuse = reject; })) as never);
    await chosen('g-1', 'g-2');
    fireEvent.click(executeButton());
    fireEvent.click(await screen.findByText('Confirm Execute'));
    fireEvent.click(screen.getByTestId('group-checkbox-g-1'));
    nowThere(groups.slice(0, 1));
    await act(async () => refuse(new ActionError('x', 404, 'GROUP_NOT_FOUND', { groupIds: ['g-2'] })));
    expect(screen.getByTestId('script-execute-error').textContent).toBe(goneText('Servers'));
    expect(ticked('g-1')).toBe(false);
  });

  it('a refusal that names no group says so without a button that is not there', async () => {
    renderModal(vi.fn().mockRejectedValueOnce(new ActionError('x', 404, 'GROUP_NOT_FOUND', {})));
    await chosen('g-1');
    fireEvent.click(executeButton());
    fireEvent.click(await screen.findByText('Confirm Execute'));
    expect((await screen.findByTestId('script-execute-error')).textContent)
      .toBe('1 selected group no longer exists or is not accessible. Check the selected groups and try again.');
    expect(ticked('g-1')).toBe(true);
  });

  it('a group that goes from the list while the question is open is taken out at the answer, and nothing is sent', async () => {
    const onExecute = renderModal();
    await chosen('g-1', 'g-2');
    const base = fetchMock.getMockImplementation()!;
    // The window mounts its list again and cannot read it.
    nowThere(groups, (url) => (url === '/device-groups' ? respond({}, 500) : undefined));
    fireEvent.click(screen.getByTestId('run-target-mode-devices'));
    fireEvent.click(screen.getByTestId('run-target-mode-groups'));
    await screen.findByTestId('group-list-error');
    fireEvent.click(executeButton());
    await screen.findByTestId('group-confirm-text');
    fetchMock.mockImplementation(base);
    nowThere(groups.slice(0, 1));
    fireEvent.click(screen.getByTestId('group-list-retry'));
    await screen.findByTestId('group-checkbox-g-1');
    await act(async () => {});
    fireEvent.click(await screen.findByText('Confirm Execute'));
    expect(screen.getByTestId('script-execute-error').textContent).toBe(goneText('Servers'));
    expect(screen.queryByTestId('group-confirm-text')).toBeNull();
    expect(onExecute).not.toHaveBeenCalled();
  });

  it('blocks execute when no group is selected', async () => {
    renderModal();
    await chooseGroups();
    expect((screen.getByText('Execute').closest('button') as HTMLButtonElement).getAttribute('aria-disabled')).toBe('true');
  });

  it('disables submit and names the count when the groups exceed the 500-device cap', async () => {
    const big = Array.from({ length: 501 }, (_, i) => member(`b-${i}`));
    installFetch({ 'g-1': big });
    const onExecute = renderModal();
    fireEvent.click(await chooseGroups());

    const over = await screen.findByTestId('group-over-cap');
    expect(over.textContent).toContain('501');
    expect(over.textContent).toContain('500');
    expect((screen.getByText('Execute').closest('button') as HTMLButtonElement).getAttribute('aria-disabled')).toBe('true');
    expect(onExecute).not.toHaveBeenCalled();
  });

  /** The preview says otherwise than the member lists, or a member list fails. */
  function override(part: Record<string, unknown>, { failMembers = false } = {}) {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (failMembers && /^\/device-groups\/[^/]+\/devices/.test(url)) return respond({ error: 'boom' }, 500);
      const response = await base(url, init);
      if (url !== '/scripts/group-target/preview') return response;
      const { data } = (await response.json()) as { data: Record<string, unknown> };
      return respond({ data: { ...data, ...part } });
    });
  }

  it("takes the limit of the server's answer, in the check and in the text", async () => {
    override({ count: 3, maxTargets: 2, previewDigest: null });
    renderModal();
    fireEvent.click(await chooseGroups());
    const over = await screen.findByTestId('group-over-cap');
    expect(over.textContent).toContain('3 unique devices, above the limit of 2');
    expect((screen.getByText('Execute').closest('button') as HTMLButtonElement).getAttribute('aria-disabled')).toBe('true');
  });

  it('allows more than 500 devices when the server takes more', async () => {
    override({ count: 600, maxTargets: 1000 });
    renderModal();
    fireEvent.click(await chooseGroups());
    await waitFor(() => expect(screen.getByTestId('group-summary').textContent).toContain('600'));
    expect(screen.queryByTestId('group-over-cap')).toBeNull();
    expect((screen.getByText('Execute').closest('button') as HTMLButtonElement).getAttribute('aria-disabled')).toBeNull();
  });

  it('is off over the limit also when a member list fails', async () => {
    override({ count: 812, previewDigest: null }, { failMembers: true });
    renderModal();
    fireEvent.click(await chooseGroups());
    expect((await screen.findByTestId('group-over-cap')).textContent).toContain('812');
    expect(screen.getByTestId('group-summary-retry')).toBeTruthy();
    expect((screen.getByText('Execute').closest('button') as HTMLButtonElement).getAttribute('aria-disabled')).toBe('true');
  });

  it('is off, with the reason, when the run would reach no device', async () => {
    override({ count: 0, previewDigest: null, outsideSites: 2 });
    renderModal();
    fireEvent.click(await chooseGroups());
    expect((await screen.findByTestId('group-no-devices')).textContent).toBe('The selected groups have no devices you can run a script on.');
    expect((screen.getByText('Execute').closest('button') as HTMLButtonElement).getAttribute('aria-disabled')).toBe('true');
  });

  it('does not block overlapping groups whose raw sum exceeds 500 but whose unique count does not', async () => {
    const a = Array.from({ length: 300 }, (_, i) => member(`x-${i}`));
    const b = Array.from({ length: 300 }, (_, i) => member(`x-${i + 100}`)); // 200 overlap -> 400 unique
    installFetch({ 'g-1': a, 'g-2': b });
    renderModal();
    fireEvent.click(await chooseGroups());
    fireEvent.click(screen.getByTestId('group-checkbox-g-2'));
    await waitFor(() => expect(screen.getByTestId('group-summary').textContent).toContain('400'));
    expect(screen.queryByTestId('group-over-cap')).toBeNull();
    expect((screen.getByText('Execute').closest('button') as HTMLButtonElement).getAttribute('aria-disabled')).toBeNull();
  });

  it('allows exactly 500 unique devices', async () => {
    installFetch({ 'g-1': Array.from({ length: 500 }, (_, i) => member(`e-${i}`)) });
    renderModal();
    fireEvent.click(await chooseGroups());
    await waitFor(() => expect(screen.getByTestId('group-summary').textContent).toContain('500'));
    expect(screen.queryByTestId('group-over-cap')).toBeNull();
  });

  it('closes the confirm step when the mode or the group selection changes', async () => {
    renderModal();
    fireEvent.click(await chooseGroups());
    await waitFor(() => expect(screen.getByTestId('group-summary')).toBeTruthy());
    fireEvent.click(screen.getByText('Execute'));
    expect(await screen.findByTestId('group-confirm-text')).toBeTruthy();
    fireEvent.click(screen.getByTestId('group-checkbox-g-2'));
    expect(screen.queryByTestId('group-confirm-text')).toBeNull();
  });

  it('keeps the modal open when a fully admitted group run carries server warnings', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const onClose = vi.fn();
      const onExecute = vi.fn().mockResolvedValue(admitted(['Device group g-9 was excluded']));
      render(<ScriptExecutionModal script={script} devices={devices} isOpen onClose={onClose} onExecute={onExecute} />);
      fireEvent.click(await chooseGroups());
      await waitFor(() => expect(screen.getByTestId('group-summary')).toBeTruthy());
      fireEvent.click(screen.getByText('Execute'));
      fireEvent.click(await screen.findByText('Confirm Execute'));
      await screen.findByTestId('script-execute-warnings');
      await vi.advanceTimersByTimeAsync(3000);
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders a server TOO_MANY_TARGETS rejection as a readable sentence with the count', async () => {
    const onExecute = vi.fn().mockRejectedValue(
      new ActionError('too many', 400, 'TOO_MANY_TARGETS', {
        count: 612,
        perGroupCounts: [{ id: 'g-1', memberCount: 612 }],
      }),
    );
    renderModal(onExecute);
    fireEvent.click(await chooseGroups());
    await waitFor(() => expect(screen.getByTestId('group-summary')).toBeTruthy());
    fireEvent.click(screen.getByText('Execute'));
    fireEvent.click(await screen.findByText('Confirm Execute'));

    const alert = await screen.findByTestId('script-execute-error');
    expect(alert.textContent).toContain('612');
    expect(alert.textContent).toContain('500');
    expect(alert.textContent).toContain('Front desk (612)');
  });

  it('renders a NO_TARGETS rejection', async () => {
    renderModal(vi.fn().mockRejectedValueOnce(new ActionError('x', 400, 'NO_TARGETS', { warnings: ['Group g-9 was left out.'] })));
    fireEvent.click(await chooseGroups());
    await waitFor(() => expect(screen.getByTestId('group-summary')).toBeTruthy());
    fireEvent.click(screen.getByText('Execute'));
    fireEvent.click(await screen.findByText('Confirm Execute'));
    expect(await screen.findByTestId('script-execute-error')).toHaveTextContent('Group g-9 was left out.');
  });

  it('shows server warnings from a successful group run (e.g. a refused group)', async () => {
    const onExecute = vi.fn().mockResolvedValue(admitted(['Device group g-9 was excluded from this execution target']));
    renderModal(onExecute);
    fireEvent.click(await chooseGroups());
    await waitFor(() => expect(screen.getByTestId('group-summary')).toBeTruthy());
    fireEvent.click(screen.getByText('Execute'));
    fireEvent.click(await screen.findByText('Confirm Execute'));

    const warnings = await screen.findByTestId('script-execute-warnings');
    expect(warnings.textContent).toContain('Device group g-9 was excluded');
  });

  it('labels admitted targets by hostname when the run came from groups', async () => {
    const onExecute = vi.fn().mockResolvedValue({
      ...admitted(),
      targets: [{ requestedDeviceId: 'd-2', admission: 'admitted', executionId: 'e-1' }],
    });
    renderModal(onExecute);
    fireEvent.click(await chooseGroups());
    await waitFor(() => expect(screen.getByTestId('group-summary')).toBeTruthy());
    fireEvent.click(screen.getByText('Execute'));
    fireEvent.click(await screen.findByText('Confirm Execute'));
    expect(await screen.findByText('host-d-2')).toBeTruthy();
  });

  it('still sends a plain device-id array in device mode', async () => {
    const onExecute = renderModal();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByText('Execute'));
    fireEvent.click(await screen.findByText('Confirm Execute'));
    await waitFor(() => expect(onExecute).toHaveBeenCalledWith('sc-1', ['d-1'], expect.anything(), 'system'));
  });
});
