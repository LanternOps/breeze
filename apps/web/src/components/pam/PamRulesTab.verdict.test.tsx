import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PamRulesTab from './PamRulesTab';
import { UnsavedFormsContext } from '../settings/unsavedForms';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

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
const verdict = (value: string) => answer({ config: { defaultUnmatchedVerdict: value } });
const puts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT');
const configReads = () => fetchMock.mock.calls.filter(([url, init]) => url === '/pam/config' && !init?.method);

let getConfig: () => Response | Promise<Response>;
let putConfig: () => Response | Promise<Response>;

beforeEach(() => {
  vi.clearAllMocks();
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizations: [{ id: 'org-1', name: 'Acme' }] as never, organizationsLoaded: true, error: null });
  getConfig = () => verdict('require_approval');
  putConfig = () => answer({ success: true });
  fetchMock.mockImplementation(async (input, init) => {
    if (String(input) === '/pam/config') return init?.method === 'PUT' ? putConfig() : getConfig();
    return answer({ rules: [], signerGroups: [], data: [] });
  });
});

const select = () => screen.findByTestId('pam-default-unmatched-verdict');
const save = () => screen.getByTestId('pam-default-verdict-save');
const discard = () => screen.getByTestId('pam-default-verdict-discard');
const idle = () => waitFor(() => expect(screen.getByTestId('pam-default-unmatched-verdict')).not.toHaveAttribute('aria-disabled'));

describe('A save of the default verdict whose answer is lost', () => {
  it.each([
    ['no answer', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a 502', () => answer({ error: 'x' }, 502)],
  ])('after %s the setting is read again: what the server saved is what Discard goes back to', async (_name, lost) => {
    const user = userEvent.setup();
    render(<PamRulesTab />);
    await user.selectOptions(await select(), 'auto_deny');
    putConfig = lost;
    getConfig = () => verdict('auto_deny');
    await user.click(save());
    await waitFor(() => expect(configReads()).toHaveLength(2));
    await idle();
    expect(await select()).toHaveValue('auto_deny');
    // It is saved: there is nothing to save or to discard, and the old verdict does not come back.
    expect(save()).toHaveAttribute('aria-disabled', 'true');
    await user.click(discard());
    expect(await select()).toHaveValue('auto_deny');
  });

  it('when the server did not save, the draft stays and can be sent again or discarded', async () => {
    const user = userEvent.setup();
    render(<PamRulesTab />);
    await user.selectOptions(await select(), 'auto_deny');
    putConfig = () => answer({ error: 'x' }, 500);
    await user.click(save());
    await waitFor(() => expect(configReads()).toHaveLength(2));
    await idle();
    expect(await select()).toHaveValue('auto_deny');
    expect(save()).toHaveAttribute('aria-disabled', 'false');
    expect(save()).toHaveFocus();
    await user.click(discard());
    expect(await select()).toHaveValue('require_approval');
  });

  it('a refusal changed nothing, so nothing is read again', async () => {
    const user = userEvent.setup();
    render(<PamRulesTab />);
    await user.selectOptions(await select(), 'auto_deny');
    putConfig = () => answer({ error: 'x' }, 403);
    await user.click(save());
    await idle();
    expect(configReads()).toHaveLength(1);
    expect(await select()).toHaveValue('auto_deny');
  });

  it('when the setting cannot be read either, no old verdict is claimed until Retry brings it', async () => {
    const register = vi.fn();
    const held = () => register.mock.lastCall?.[1];
    const user = userEvent.setup();
    render(<UnsavedFormsContext.Provider value={register}><PamRulesTab /></UnsavedFormsContext.Provider>);
    await user.selectOptions(await select(), 'auto_deny');
    putConfig = () => answer({ error: 'x' }, 503);
    getConfig = () => answer({ error: 'x' }, 503);
    await user.click(save());
    const retry = await screen.findByTestId('pam-default-verdict-unsure-retry');
    await idle();
    expect(discard()).toHaveAttribute('aria-disabled', 'true');
    await user.click(discard());
    expect(await select()).toHaveValue('auto_deny');
    // The former value is a choice like any other: it may have to be sent to come back.
    await user.selectOptions(await select(), 'require_approval');
    expect(save()).toHaveAttribute('aria-disabled', 'false');
    expect(held()).toBe(true);
    await user.selectOptions(await select(), 'auto_deny');

    let settle!: (r: Response) => void;
    getConfig = () => new Promise((resolve) => { settle = resolve; });
    await user.click(retry);
    // A save in the meantime would be undone on screen by the older answer.
    await user.click(save());
    expect(puts()).toHaveLength(1);
    await act(async () => settle(verdict('auto_deny')));
    await waitFor(() => expect(screen.queryByTestId('pam-default-verdict-unsure')).toBeNull());
    expect(await select()).toHaveValue('auto_deny');
    expect(save()).toHaveAttribute('aria-disabled', 'true');
    expect(held()).toBe(false);
  });
});

describe('Retry of the default verdict keeps the focus', () => {
  it('on Retry when it fails again, and in the setting once it is read', async () => {
    getConfig = () => answer({ error: 'x' }, 500);
    const user = userEvent.setup();
    render(<PamRulesTab />);
    const retry = () => screen.findByTestId('pam-default-verdict-retry');
    (await retry()).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(configReads()).toHaveLength(2));
    await waitFor(() => expect(screen.getByTestId('pam-default-verdict-retry')).toHaveFocus());

    let settle!: (r: Response) => void;
    getConfig = () => new Promise((resolve) => { settle = resolve; });
    await user.keyboard('{Enter}');
    expect(await screen.findByTestId('pam-default-verdict-loading')).toBeInTheDocument();
    const region = screen.getByRole('group', { name: 'Default verdict' });
    await waitFor(() => expect(region).toHaveFocus());
    await act(async () => settle(verdict('auto_deny')));
    expect(await select()).toHaveValue('auto_deny');
    expect(region).toHaveFocus();
    expect(region).toContainElement(await select());
    await user.tab();
    expect(await select()).toHaveFocus();
  });

  it('after the Retry beside a choice that may be saved', async () => {
    const user = userEvent.setup();
    render(<PamRulesTab />);
    await user.selectOptions(await select(), 'auto_deny');
    putConfig = () => answer({ error: 'x' }, 503);
    getConfig = () => answer({ error: 'x' }, 503);
    await user.click(save());
    const retry = await screen.findByTestId('pam-default-verdict-unsure-retry');
    await idle();
    getConfig = () => verdict('auto_deny');
    retry.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByTestId('pam-default-verdict-unsure')).toBeNull());
    await waitFor(() => expect(screen.getByRole('group', { name: 'Default verdict' })).toHaveFocus());
  });
});
