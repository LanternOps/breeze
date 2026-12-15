import { assistRequestsStage } from '../assistRollout';
import type { ServiceManagementMode } from '../serviceManagement';
import type { HelperSettings } from '../helperSettings';
import type { RequestPrincipal } from './access';
import { checkDeviceStatus, checkDeviceTokenSuspension } from '../../middleware/deviceCredentialLifecycle';

type RequestsRefusal = 'requests_unavailable' | 'service_management_off';

/**
 * The feature gates every requests answer shares: the policy shows request
 * support, the requests rollout admits the partner (which implies the identity
 * rollout, see assistRollout.ts), and Service Management is on for the partner.
 * A null mode means it was not loaded for this call and reads as unavailable.
 */
export function requestsFeatureRefusal(
  serviceManagementMode: ServiceManagementMode | null,
  partnerId: string | null | undefined,
  settings: Pick<HelperSettings, 'showRequestSupport'> | undefined,
): RequestsRefusal | null {
  if (!settings?.showRequestSupport || !assistRequestsStage(partnerId ?? null)) return 'requests_unavailable';
  if (serviceManagementMode === 'off') return 'service_management_off';
  return serviceManagementMode ? null : 'requests_unavailable';
}

/**
 * The personal request routes and the chat request proposal: a per-person
 * credential is mandatory, then the shared feature gates.
 */
export function requestRefusal(
  device: { serviceManagementMode: ServiceManagementMode | null },
  partnerId: string | null | undefined,
  settings: Pick<HelperSettings, 'showRequestSupport'> | undefined,
  principal: RequestPrincipal | null,
): RequestsRefusal | null {
  if (!principal) return 'requests_unavailable';
  return requestsFeatureRefusal(device.serviceManagementMode, partnerId, settings);
}

export function assistRequestsAvailability(...args: Parameters<typeof requestRefusal>): 'on' | 'off' {
  return requestRefusal(...args) ? 'off' : 'on';
}

export interface PerPersonSignInState {
  assistIdentityEnforcedAt: Date | null;
  assistPrincipalProtocolVersion: number;
}

/**
 * The device signs people in per person: it is enforced and its agent reports
 * principal protocol 1 or later. Re-enrollment keeps the enforcement stamp but
 * resets the protocol to 0, and an agent on protocol 0 cannot obtain a
 * per-person credential, so both are required.
 */
/**
 * Breeze Assist cannot authenticate on this device right now: the same device
 * checks helperAuth runs (no decommissioned uninstall-drain exception). A plain
 * offline device is reachable later, so it is not refused here.
 */
export function assistDeviceUnreachable(device: {
  status: string | null; agentTokenSuspendedAt: Date | null;
}): boolean {
  return checkDeviceStatus(device) !== null || checkDeviceTokenSuspension(device) !== null;
}

export function deviceSignsInPerPerson(device: PerPersonSignInState): boolean {
  return device.assistIdentityEnforcedAt != null && device.assistPrincipalProtocolVersion >= 1;
}

/**
 * `requests.state` for `GET /helper/config` only. Assist sends the device
 * credential on that route, so the answer is `on` when the shared feature gates
 * hold and either a per-person credential authenticated the call or the device
 * signs people in per person. It is one yes/no about the calling device; the
 * personal routes still go through `requestRefusal`, which needs the principal.
 */
export function assistRequestsDiscovery(
  device: { serviceManagementMode: ServiceManagementMode | null } & PerPersonSignInState,
  partnerId: string | null | undefined,
  settings: Pick<HelperSettings, 'showRequestSupport'> | undefined,
  principal: RequestPrincipal | null,
): 'on' | 'off' {
  if (!principal && !deviceSignsInPerPerson(device)) return 'off';
  return requestsFeatureRefusal(device.serviceManagementMode, partnerId, settings) ? 'off' : 'on';
}
