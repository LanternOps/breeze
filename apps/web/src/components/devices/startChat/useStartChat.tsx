import { lazy, Suspense, useEffect, useReducer, useRef, useState, type ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { AssistStartRefusal } from '@breeze/shared';
import { getAssistRecipients } from '@/lib/assistRecipients';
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

type Gate = { loading: boolean; disabledReason?: string };
type Entry = { loading: boolean; reason?: AssistStartRefusal };

export function useStartChat(): {
  open(device: StartChatDevice): void;
  dialog: ReactNode;
  gateFor(deviceId: string): Gate;
} {
  const { t } = useTranslation('devices');
  const [device, setDevice] = useState<StartChatDevice>();
  const [open, setOpen] = useState(false);
  const gates = useRef(new Map<string, Entry>());
  const [, refresh] = useReducer(n => n + 1, 0);
  // Only a committed render decides which menus are still open.
  const requested = new Set<string>();

  useEffect(() => {
    const cache = gates.current;
    for (const id of cache.keys()) {
      if (!requested.has(id)) cache.delete(id);
    }
    for (const id of requested) {
      if (cache.has(id)) continue;
      const entry: Entry = { loading: true };
      cache.set(id, entry);
      const finish = (reason?: AssistStartRefusal) => {
        // A late response must not replace the gate for a reopened menu.
        if (cache.get(id) !== entry) return;
        cache.set(id, { loading: false, reason });
        refresh();
      };
      getAssistRecipients(id).then(
        ({ available, reason }) => finish(available ? undefined : reason),
        () => finish(),
      );
    }
  });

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
    gateFor(id) {
      requested.add(id);
      const entry = gates.current.get(id);
      if (!entry || entry.loading) return { loading: true };
      const { reason } = entry;
      if (!reason || reason === 'no_recipient' || reason === 'recipient_changed') return { loading: false };
      return { loading: false, disabledReason: t(/* i18n-dynamic */ `devices:startChat.reasons.${reason}`, {
        defaultValue: t('devices:startChat.unavailable'),
      }) };
    },
  };
}

export function StartChatMenuItem({ entry, gate, onSelect, menuRole = false }: {
  entry: { id: string; label: string; icon: LucideIcon };
  gate: Gate;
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
      disabled={!!gate.disabledReason}
      aria-disabled={gate.disabledReason ? true : undefined}
      title={gate.disabledReason}
      onClick={event => {
        event.stopPropagation();
        onSelect();
      }}
      className="flex w-full items-center gap-2 whitespace-nowrap px-4 py-2 text-left text-sm hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
    >
      <Icon className="h-4 w-4" />
      {entry.label}
    </button>
  );
}
