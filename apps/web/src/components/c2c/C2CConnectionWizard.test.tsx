import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { expectReady, expectWaiting, held } from '../../testUtils/waitingButton';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));

import { fetchWithAuth } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';
import C2CConnectionWizard from './C2CConnectionWizard';
import { leavingAsks } from '@/__tests__/leavingAsks';

const fetchMock = vi.mocked(fetchWithAuth);

describe('C2CConnectionWizard (Cloud Backup, a hidden feature)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({ platformAppAvailable: false }),
    } as unknown as Response);
  });

  it('not previewed: renders nothing and never requests the c2c API', async () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
    const { container } = render(<C2CConnectionWizard orgId="org-1" onClose={vi.fn()} onComplete={vi.fn()} />);

    expect(container.innerHTML).toBe('');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('previewed: mounts and checks the platform app configuration', async () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['c2c_backup'] });
    render(<C2CConnectionWizard orgId="org-1" onClose={vi.fn()} onComplete={vi.fn()} />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/c2c/m365/config', expect.objectContaining({ orgIdOverride: 'org-1' })));
  });
});

describe('C2CConnectionWizard: the check for the platform app', () => {
  const reply = (body: unknown, status = 200) =>
    ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(body) }) as unknown as Response;
  const next = () => fireEvent.click(screen.getByRole('button', { name: /Next/ }));

  beforeEach(() => {
    vi.clearAllMocks();
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['c2c_backup'] });
  });

  it.each([
    ['an error answer', () => Promise.resolve(reply({ error: 'away' }, 500))],
    ['no answer', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['an answer without the field', () => Promise.resolve(reply({ hello: 'gateway' }))],
  ])('says that it failed after %s, and Retry brings Grant Access back', async (_name, failing) => {
    fetchMock.mockImplementation(failing);
    render(<C2CConnectionWizard orgId="org-1" onClose={vi.fn()} onComplete={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Microsoft 365/ }));
    expect((await screen.findByTestId('c2c-platform-check-error')).textContent).toContain('could not be checked');

    fetchMock.mockImplementation(async () => reply({ platformAppAvailable: true }));
    fireEvent.click(screen.getByTestId('c2c-platform-check-retry'));
    await waitFor(() => expect(screen.queryByTestId('c2c-platform-check-error')).toBeNull());
    next();
    expect(screen.getByText('One-click Microsoft 365 integration')).toBeTruthy();
  });

  it('keeps the manual form, its text and the error when the check failed, and offers the switch after a Retry', async () => {
    fetchMock.mockImplementation(async () => reply({ error: 'away' }, 500));
    render(<C2CConnectionWizard orgId="org-1" onClose={vi.fn()} onComplete={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Microsoft 365/ }));
    await screen.findByTestId('c2c-platform-check-error');
    next();
    fireEvent.change(screen.getByPlaceholderText('Application (client) ID'), { target: { value: 'my-app' } });
    expect(screen.getByTestId('c2c-platform-check-error')).toBeTruthy();

    fetchMock.mockImplementation(async () => reply({ platformAppAvailable: true }));
    fireEvent.click(screen.getByTestId('c2c-platform-check-retry'));
    await screen.findByRole('button', { name: /Switch to one-click Grant Access/ });
    expect((screen.getByPlaceholderText('Application (client) ID') as HTMLInputElement).value).toBe('my-app');
  });

  it('says nothing about a failure when the instance has no platform app', async () => {
    fetchMock.mockImplementation(async () => reply({ platformAppAvailable: false }));
    render(<C2CConnectionWizard orgId="org-1" onClose={vi.fn()} onComplete={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Microsoft 365/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    next();
    expect(screen.queryByTestId('c2c-platform-check-error')).toBeNull();
    expect(screen.getByPlaceholderText('Application (client) ID')).toBeTruthy();
  });
});

describe('C2CConnectionWizard: Save', () => {
  const reply = (body: unknown, status = 200) =>
    ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(body) }) as unknown as Response;
  let save: () => Promise<Response>;
  const posts = () => fetchMock.mock.calls.filter(([, options]) => options?.method === 'POST');
  const toSave = async () => {
    const onComplete = vi.fn();
    const onReload = vi.fn();
    render(<C2CConnectionWizard orgId="org-1" onClose={vi.fn()} onComplete={onComplete} onReload={onReload} />);
    const next = () => fireEvent.click(screen.getByRole('button', { name: /Next/ }));
    fireEvent.click(screen.getByRole('button', { name: /Google/ }));
    next();
    for (const box of Array.from(document.querySelectorAll('input'))) fireEvent.change(box, { target: { value: 'abc' } });
    next();
    fireEvent.click(screen.getAllByRole('checkbox')[0]!);
    next();
    const button = screen.getByRole('button', { name: /Save/ });
    fireEvent.click(button);
    fireEvent.click(button);
    return { onComplete, onReload };
  };
  beforeEach(() => {
    vi.clearAllMocks();
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['c2c_backup'] });
    fetchMock.mockImplementation((_url, options) =>
      (options?.method === 'POST' ? save() : Promise.resolve(reply({ platformAppAvailable: false }))));
  });

  it('sends one request and closes', async () => {
    save = async () => reply({ id: 'c' }, 201);
    const { onComplete } = await toSave();
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(posts()).toHaveLength(1);
  });

  it('shows the message of the server after a refusal', async () => {
    save = async () => reply({ error: 'The secret is too short' }, 400);
    const { onComplete, onReload } = await toSave();
    expect(await screen.findByText('The secret is too short')).toBeTruthy();
    expect(onComplete).not.toHaveBeenCalled();
    expect(onReload).not.toHaveBeenCalled();
  });

  it('says that the result is not known when no answer came, and has the list read again', async () => {
    save = () => Promise.reject(new TypeError('Failed to fetch'));
    const { onComplete, onReload } = await toSave();
    expect(await screen.findByText(/is not known/)).toBeTruthy();
    expect(screen.queryByText('Failed to fetch')).toBeNull();
    expect(onReload).toHaveBeenCalledTimes(1);
    expect(onComplete).not.toHaveBeenCalled();
    expect(posts()).toHaveLength(1);
  });
});

describe('C2CConnectionWizard: what is sent, and answers that come late', () => {
  const reply = (body: unknown, status = 200) =>
    ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(body) }) as unknown as Response;
  const next = () => fireEvent.click(screen.getByRole('button', { name: /Next/ }));
  const pick = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }));
  const calls = (part: string) => fetchMock.mock.calls.filter(([url]) => String(url).startsWith(part));
  let platform: boolean;
  let post: () => Promise<Response>;
  let consent: () => Promise<Response>;
  beforeEach(() => {
    vi.clearAllMocks();
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['c2c_backup'] });
    platform = false;
    post = async () => reply({ id: 'c' }, 201);
    consent = async () => reply({ error: 'no consent today' }, 400);
    fetchMock.mockImplementation((input, options) => {
      if (options?.method === 'POST') return post();
      return String(input).startsWith('/c2c/m365/consent-url') ? consent() : Promise.resolve(reply({ platformAppAvailable: platform }));
    });
  });
  const draw = () => {
    const props = { onClose: vi.fn(), onComplete: vi.fn(), onReload: vi.fn() };
    return { ...props, ...render(<C2CConnectionWizard orgId="org-1" {...props} />) };
  };
  const credentials = () => {
    fireEvent.change(screen.getByPlaceholderText('Application (client) ID'), { target: { value: 'app' } });
    fireEvent.change(document.querySelector('input[type="password"]')!, { target: { value: 'pw' } });
  };
  const toGrant = async () => {
    platform = true;
    const drawn = draw();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await act(async () => {});
    pick(/Microsoft 365/);
    next();
    fireEvent.click(screen.getAllByRole('checkbox')[1]!);
    next();
    pick(/Grant Access with Microsoft/);
    return drawn;
  };

  it('sends nothing of one provider for the other, and goes to the organization of the page', async () => {
    draw();
    pick(/Microsoft 365/);
    next();
    credentials();
    fireEvent.change(screen.getByPlaceholderText(/^xxxxxxxx-/), { target: { value: 'tenant-1' } });
    next();
    fireEvent.click(screen.getAllByRole('checkbox')[1]!);
    for (let i = 0; i < 2; i += 1) pick(/Back/);
    pick(/Google/);
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    next();
    // The application and its secret belong to the other provider too.
    expect((screen.getByPlaceholderText('Application (client) ID') as HTMLInputElement).value).toBe('');
    credentials();
    next();
    expect(screen.getAllByRole('checkbox').every((box) => !(box as HTMLInputElement).checked)).toBe(true);
    fireEvent.click(screen.getAllByRole('checkbox')[0]!);
    next();
    pick(/Save/);
    await waitFor(() => expect(calls('/c2c/connections')).toHaveLength(1));
    const [, options] = calls('/c2c/connections')[0]!;
    expect(options).toMatchObject({ method: 'POST', orgIdOverride: 'org-1' });
    expect(JSON.parse(String(options!.body))).toEqual({
      provider: 'google_workspace', displayName: 'Google Workspace', clientId: 'app', clientSecret: 'pw', scopes: 'gmail', authMethod: 'manual',
    });
  });

  it('keeps what was entered when the same provider is pressed again', () => {
    draw();
    pick(/Google/);
    next();
    credentials();
    pick(/Back/);
    pick(/Google/);
    next();
    expect((screen.getByPlaceholderText('Application (client) ID') as HTMLInputElement).value).toBe('app');
  });

  it('asks for the consent link in the organization of the page', async () => {
    await toGrant();
    expect(await screen.findByText('no consent today')).toBeTruthy();
    expect(calls('/c2c/m365/consent-url')).toHaveLength(1);
    expect(calls('/c2c/m365/consent-url')[0]![1]).toMatchObject({ orgIdOverride: 'org-1' });
  });

  it.each([
    ['leads away while the wizard is open', false, '#to-microsoft'],
    ['does not lead away once the wizard was closed', true, ''],
  ])('a consent link %s', async (_name, closed, hash) => {
    window.location.hash = '';
    let resolve!: (r: Response) => void;
    consent = () => new Promise((r) => { resolve = r; });
    const { unmount } = await toGrant();
    // What was entered goes with the person to Microsoft: the wizard's own next step.
    expect(leavingAsks()).toBe(false);
    if (closed) unmount();
    await act(async () => resolve(reply({ url: '#to-microsoft' })));
    expect(window.location.hash).toBe(hash);
    window.location.hash = '';
  });

  it('a consent link does not lead away once the person went back, and its button can be pressed again', async () => {
    window.location.hash = '';
    let resolve!: (r: Response) => void;
    consent = () => new Promise((r) => { resolve = r; });
    await toGrant();
    pick(/Back/);
    await act(async () => resolve(reply({ url: '#to-microsoft' })));
    expect(window.location.hash).toBe('');
    next();
    expectReady(screen.getByRole('button', { name: /Grant Access with Microsoft/ }));
  });

  it('shows no error of one provider in the steps of the other', async () => {
    await toGrant();
    await screen.findByText('no consent today');
    pick(/Back/);
    pick(/Back/);
    pick(/Google/);
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    next();
    credentials();
    next();
    fireEvent.click(screen.getAllByRole('checkbox')[0]!);
    next();
    expect(screen.queryByText('no consent today')).toBeNull();
  });

  it('names what was chosen in the summary, not the codes', async () => {
    draw();
    pick(/Microsoft 365/);
    next();
    credentials();
    next();
    for (const box of screen.getAllByRole('checkbox').slice(0, 2)) fireEvent.click(box);
    next();
    const summary = screen.getByText('Scopes:').parentElement!;
    expect(summary.textContent).toBe('Scopes: Exchange Mailbox, OneDrive');
  });

  it('says that a connection needs a name before it lets the person go on', () => {
    draw();
    pick(/Google/);
    next();
    credentials();
    const name = screen.getByLabelText('Display Name');
    fireEvent.change(name, { target: { value: ' ' } });
    expect(document.getElementById(name.getAttribute('aria-describedby')!)?.textContent).toContain('Enter a name');
    expect((screen.getByRole('button', { name: /Next/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('offers no way back while the connection is saved', async () => {
    let resolve!: (r: Response) => void;
    post = () => new Promise((r) => { resolve = r; });
    draw();
    pick(/Google/);
    next();
    credentials();
    next();
    fireEvent.click(screen.getAllByRole('checkbox')[0]!);
    next();
    pick(/Save/);
    const back = screen.getByRole('button', { name: /Back/ });
    act(() => back.focus());
    fireEvent.click(back);
    expectWaiting(back);
    expect(screen.getByRole('button', { name: /Save/ })).toBeTruthy();
    await act(async () => resolve(reply({ error: 'no' }, 400)));
    expectReady(back);
    expect(back).toHaveFocus();
  });

  it('Save keeps the focus while it works and after a refusal', async () => {
    const { promise, answer } = held<Response>();
    post = () => promise;
    draw();
    pick(/Google/);
    next();
    credentials();
    next();
    fireEvent.click(screen.getAllByRole('checkbox')[0]!);
    next();
    const save = screen.getByRole('button', { name: /Save/ });
    act(() => save.focus());
    fireEvent.click(save);
    fireEvent.click(save);
    expectWaiting(save);
    await act(async () => answer(reply({ error: 'no' }, 400)));
    expectReady(save);
    expect(save).toHaveFocus();
    expect(calls('/c2c/connections')).toHaveLength(1);
  });

  it('Grant Access asks once for two presses and keeps the focus, also after a refusal', async () => {
    const { promise, answer } = held<Response>();
    consent = () => promise;
    await toGrant();
    const grant = screen.getByRole('button', { name: /Microsoft/ });
    act(() => grant.focus());
    fireEvent.click(grant);
    expectWaiting(grant);
    expect(calls('/c2c/m365/consent-url')).toHaveLength(1);
    await act(async () => answer(reply({ error: 'no consent today' }, 400)));
    expectReady(grant);
    expect(grant).toHaveFocus();
  });

  it.each([
    ['saved', () => reply({ id: 'c' }, 201)],
    ['unknown', () => reply(null, 504)],
  ])('an answer (%s) after the wizard was closed only has the list read again', async (_name, late) => {
    let resolve!: (r: Response) => void;
    post = () => new Promise((r) => { resolve = r; });
    const { unmount, onComplete, onReload } = draw();
    pick(/Google/);
    next();
    credentials();
    next();
    fireEvent.click(screen.getAllByRole('checkbox')[0]!);
    next();
    pick(/Save/);
    unmount();
    await act(async () => resolve(late()));
    expect(onComplete).not.toHaveBeenCalled();
    expect(onReload).toHaveBeenCalledTimes(1);
  });
});

describe('C2CConnectionWizard: what is chosen or open is said, not only coloured (#14905)', () => {
  const open = async (platformAppAvailable: boolean) => {
    vi.clearAllMocks();
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['c2c_backup'] });
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: vi.fn().mockResolvedValue({ platformAppAvailable }) } as unknown as Response);
    render(<C2CConnectionWizard orgId="org-1" onClose={vi.fn()} onComplete={vi.fn()} />);
    await act(async () => undefined);
    return userEvent.setup();
  };
  const providers = () => screen.getByRole('group', { name: 'Select the cloud provider to back up.' });
  const provider = (name: RegExp) => within(providers()).getByRole('button', { name });
  const currentStep = () => screen.getAllByRole('listitem').filter((item) => item.getAttribute('aria-current') === 'step').map((item) => item.textContent);

  it('says which provider is chosen, and keeps the focus on it', async () => {
    const user = await open(false);
    expect(provider(/Microsoft/)).toHaveAttribute('aria-pressed', 'false');
    act(() => provider(/Microsoft/).focus());
    await user.keyboard('{Enter}');
    expect(provider(/Microsoft/)).toHaveAttribute('aria-pressed', 'true');
    await user.tab();
    await user.keyboard(' ');
    expect(provider(/Google/)).toHaveAttribute('aria-pressed', 'true');
    expect(provider(/Microsoft/)).toHaveAttribute('aria-pressed', 'false');
    expect(document.activeElement).toBe(provider(/Google/));
  });

  it('says which step is open', async () => {
    const user = await open(false);
    expect(currentStep()).toEqual(['1Provider']);
    await user.click(provider(/Google/));
    await user.click(screen.getByRole('button', { name: /Next/ }));
    expect(currentStep()).toEqual(['2Credentials']);
    // The check of a finished step is a picture: its number is still said.
    expect(screen.getAllByRole('listitem')[0]).toHaveTextContent('1Provider');
  });

  it.each([
    ['with the own credentials', false, 'Select what to back up.'],
    ['with Grant Access', true, 'Select what to back up'],
  ])('puts what is backed up in a group with a name, %s', async (_name, platform, name) => {
    const user = await open(platform);
    await user.click(provider(/Microsoft/));
    await user.click(screen.getByRole('button', { name: /Next/ }));
    if (!platform) {
      await user.type(screen.getByLabelText('Client ID'), 'app');
      await user.type(screen.getByLabelText('Client Secret'), 'secret');
      await user.click(screen.getByRole('button', { name: /Next/ }));
    }
    expect(within(screen.getByRole('group', { name })).getAllByRole('checkbox')).toHaveLength(4);
  });

  it('says whether the way with an own app registration is unfolded', async () => {
    const user = await open(true);
    await user.click(provider(/Microsoft/));
    await user.click(screen.getByRole('button', { name: /Next/ }));
    const more = screen.getByRole('button', { name: /own app registration/i });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    act(() => more.focus());
    await user.keyboard('{Enter}');
    expect(more).toHaveAttribute('aria-expanded', 'true');
    expect(document.activeElement).toBe(more);
  });
});
