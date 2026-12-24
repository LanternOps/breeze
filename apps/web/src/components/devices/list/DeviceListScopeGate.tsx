import { useMemo, type ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import { useOrgScope } from '@/hooks/useOrgScope';
import type { DeviceListContext } from '../../../lib/deviceList/deviceListClient';
import { OrgLoadFailedState } from '../../shared/OrgLoadFailedState';

/**
 * Mounts a hosted device list only once the organization switcher has
 * resolved. A list's bulk actions (including "all matching") act on whatever
 * the context lists, so an absent organization must never read as "every
 * organization": loading shows a spinner, a failed load shows the retry state,
 * a partner with no organizations shows `empty`, and nothing reads or can be
 * ticked until then. `children` receives the context, stable while the scope is
 * the same, so another organization is another list context (selection resets).
 */
export function DeviceListScopeGate({
  empty,
  children,
}: {
  /** Shown when the partner has no organizations. */
  empty: ReactNode;
  children: (context: DeviceListContext) => ReactNode;
}) {
  const orgScope = useOrgScope();
  const scopedOrgId = orgScope.status === 'resolved' && orgScope.scope === 'org' ? orgScope.orgId : null;
  const context = useMemo<DeviceListContext>(
    () => (scopedOrgId ? { scope: 'org', orgId: scopedOrgId } : { scope: 'all' }),
    [scopedOrgId],
  );
  if (orgScope.status === 'loading') {
    return (
      <div data-testid="device-list-scope-loading" className="flex u-min-h-px-220 items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }
  if (orgScope.status === 'error') return <OrgLoadFailedState error={orgScope.error} />;
  if (orgScope.status === 'empty') return <>{empty}</>;
  return <>{children(context)}</>;
}
