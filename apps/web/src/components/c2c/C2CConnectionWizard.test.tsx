import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
}));

import { fetchWithAuth } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';
import C2CConnectionWizard from './C2CConnectionWizard';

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
    const onUnknown = vi.fn();
    render(<C2CConnectionWizard orgId="org-1" onClose={vi.fn()} onComplete={onComplete} onUnknown={onUnknown} />);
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
    return { onComplete, onUnknown };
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
    const { onComplete, onUnknown } = await toSave();
    expect(await screen.findByText('The secret is too short')).toBeTruthy();
    expect(onComplete).not.toHaveBeenCalled();
    expect(onUnknown).not.toHaveBeenCalled();
  });

  it('says that the result is not known when no answer came, and has the list read again', async () => {
    save = () => Promise.reject(new TypeError('Failed to fetch'));
    const { onComplete, onUnknown } = await toSave();
    expect(await screen.findByText(/is not known/)).toBeTruthy();
    expect(screen.queryByText('Failed to fetch')).toBeNull();
    expect(onUnknown).toHaveBeenCalledTimes(1);
    expect(onComplete).not.toHaveBeenCalled();
    expect(posts()).toHaveLength(1);
  });
});
