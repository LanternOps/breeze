import { assistRequestsStage } from '../assistRollout';
import type { ServiceManagementMode } from '../serviceManagement';
import type { HelperSettings } from '../helperSettings';
import type { RequestPrincipal } from './access';

export function requestRefusal(
  device: { serviceManagementMode: ServiceManagementMode | null },
  partnerId: string | null | undefined,
  settings: Pick<HelperSettings, 'showRequestSupport'> | undefined,
  principal: RequestPrincipal | null,
): 'requests_unavailable' | 'service_management_off' | null {
  if (!principal || !settings?.showRequestSupport || !assistRequestsStage(partnerId ?? null)) return 'requests_unavailable';
  if (device.serviceManagementMode === 'off') return 'service_management_off';
  return device.serviceManagementMode ? null : 'requests_unavailable';
}

export function assistRequestsAvailability(...args: Parameters<typeof requestRefusal>): 'on' | 'off' {
  return requestRefusal(...args) ? 'off' : 'on';
}
