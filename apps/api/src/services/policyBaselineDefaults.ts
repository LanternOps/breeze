/**
 * Canonical "Breeze Defaults" — the single source of truth for how an UNASSIGNED
 * device behaves (no config policy anywhere in its hierarchy). Surfaced read-only
 * in the UI as the bottom of the assignment hierarchy (#1725).
 *
 * Semantics = runtime behavior, not form-fill values. Most feature types are
 * "Not enforced" (their resolvers return null/[] with no policy). Only
 * remote_access and pam carry applied defaults — and those are imported BY the
 * enforcement paths (remoteAccessPolicy.ts / pamSettings.ts) so there is exactly
 * one definition each.
 */
// Import the feature-type list from the leaf module, NOT from configurationPolicy
// — importing from the service would create a runtime cycle and pull the heavy
// service into pamSettings/helpers test suites (#1725 PR review).
import { CONFIG_FEATURE_TYPES, type ConfigFeatureType } from './configFeatureTypes';
import type { RemoteAccessSettings } from './remoteAccessPolicy';
import { HARDWARE_MONITORING_DEFAULTS, TIME_SYNC_DEFAULTS, WORKLOAD_INVENTORY_DEFAULTS } from '@breeze/shared';

export interface BaselineEntry {
  featureType: ConfigFeatureType;
  label: string;
  /** Does anything actually apply to an unassigned device? */
  applied: boolean;
  /** Resolved settings when applied; null when "Not enforced". */
  inlineSettings: Record<string, unknown> | null;
  /** Human-readable behavior label for the UI. */
  behavior: string;
}

// Hosted multi-tenant SaaS defaults the silent-exfil direction (remote host
// clipboard → operator viewer) OFF, so an MSP operator can't passively harvest
// whatever a customer copies during a session. Operator→host paste stays on for
// usability. Self-hosted (single-tenant, IS_HOSTED!='true') preserves the
// historical bidirectional default so an upgrade doesn't silently change
// behavior for an admin running their own instance. There's no dedicated
// clipboard-direction UI yet (one is being added separately), but both
// defaults are overridable via an explicit `remote_access` policy. Finding #7.
const isHosted = process.env.IS_HOSTED === 'true';

export function getRemoteAccessBaseline(): RemoteAccessSettings {
  return {
    webrtcDesktop: true,
    vncRelay: true,
    remoteTools: true,
    clipboardHostToViewer: !isHosted,
    clipboardViewerToHost: true,
    // Sound of the machine can carry a private call or meeting to somebody who
    // is not part of it, so hosted tenants opt in per policy. Self-hosted
    // allows it, as before the setting existed. Its own decision: do not
    // derive it from the clipboard value above.
    audioHostToViewer: !isHosted,
    enableProxy: true,
    defaultAllowedPorts: [],
    autoEnableProxy: false,
    maxConcurrentTunnels: 5,
    // 30 min, not 5: watching an install, a reboot-pending dialog or a long
    // script routinely goes 5 min without viewer input, and every device with
    // no Remote Access policy (or a policy that omits this field) gets this
    // value (#10422).
    // The resolution-failure FAILSAFE_DESKTOP_POLICY in remoteAccessPolicy.ts
    // stays at 5 min on purpose.
    idleTimeoutMinutes: 30,
    maxSessionDurationHours: 8,
  };
}

export function getPamBaseline(): { uacInterceptionEnabled: boolean } {
  return { uacInterceptionEnabled: false };
}

// label + behavior + applied/inlineSettings for every feature type. Order
// follows CONFIG_FEATURE_TYPES. "Not enforced" entries describe the real-world
// effect of having no policy.
const NOT_ENFORCED: Record<
  Exclude<ConfigFeatureType, 'remote_access' | 'pam' | 'hardware_monitoring' | 'time_sync' | 'workload_inventory'>,
  { label: string; behavior: string }
> = {
  patch:             { label: 'Patches',            behavior: 'Not enforced — no patch deployments are created from policy.' },
  backup:            { label: 'Backup',             behavior: 'Not enforced — no backups are scheduled.' },
  security:          { label: 'Security',           behavior: 'Not enforced — no security posture is applied.' },
  maintenance:       { label: 'Maintenance',        behavior: 'Not enforced — no maintenance windows apply.' },
  compliance:        { label: 'Compliance',         behavior: 'Not enforced — no compliance checks run.' },
  automation:        { label: 'Automations',        behavior: 'Not enforced — no automations execute.' },
  event_log:         { label: 'Event Logs',         behavior: 'Not enforced — no event-log collection tuning applies.' },
  software_policy:   { label: 'Software Policy',     behavior: 'Not enforced — no allow/block software rules apply.' },
  sensitive_data:    { label: 'Data Discovery',     behavior: 'Not enforced — no sensitive-data scans run.' },
  peripheral_control:{ label: 'Peripheral Control', behavior: 'Not enforced — peripherals are unrestricted.' },
  warranty:          { label: 'Warranty',           behavior: 'Not enforced — no warranty alerts apply.' },
  helper:            { label: 'Breeze Assist',      behavior: 'Not enforced — Breeze Assist uses its built-in defaults.' },
  onedrive_helper:   { label: 'OneDrive Helper',    behavior: 'Not enforced — no OneDrive helper config applies.' },
  vulnerability:     { label: 'Vulnerability Scanning', behavior: 'Not enforced — vulnerability correlation does not run for these devices.' },
  device_lifecycle:  { label: 'Device Lifecycle',    behavior: 'Not enforced — removed devices are kept until deleted manually.' },
  monitors:          { label: 'Monitors',           behavior: 'Not enforced — no monitors are evaluated for these devices.' },
  // Describes the platform default (beforePatching true, the other two false),
  // which is the agent's existing behaviour — not "nothing happens".
  system_protection: { label: 'System Protection',  behavior: 'Not enforced — patch installs still attempt a Windows restore point; scripts and software installs do not.' },
  containment:       { label: 'Containment', behavior: 'Not enforced — isolation uses the fixed defaults: 72 h TTL, remote relay on, no extra permits, no dead-man.' },
  security_agents:   { label: 'Security Agents',    behavior: 'Not enforced — no third-party security agents are installed from policy.' },
  wake_on_lan:       { label: 'Wake on LAN',        behavior: "Not enforced — Wake button shows on every offline device; Breeze doesn't check or change WOL settings." },
  oem_updates:       { label: 'Vendor Updates',     behavior: 'Not enforced — no vendor (Dell, Surface, HP, Lenovo) updates are scheduled for these devices.' },
};

export function getPolicyBaselineDefaults(): BaselineEntry[] {
  return CONFIG_FEATURE_TYPES.map((ft): BaselineEntry => {
    if (ft === 'remote_access') {
      return {
        featureType: ft,
        label: 'Remote Access',
        applied: true,
        inlineSettings: getRemoteAccessBaseline() as unknown as Record<string, unknown>,
        behavior: 'Remote Desktop, VNC, and Remote Tools are ON by default; session limits apply.',
      };
    }
    if (ft === 'pam') {
      return {
        featureType: ft,
        label: 'Privileged Access',
        applied: true,
        inlineSettings: getPamBaseline(),
        behavior: 'UAC elevation capture is OFF by default (opt-in via a policy).',
      };
    }
    if (ft === 'hardware_monitoring') {
      return {
        featureType: ft,
        label: 'Hardware Monitoring',
        applied: true,
        inlineSettings: { ...HARDWARE_MONITORING_DEFAULTS },
        behavior: 'Hardware collection is ON by default: RAID every 10 minutes and disk health every 60 minutes.',
      };
    }
    if (ft === 'time_sync') {
      // applied:false describes enforcement only — observation is always on.
      return {
        featureType: ft,
        label: 'Time Sync',
        applied: false,
        inlineSettings: {
          ...TIME_SYNC_DEFAULTS,
          ntpServers: [],
          timezone: { ...TIME_SYNC_DEFAULTS.timezone },
        },
        behavior:
          'NTP enforcement and timezone auto-fix are OFF by default; expected timezone follows the site.',
      };
    }
    if (ft === 'workload_inventory') {
      return {
        featureType: ft,
        label: 'Workload Inventory',
        applied: false,
        inlineSettings: { ...WORKLOAD_INVENTORY_DEFAULTS },
        behavior:
          'Workload listing is OFF by default: container and VM runtimes are detected, but their workloads are not listed until a policy enables it.',
      };
    }
    const meta = NOT_ENFORCED[ft];
    return { featureType: ft, label: meta.label, applied: false, inlineSettings: null, behavior: meta.behavior };
  });
}
