import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import RemoteAccessTab from './RemoteAccessTab';
import type { FeatureLink, FeatureTabProps } from './types';

// The switch for sound from the device. Its default differs between hosted and
// self-hosted, and the page is not told which one it is on. A policy without
// the field therefore shows what the API's baseline says, and a save leaves the
// field out until somebody sets it.
const { saveMock, fetchMock } = vi.hoisted(() => ({
  saveMock: vi.fn(async (..._args: unknown[]) => ({ id: 'link-1' })),
  fetchMock: vi.fn(),
}));

vi.mock('./useFeatureLink', () => ({
  useFeatureLink: () => ({ save: saveMock, remove: vi.fn(async () => true), saving: false, error: null, clearError: vi.fn() }),
}));
vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));

const baseProps: FeatureTabProps = { policyId: 'policy-1', existingLink: undefined, linkedPolicyId: null, onLinkChanged: vi.fn() };
const link = (inlineSettings: Record<string, unknown>, id = 'link-1'): FeatureLink =>
  ({ id, featureType: 'remote_access', featurePolicyId: null, inlineSettings });
const baseline = (audioHostToViewer: unknown) => fetchMock.mockResolvedValue({
  ok: true,
  json: async () => ({ features: [{ featureType: 'remote_access', inlineSettings: { audioHostToViewer } }] }),
});

const soundSwitch = () => screen.getByRole('button', { name: 'Sound from the device to the technician' });
const isOn = () => soundSwitch().getAttribute('aria-pressed') === 'true';
const defaultNote = () => screen.queryByTestId('remote-access-sound-default-note');
const saved = () => {
  fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
  return (saveMock.mock.calls.at(-1)![1] as { inlineSettings: Record<string, unknown> }).inlineSettings;
};

describe('RemoteAccessTab: sound from the device', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    baseline(false);
  });

  it('says the technician still switches it on, and where it works', () => {
    render(<RemoteAccessTab {...baseProps} />);
    expect(screen.getByText('The technician still has to switch sound on in each session. Windows devices only, not over VNC.')).toBeInTheDocument();
  });

  it.each([true, false])('shows a stored %s, asks for no baseline, and saves the other value after a click', (stored) => {
    render(<RemoteAccessTab {...baseProps} existingLink={link({ audioHostToViewer: stored })} />);
    expect(isOn()).toBe(stored);
    expect(defaultNote()).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(soundSwitch());
    expect(isOn()).toBe(!stored);
    expect(saved()).toMatchObject({ audioHostToViewer: !stored });
  });

  it.each([true, false])('shows the baseline %s for a policy without the field, and does not save it', async (value) => {
    baseline(value);
    render(<RemoteAccessTab {...baseProps} existingLink={link({ vncRelay: true })} />);
    await waitFor(() => expect(isOn()).toBe(value));
    expect(fetchMock).toHaveBeenCalledWith('/configuration-policies/baseline');
    expect(defaultNote()?.textContent).toBe('Not set in this policy, so the Breeze default applies.');
    const settings = saved();
    expect(settings).toMatchObject({ vncRelay: true });
    expect(settings).not.toHaveProperty('audioHostToViewer');
  });

  it('saves the switch once it was used on a new policy', async () => {
    baseline(true);
    render(<RemoteAccessTab {...baseProps} />);
    await waitFor(() => expect(isOn()).toBe(true));
    fireEvent.click(soundSwitch());
    expect(defaultNote()).toBeNull();
    expect(saved()).toMatchObject({ audioHostToViewer: false });
  });

  it.each([
    ['fails', () => fetchMock.mockRejectedValue(new Error('offline'))],
    ['is refused', () => fetchMock.mockResolvedValue({ ok: false, json: async () => ({}) })],
    ['is malformed', () => baseline('yes')],
  ])('says the default could not be loaded, and saves nothing about sound, when the baseline read %s', async (_name, arrange) => {
    arrange();
    render(<RemoteAccessTab {...baseProps} />);
    await waitFor(() => expect(defaultNote()).toHaveTextContent(
      'Not set in this policy, so the Breeze default applies. The default could not be loaded.',
    ));
    expect(isOn()).toBe(false);
    expect(saved()).not.toHaveProperty('audioHostToViewer');
  });

  it('shows an unreadable stored value as off, as the API reads it', () => {
    render(<RemoteAccessTab {...baseProps} existingLink={link({ audioHostToViewer: 'yes' })} />);
    expect(isOn()).toBe(false);
    expect(saved()).toMatchObject({ audioHostToViewer: false });
  });

  it('goes back to the default when the policy falls back to a parent without the field', async () => {
    const parentLink = link({ vncRelay: true }, 'link-parent');
    const { rerender } = render(<RemoteAccessTab {...baseProps} existingLink={link({ audioHostToViewer: true })} parentLink={parentLink} />);
    expect(isOn()).toBe(true);
    rerender(<RemoteAccessTab {...baseProps} parentLink={parentLink} />);
    await waitFor(() => expect(defaultNote()).toBeInTheDocument());
    expect(isOn()).toBe(false);
  });
});
