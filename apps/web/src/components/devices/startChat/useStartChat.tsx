import { lazy, Suspense, useState, type ReactNode } from 'react';
import { ENABLE_ENDPOINT_MESSAGING } from '@/lib/featureFlags';
import { usePermissions } from '@/lib/permissions';
import type { StartChatDevice } from './StartChatDialog';

// Avoid initializing ticket-session subscriptions just to render a device menu.
const StartChatDialog = lazy(() => import('./StartChatDialog'));

export { START_CHAT_ACTION_ID } from '../list/deviceActions';

export function startChatDeviceFrom({
  id, hostname, displayName, status, orgId, orgName, siteId, siteName,
}: Omit<StartChatDevice, 'name'> & { displayName?: string | null }): StartChatDevice {
  return { id, name: displayName || hostname, hostname, status, orgId, orgName, siteId, siteName };
}

/**
 * Whether this user is offered Start chat at all (UX gate; the API re-checks).
 * It replaces the device chat, so a build that hides messaging hides it too.
 */
export function useCanStartChat(): boolean {
  const { can } = usePermissions();
  return ENABLE_ENDPOINT_MESSAGING && can('endpoint_messages', 'send') && can('tickets', 'write');
}

/**
 * Every host offers Start chat enabled and opens this dialog, which checks the
 * device and states any refusal in text (#14316). Menus do not check ahead.
 */
export function useStartChat(): {
  open(device: StartChatDevice): void;
  dialog: ReactNode;
} {
  const [device, setDevice] = useState<StartChatDevice>();
  const [open, setOpen] = useState(false);

  return {
    open(next) {
      setDevice(next);
      setOpen(true);
    },
    // Keep the dialog mounted for its Send message fallback.
    dialog: device && (
      <Suspense fallback={null}>
        <StartChatDialog device={device} open={open} onClose={() => setOpen(false)} />
      </Suspense>
    ),
  };
}
