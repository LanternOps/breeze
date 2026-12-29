/**
 * The device record's own actions (#14902, OD-P7): registry entries for the
 * `record` surface only. The list's ids (`DEVICE_ACTION_IDS`) leave them out, so
 * no row menu, bulk bar or other list can be handed one. The record page
 * (`DeviceActions.tsx`) passes their handlers and the facts they are gated on.
 */
import {
  FORCE_REBOOT_MIN_AGENT_VERSION,
  OEM_OBSERVE_MIN_AGENT_VERSION,
  OEM_UPDATE_MIN_AGENT_VERSION,
  agentSupportsForceReboot,
  agentSupportsOemObserve,
  agentSupportsOemUpdates,
  type OemLane,
  type PermissionAction,
  type PermissionResource,
} from '@breeze/shared';
import {
  ArrowRightLeft, Beer, Monitor, PackageCheck, RefreshCw, RotateCcw, RotateCw, Shield, Wrench, XCircle,
  type LucideIcon,
} from 'lucide-react';
import type { useTranslation } from 'react-i18next';
import type { Device } from '../deviceTypes';
import type { DeviceMenuFacts } from './deviceActions';

type DeviceTranslation = ReturnType<typeof useTranslation<'devices'>>['t'];

export const DEVICE_RECORD_ONLY_ACTION_IDS = [
  'isolation', 'connect-desktop', 'remote-tools', 'refresh-inventory', 'vendor-updates', 'install-homebrew',
  'clear-sessions', 'restart-agent', 'move-org', 'force-reboot',
] as const;
export type DeviceRecordOnlyActionId = typeof DEVICE_RECORD_ONLY_ACTION_IDS[number];

/** What only the record page knows about its device. */
export interface DeviceRecordFacts extends Pick<Device, 'os' | 'agentVersion' | 'remoteAccessPolicy'> {
  /** The vendor lane the status route named; `null` = none, so no vendor updates. */
  vendorUpdates: { lane: OemLane; closed: boolean; observe: boolean } | null;
}

interface Permission { resource: PermissionResource; action: PermissionAction }

/**
 * Every permission each action's API route requires (UX gate; the API re-checks).
 * Every /remote route requires remote:access, and DELETE /remote/sessions/stale
 * adds devices:read (#14309). Moving to another organization also depends on the
 * user's scope: the page passes its handler only when `useCanMoveDeviceOrg` says so.
 */
export const DEVICE_RECORD_ONLY_PERMISSIONS: Record<DeviceRecordOnlyActionId, readonly [Permission, ...Permission[]]> = {
  isolation: [{ resource: 'devices', action: 'execute' }],
  'connect-desktop': [{ resource: 'remote', action: 'access' }],
  'remote-tools': [{ resource: 'devices', action: 'execute' }], // every /system-tools route runs a live command
  'refresh-inventory': [{ resource: 'devices', action: 'execute' }],
  'vendor-updates': [{ resource: 'devices', action: 'execute' }], // POST /devices/:id/oem-updates/run
  'install-homebrew': [{ resource: 'devices', action: 'execute' }], // POST /devices/:id/homebrew-bootstrap
  'clear-sessions': [{ resource: 'remote', action: 'access' }, { resource: 'devices', action: 'read' }],
  'restart-agent': [{ resource: 'devices', action: 'recover_agent' }], // POST /devices/:id/agent-recovery
  'move-org': [{ resource: 'devices', action: 'write' }, { resource: 'organizations', action: 'write' }],
  'force-reboot': [{ resource: 'devices', action: 'execute' }], // plus MFA and a step-up its dialog collects (#8729)
};

/** Shown disabled, with the reason, to a user without its permission (#11621); every other action is left out. */
export const SHOWN_WITHOUT_PERMISSION: ReadonlySet<DeviceRecordOnlyActionId> = new Set(['connect-desktop']);

export const DEVICE_RECORD_ONLY_ICONS: Record<DeviceRecordOnlyActionId, LucideIcon> = {
  isolation: Shield, 'connect-desktop': Monitor, 'remote-tools': Wrench, 'refresh-inventory': RefreshCw,
  'vendor-updates': PackageCheck, 'install-homebrew': Beer, 'clear-sessions': XCircle, 'restart-agent': RotateCw,
  'move-org': ArrowRightLeft, 'force-reboot': RotateCcw,
};

type Verdict = true | { reason: string };

export interface DeviceRecordOnlySpec {
  label: string;
  /** What it does, one line, while it can run. */
  hint?: string;
  visibleFor?: (facts: DeviceMenuFacts) => boolean;
  /** `liveReason` is why a live session cannot start; `undefined` when the device is online. */
  appliesTo: (facts: DeviceMenuFacts, liveReason: string | undefined) => Verdict;
}

const because = (reason: string | undefined): Verdict => (reason === undefined ? true : { reason });

export function deviceRecordOnlySpecs(t: DeviceTranslation): Record<DeviceRecordOnlyActionId, DeviceRecordOnlySpec> {
  const live: DeviceRecordOnlySpec['appliesTo'] = (_facts, liveReason) => because(liveReason);
  return {
    // Its wording and refusal come from the server's answer: `useIsolationMenu`.
    isolation: { label: t('devices:networkIsolation.isolate'), appliesTo: () => true },
    // Policy, permission and desktop state on top of this: `ConnectDesktopButton`.
    'connect-desktop': { label: t('remote:connectDesktopButton.connectDesktop'), appliesTo: live },
    'remote-tools': {
      label: t('devices:deviceActions.remoteTools'),
      appliesTo: ({ record }, liveReason) => {
        if (liveReason !== undefined) return { reason: liveReason };
        if (record?.remoteAccessPolicy?.remoteTools !== false) return true;
        const name = record.remoteAccessPolicy.policyName;
        return { reason: name
          ? t('devices:deviceRecord.remoteToolsPolicyNamed', { name })
          : t('devices:deviceRecord.remoteToolsPolicy') };
      },
    },
    'refresh-inventory': {
      label: t('devices:deviceActions.refresh'),
      hint: t('devices:deviceActions.reRunAgentInventoryCollectorsSo'),
      appliesTo: live,
    },
    // Offered only when the status route names a lane, so with the feature off it shows nowhere (#11065).
    'vendor-updates': {
      label: t('devices:deviceActions.runVendorUpdates'),
      hint: t('devices:deviceActions.runVendorUpdatesHint'),
      visibleFor: ({ record }) => Boolean(record?.vendorUpdates),
      appliesTo: ({ record }, liveReason) => {
        if (liveReason !== undefined) return { reason: liveReason };
        // Observe mode runs a read-only check with its own, higher agent minimum (#12227).
        const observe = record?.vendorUpdates?.observe === true;
        if (!(observe ? agentSupportsOemObserve : agentSupportsOemUpdates)(record?.agentVersion)) {
          return { reason: t('devices:deviceActions.runVendorUpdatesAgentUpgradeRequired', {
            version: observe ? OEM_OBSERVE_MIN_AGENT_VERSION : OEM_UPDATE_MIN_AGENT_VERSION,
          }) };
        }
        return because(record?.vendorUpdates?.closed ? t('devices:runVendorUpdatesDialog.refusal.laneClosed') : undefined);
      },
    },
    'install-homebrew': {
      label: t('devices:deviceActions.installHomebrew'),
      visibleFor: ({ record }) => record?.os === 'macos',
      appliesTo: () => true,
    },
    'clear-sessions': { label: t('devices:deviceActions.clearSessions'), appliesTo: () => true },
    // Never gated on online: a silent agent is exactly when the watchdog restart is needed (#9234).
    'restart-agent': {
      label: t('devices:deviceActions.restartAgent'),
      visibleFor: ({ status }) => status !== 'decommissioned',
      appliesTo: () => true,
    },
    // A database operation, not an agent command.
    'move-org': { label: t('devices:deviceActions.moveOrg'), appliesTo: () => true },
    // Disabled with its reason, so nobody starts the MFA step for a device that
    // cannot do it. The server's 409s stay the real check (#8729).
    'force-reboot': {
      label: t('devices:deviceActions.forceRebootNow'),
      hint: t('devices:deviceActions.forceRebootHint'),
      appliesTo: ({ record }, liveReason) => because(liveReason ?? (agentSupportsForceReboot(record?.agentVersion)
        ? undefined
        : t('devices:deviceActions.forceRebootAgentUpgradeRequired', { version: FORCE_REBOOT_MIN_AGENT_VERSION }))),
    },
  };
}
