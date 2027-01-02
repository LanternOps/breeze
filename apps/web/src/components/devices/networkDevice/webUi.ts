// What a row needs to offer "Open Web UI". Apart from `ProxyConnectPopover.tsx`, the
// panel behind it, which a list loads on the press.
import { usePermissions } from '../../../lib/permissions';

/** The small trigger, shared with the row button that loads the asset first. */
export const WEB_UI_PILL_CLASS =
  'inline-flex h-7 shrink-0 items-center gap-1 rounded-md border px-2 text-xs font-medium hover:bg-muted focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring';

/** As POST /tunnels/proxy-connect asks. False until it is known. */
export function useMayOpenWebUi(): boolean {
  const { can } = usePermissions();
  return can('devices', 'execute') && can('remote', 'access');
}
