import { useState } from 'react';
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getAssistRecipients } from '@/lib/assistRecipients';
import { startChat as copy } from '@/locales/en/devices.json';
import { START_CHAT_ACTION_ID as registryId } from '../list/deviceActions';
import { START_CHAT_ACTION_ID, startChatDeviceFrom, useCanStartChat, useStartChat } from './useStartChat';
const UNREACHABLE = 'This device can’t be reached right now, so nobody on it would see a request. Try again when it is back in service.';
const UNAVAILABLE = 'Start chat is not available on this device.';

vi.mock('@/lib/assistRecipients', () => ({ getAssistRecipients: vi.fn() }));
const flags = vi.hoisted(() => ({ ENABLE_ENDPOINT_MESSAGING: true }));
const grants = vi.hoisted(() => ({ denied: new Set<string>() }));
vi.mock('@/lib/featureFlags', () => flags);
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ can: (resource: string, action: string) => !grants.denied.has(`${resource}:${action}`) }),
}));
const get = vi.mocked(getAssistRecipients);
const device = { id: 'a', hostname: 'host', status: 'online', orgId: 'o', orgName: 'Org', siteId: null, siteName: null };
beforeEach(() => {
  flags.ENABLE_ENDPOINT_MESSAGING = true;
  grants.denied.clear();
  get.mockReset().mockResolvedValue({ available: true, recipients: [] });
});
afterEach(cleanup);

it('shares the registry id and prefers the display name', () => {
  expect(START_CHAT_ACTION_ID).toBe('start-chat');
  expect(START_CHAT_ACTION_ID).toBe(registryId);
  expect(startChatDeviceFrom(device).name).toBe('host');
  expect(startChatDeviceFrom({ ...device, displayName: 'Laptop' }).name).toBe('Laptop');
});

it('keeps the dialog open after its menu unmounts', async () => {
  function Host() {
    const chat = useStartChat();
    const [menu, setMenu] = useState(true);
    return <>
      {menu && <button onClick={() => { chat.open(startChatDeviceFrom(device)); setMenu(false); }}>Open</button>}
      {chat.dialog}
    </>;
  }
  render(<Host />);
  fireEvent.click(screen.getByText('Open'));
  expect(screen.queryByText('Open')).toBeNull();
  expect(await screen.findByText(copy.noAccount)).toBeInTheDocument();
});

it('checks once per device per open and discards gates on close', async () => {
  const { result, rerender } = renderHook((ids: string[]) => {
    const chat = useStartChat();
    return ids.map(chat.gateFor);
  }, { initialProps: [] as string[] });
  expect(get).not.toHaveBeenCalled();
  rerender(['a', 'b']);
  expect(result.current[0]).toEqual({ loading: true });
  rerender(['a', 'b']);
  await waitFor(() => expect(result.current).toEqual([{ loading: false }, { loading: false }]));
  rerender(['b']);
  rerender(['a', 'b']);
  await waitFor(() => expect(result.current[0]).toEqual({ loading: false }));
  expect(get.mock.calls).toEqual([['a'], ['b'], ['a']]);
});

it.each(['requests_off', 'messaging_off', 'agent_unsupported', 'no_permission', 'rate_limited'] as const)(
  'translates %s', async reason => {
    get.mockResolvedValue({ available: false, reason, recipients: [] });
    const { result } = renderHook(() => useStartChat().gateFor('a'));
    await waitFor(() => expect(result.current).toEqual({ loading: false, disabledReason: copy.reasons[reason] }));
  },
);

it('disables Start chat on a device that cannot be reached, with its own reason', async () => {
  get.mockResolvedValue({ available: false, reason: 'device_unreachable', recipients: [] });
  const { result } = renderHook(() => useStartChat().gateFor('a'));
  await waitFor(() => expect(result.current).toEqual({ loading: false, disabledReason: UNREACHABLE }));
});

it('explains a reason this build does not know instead of showing its code', async () => {
  get.mockResolvedValue({ available: false, reason: 'future_reason' as never, recipients: [] });
  const { result } = renderHook(() => useStartChat().gateFor('a'));
  await waitFor(() => expect(result.current).toEqual({ loading: false, disabledReason: UNAVAILABLE }));
});

it.each(['no_recipient', 'error'])('leaves %s to the dialog', async outcome => {
  if (outcome === 'error') get.mockRejectedValue(new Error('offline'));
  else get.mockResolvedValue({ available: false, reason: 'no_recipient', recipients: [] });
  const { result } = renderHook(() => useStartChat().gateFor('a'));
  await waitFor(() => expect(result.current).toEqual({ loading: false }));
});

it('is offered only with both permissions and when the build enables messaging', () => {
  expect(renderHook(() => useCanStartChat()).result.current).toBe(true);
  grants.denied.add('tickets:write');
  expect(renderHook(() => useCanStartChat()).result.current).toBe(false);
  grants.denied.clear();
  grants.denied.add('endpoint_messages:send');
  expect(renderHook(() => useCanStartChat()).result.current).toBe(false);
  grants.denied.clear();
  flags.ENABLE_ENDPOINT_MESSAGING = false;
  expect(renderHook(() => useCanStartChat()).result.current).toBe(false);
});
