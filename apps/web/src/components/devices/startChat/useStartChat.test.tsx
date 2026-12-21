import { useState } from 'react';
import { cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getAssistRecipients } from '@/lib/assistRecipients';
import { startChat as copy } from '@/locales/en/devices.json';
import { START_CHAT_ACTION_ID as registryId } from '../list/deviceActions';
import { START_CHAT_ACTION_ID, startChatDeviceFrom, useCanStartChat, useStartChat } from './useStartChat';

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
  expect(startChatDeviceFrom({ ...device, displayName: 'Laptop' }).hostname).toBe('host');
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
