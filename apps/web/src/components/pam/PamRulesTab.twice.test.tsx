import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PamRulesTab from './PamRulesTab';
import type { PamRule } from './types';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { onDesktop } from './desktopTestKit';

onDesktop();

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (pick: (s: unknown) => unknown) => pick({ user: { permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const answer = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: async () => body }) as unknown as Response;
const patches = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH')
  .map(([url, init]) => `${String(url).split('/').pop()} ${init!.body as string}`);

const at = '2026-06-10T00:00:00.000Z';
const rule = (id: string, over: Partial<PamRule> = {}): PamRule => ({
  id, name: `Rule ${id}`, orgId: 'org-1', enabled: true, priority: 10, matchSigner: 'Example', verdict: 'require_approval', createdAt: at, updatedAt: at, ...over,
});

let rules: PamRule[];
/** Held answers, oldest first. */
let held: ((r: Response) => void)[];
let holdReads: boolean;
const hold = () => new Promise<Response>((resolve) => { held.push(resolve); });
const settle = (r: Response) => act(async () => held.shift()!(r));

beforeEach(() => {
  vi.clearAllMocks();
  rules = [rule('a'), rule('b')];
  held = [];
  holdReads = false;
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizations: [{ id: 'org-1', name: 'Acme' }] as never, organizationsLoaded: true, error: null });
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (init?.method === 'PATCH') return hold();
    if (url === '/pam/config') return answer({ config: { defaultUnmatchedVerdict: 'require_approval' } });
    if (url.startsWith('/pam/rules')) return holdReads ? hold() : answer({ rules });
    return answer({ signerGroups: [], data: [] });
  });
});

describe('A second press on a rule while the first one waits', () => {
  const toggle = (id: string) => screen.findByRole('switch', { name: `Enabled: Rule ${id}` });

  it('of its switch sends nothing until the list shows the new state, and the switch keeps the focus', async () => {
    const user = userEvent.setup();
    render(<PamRulesTab />);
    (await toggle('a')).focus();
    await user.keyboard('{Enter}{Enter}');
    expect(patches()).toEqual(['a {"enabled":false}']);
    expect(await toggle('a')).toHaveFocus();
    // Another rule does not wait for this one.
    await user.click(await toggle('b'));
    expect(patches()).toEqual(['a {"enabled":false}', 'b {"enabled":false}']);

    (await toggle('a')).focus();
    holdReads = true;
    await settle(answer({ success: true }));
    // Saved, but the list still says "on": a press now would send the same again.
    await user.keyboard('{Enter}');
    expect(patches()).toHaveLength(2);
    rules = [rule('a', { enabled: false }), rule('b')];
    held.shift();
    await settle(answer({ rules }));
    await waitFor(async () => expect(await toggle('a')).toHaveAttribute('aria-checked', 'false'));
    await user.keyboard('{Enter}');
    expect(patches().at(-1)).toBe('a {"enabled":true}');
    expect(await toggle('a')).toHaveFocus();
  });

  it('of its switch: it says that it waits, alone among the rules, until the list shows the change', async () => {
    const user = userEvent.setup();
    render(<PamRulesTab />);
    expect(await toggle('a')).not.toHaveAttribute('aria-disabled');
    await user.click(await toggle('a'));
    expect(await toggle('a')).toHaveAttribute('aria-disabled', 'true');
    expect(await toggle('a')).toBeEnabled();
    expect(await toggle('a')).toHaveFocus();
    expect(await toggle('b')).not.toHaveAttribute('aria-disabled');
    holdReads = true;
    await settle(answer({ success: true }));
    expect(await toggle('a')).toHaveAttribute('aria-disabled', 'true');
    await settle(answer({ rules: [rule('a', { enabled: false }), rule('b')] }));
    expect(await toggle('a')).not.toHaveAttribute('aria-disabled');
    // A refusal ends the waiting as well.
    await user.click(await toggle('a'));
    expect(await toggle('a')).toHaveAttribute('aria-disabled', 'true');
    await settle(answer({ error: 'x' }, 500));
    expect(await toggle('a')).not.toHaveAttribute('aria-disabled');
  });

  it('of its switch counts again after a failure', async () => {
    const user = userEvent.setup();
    render(<PamRulesTab />);
    await user.click(await toggle('a'));
    await settle(answer({ error: 'x' }, 500));
    await user.click(await toggle('a'));
    expect(patches()).toHaveLength(2);
  });

  it('of its switch counts again when the list cannot be read after the change', async () => {
    const user = userEvent.setup();
    render(<PamRulesTab />);
    await user.click(await toggle('a'));
    holdReads = true;
    await settle(answer({ success: true }));
    await settle(answer({ error: 'x' }, 500));
    await user.click(await toggle('a'));
    expect(patches()).toHaveLength(2);
  });

  it('of Re-approve sends nothing, and says that it waits without losing the focus', async () => {
    rules = [rule('a', { suspendedVerdict: 'auto_approve' })];
    const user = userEvent.setup();
    render(<PamRulesTab />);
    const button = await screen.findByRole('button', { name: 'Re-approve: Rule a' });
    expect(button).not.toHaveAttribute('aria-disabled');
    button.focus();
    await user.keyboard('{Enter}{Enter}');
    expect(patches()).toEqual(['a {"reapprove":true}']);
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveFocus();
    await settle(answer({ error: 'x' }, 500));
    expect(button).not.toHaveAttribute('aria-disabled');
    expect(button).toHaveFocus();
  });
});
