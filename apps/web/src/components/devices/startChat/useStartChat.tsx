import { lazy, Suspense, useState, type ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { ENABLE_ENDPOINT_MESSAGING } from '@/lib/featureFlags';
import { usePermissions } from '@/lib/permissions';
import type { StartChatDevice } from './StartChatDialog';

// Avoid initializing ticket-session subscriptions just to render a device menu.
const StartChatDialog = lazy(() => import('./StartChatDialog'));

export { START_CHAT_ACTION_ID } from '../list/deviceActions';

export function startChatDeviceFrom({
  id, hostname, displayName, status, orgId, orgName, siteId, siteName,
}: Omit<StartChatDevice, 'name'> & { hostname: string; displayName?: string | null }): StartChatDevice {
  return { id, name: displayName || hostname, status, orgId, orgName, siteId, siteName };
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

export function StartChatMenuItem({ entry, onSelect, menuRole = false }: {
  entry: { id: string; label: string; icon: LucideIcon };
  onSelect: () => void;
  menuRole?: boolean;
}) {
  const { icon: Icon } = entry;
  return (
    <button
      type="button"
      data-device-action={entry.id}
      data-testid="device-action-start-chat"
      role={menuRole ? 'menuitem' : undefined}
      tabIndex={menuRole ? -1 : undefined}
      onClick={event => {
        event.stopPropagation();
        onSelect();
      }}
      className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm hover:bg-muted"
    >
      <Icon className="h-4 w-4" />
      {entry.label}
    </button>
  );
}
