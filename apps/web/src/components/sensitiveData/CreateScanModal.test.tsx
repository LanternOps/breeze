import { applyLocale } from '@/lib/i18n';
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import CreateScanModal from './CreateScanModal';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), handleSessionExpired: vi.fn(), fetchWithAuth: vi.fn() }));
const pickerState = vi.hoisted(() => ({ canSubmit: true, state: 'ready' as string, more: 0 }));

vi.mock('../../hooks/useDeviceOptions', () => ({
  useDeviceOptions: () => ({
    options: [
      {
        id: 'dev-1',
        hostname: 'alpha-pc',
        displayName: 'Alpha PC',
        status: 'online',
        osType: 'windows',
        siteId: null,
        siteName: null,
      },
      ...Array.from({ length: pickerState.more }, (_, i) => ({
        id: `more-${i}`, hostname: `host-${i}`, displayName: null, status: 'online', osType: 'windows', siteId: null, siteName: null,
      })),
    ],
    page: { hasMore: false },
    state: pickerState.state,
    error: null,
    canSubmit: pickerState.canSubmit,
    loadMore: async () => {},
    retry: () => {},
  }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const res = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;

describe('CreateScanModal device targets (#9683)', () => {
  beforeEach(() => {
    pickerState.canSubmit = true;
    pickerState.state = 'ready';
    pickerState.more = 0;
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'POST') return res({ data: { scans: [{ id: 's1', deviceId: 'dev-1', orgId: 'o' }] } });
      return res({ data: [] });
    });
  });

  it('uses the device picker, not a raw UUID textarea, and submits the picked ids', async () => {
    const onCreated = vi.fn();
    render(<CreateScanModal onClose={() => {}} onCreated={onCreated} />);

    expect(screen.queryByPlaceholderText(/device-uuid/i)).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('checkbox', { name: /Alpha PC/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Create Scan' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!;
    expect(JSON.parse(String(post[1]?.body)).deviceIds).toEqual(['dev-1']);
  });

  it.each([
    ['loading', 'still loading or incomplete'],
    ['error', 'could not be loaded'],
  ])('blocks submit while the picker cannot submit (%s)', async (state, message) => {
    pickerState.canSubmit = false;
    pickerState.state = state;
    render(<CreateScanModal onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: /Alpha PC/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Create Scan' }));

    expect(await screen.findByText(new RegExp(message))).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  // #10380: the class chips are hidden once a policy is picked, but their
  // default ['credential'] was still posted and overrode the policy's classes.
  it("sends a picked policy without detection classes, so the policy's classes apply", async () => {
    fetchMock.mockImplementation(async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'POST') return res({ data: { scans: [{ id: 's1', deviceId: 'dev-1', orgId: 'o' }] } });
      return res({ data: [{ id: 'pol-1', name: 'PII policy', detectionClasses: ['pii', 'pci'], isActive: true }] });
    });
    const onCreated = vi.fn();
    render(<CreateScanModal onClose={() => {}} onCreated={onCreated} />);

    await screen.findByRole('option', { name: 'PII policy' });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'pol-1' } });
    fireEvent.click(await screen.findByRole('checkbox', { name: /Alpha PC/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Create Scan' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!;
    const body = JSON.parse(String(post[1]?.body));
    expect(body.policyId).toBe('pol-1');
    expect(body).not.toHaveProperty('detectionClasses');
  });

  it('sends the picked detection classes when no policy is chosen', async () => {
    const onCreated = vi.fn();
    render(<CreateScanModal onClose={() => {}} onCreated={onCreated} />);

    fireEvent.click(await screen.findByRole('checkbox', { name: /Alpha PC/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Create Scan' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!;
    const body = JSON.parse(String(post[1]?.body));
    expect(body).not.toHaveProperty('policyId');
    expect(body.detectionClasses).toEqual(['credential']);
  });

  // The route takes 200 devices for one scan.
  it('says how many devices are chosen and how many a scan takes', async () => {
    render(<CreateScanModal onClose={() => {}} onCreated={() => {}} />);
    const chosen = screen.getByTestId('sensitive-scan-chosen');
    expect(chosen).toHaveAttribute('role', 'status');
    expect(chosen).toHaveTextContent('Devices chosen: 0 of at most 200');
    fireEvent.click(await screen.findByRole('checkbox', { name: /Alpha PC/ }));
    expect(chosen).toHaveTextContent('Devices chosen: 1 of at most 200');
    expect(screen.getByRole('button', { name: 'Create Scan' })).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('holds the button with the reason while more are chosen than a scan takes', async () => {
    pickerState.more = 200;
    render(<CreateScanModal onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Select all' }));
    const button = screen.getByRole('button', { name: 'Create Scan' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription('Devices chosen: 201. One scan takes at most 200. Remove 1; another scan can take the rest.');
    fireEvent.click(button);
    await act(async () => {});
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);

    fireEvent.click(screen.getByRole('checkbox', { name: /Alpha PC/ }));
    expect(button).not.toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(button);
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
  });

  it('blocks submit with no device selected', async () => {
    render(<CreateScanModal onClose={() => {}} onCreated={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Create Scan' }));
    expect(await screen.findByText('Select at least one device')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });
});

it('names the classes of a scan in the language that is applied after the window was drawn', async () => {
  render(<CreateScanModal onClose={() => {}} onCreated={() => {}} />);
  expect(await screen.findByRole('button', { name: 'Credentials' })).toBeInTheDocument();
  try {
    await act(async () => { await applyLocale('de-DE'); });
    expect(screen.getByRole('button', { name: 'Anmeldedaten' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Finanzdaten' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'PCI' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Credentials' })).toBeNull();
  } finally { await act(() => applyLocale('en')); }
});
