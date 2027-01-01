import '@/lib/i18n';
import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import DeviceDetailPage from './DeviceDetailPage';
import type { Device } from './deviceTypes';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: { user: null }) => unknown) => select({ user: null }),
}));
vi.mock('../../hooks/useEventStream', () => ({ useEventStream: () => ({ subscribe: vi.fn() }) }));
vi.mock('@/stores/aiStore', () => ({ useAiStore: () => vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
// Stands for the open tab: what was typed in it lives only as long as it stays on screen.
vi.mock('./DeviceDetails', () => ({
  default: function OpenTab({ device, onAction }: { device: Device; onAction: (a: string, d: Device) => void }) {
    const [text, setText] = useState('');
    return (
      <>
        <p data-testid="site">{device.siteName}</p>
        <input aria-label="note" value={text} onChange={(e) => setText(e.target.value)} />
        <button type="button" onClick={() => onAction('change-site', device)}>Move</button>
      </>
    );
  },
}));
vi.mock('../remote/ActiveSessionsBanner', () => ({ default: () => null }));
vi.mock('./ChangeSiteModal', () => ({
  default: ({ isOpen, onSaved }: { isOpen: boolean; onSaved: () => void }) =>
    isOpen ? <button type="button" onClick={onSaved}>Save site</button> : null,
}));
vi.mock('./MoveDeviceOrgDialog', () => ({ default: () => null }));
vi.mock('./ScriptPickerModal', () => ({ default: () => null }));

const ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const answer = (siteName: string) => Response.json({
  id: ID, hostname: 'edge-01', osType: 'windows', orgId: 'org-1', siteId: 'site-1', siteName,
  status: 'online', lastSeenAt: new Date().toISOString(),
});

beforeEach(() => vi.clearAllMocks());

it('keeps the open tab and the typed text while the device is read again after a move', async () => {
  let finish!: (r: Response) => void;
  let reads = 0;
  vi.mocked(fetchWithAuth).mockImplementation(async (url) => {
    if (url !== `/devices/${ID}`) return Response.json({}, { status: 404 });
    reads += 1;
    return reads === 1 ? answer('Old office') : new Promise<Response>((resolve) => { finish = resolve; });
  });
  render(<DeviceDetailPage deviceId={ID} />);
  fireEvent.change(await screen.findByLabelText('note'), { target: { value: 'half a sentence' } });
  fireEvent.click(screen.getByText('Move'));
  fireEvent.click(await screen.findByText('Save site'));
  await waitFor(() => expect(reads).toBe(2));
  expect(screen.getByLabelText('note')).toHaveValue('half a sentence');
  await act(async () => finish(answer('New office')));
  expect(await screen.findByText('New office')).toBeInTheDocument();
  expect(screen.getByLabelText('note')).toHaveValue('half a sentence');
});
