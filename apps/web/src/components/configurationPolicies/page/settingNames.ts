import { i18n } from '@/lib/i18n';
import type { FeatureLink, FeatureType } from '../featureTabs/types';
import { sameValue } from './storedFeatureLink';

const TABS = 'policies:configurationPolicies.featureTabs.';

/**
 * The words the tabs already use for a stored setting, by its key. A setting
 * that is not here is named "Other settings".
 */
export const SETTING_LABELS: Partial<Record<FeatureType, { tab: string; labels: Record<string, string> }>> = {
  event_log: {
    tab: 'eventLogTab',
    labels: {
      retentionDays: 'retentionDays',
      maxEventsPerCycle: 'maxEventsPerCycle',
      collectCategories: 'collectCategories',
      minimumLevel: 'minimumSeverityLevel',
      collectionIntervalMinutes: 'collectionIntervalMinutes',
      rateLimitPerHour: 'rateLimitPerHour',
      applicationProviders: 'applicationProvidersHeading',
    },
  },
  maintenance: {
    tab: 'maintenanceTab',
    labels: {
      recurrence: 'recurrence',
      windowStart: 'startTime',
      durationHours: 'durationHours',
      timezone: 'timezone',
      dayOfWeek: 'dayOfWeek',
      dayOfMonth: 'dayOfMonth',
      suppressAlerts: 'suppressAlerts',
      suppressPatching: 'suppressPatching',
      suppressAutomations: 'suppressAutomations',
      suppressScripts: 'suppressScripts',
      rebootIfPending: 'rebootIfARebootIsPending',
    },
  },
  patch: {
    tab: 'patchTab',
    labels: {
      sources: 'patchSources',
      scheduleFrequency: 'frequency',
      scheduleTime: 'time',
      scheduleDayOfWeek: 'dayOfWeek',
      scheduleDayOfMonth: 'dayOfMonth',
      offlineBehavior: 'offlineDevices',
      rebootPolicy: 'rebootPolicy',
      rebootDelayMinutes: 'rebootDelayMinutes',
      rebootAllowDeferral: 'rebootAllowDeferral',
      rebootMaxDeferrals: 'rebootMaxDeferrals',
      rebootDeferralMinutes: 'rebootDeferralMinutes',
      rebootPromptTitle: 'rebootPromptText',
      rebootPromptBody: 'rebootPromptText',
      rebootPromptButton: 'rebootPromptText',
      exclusiveWindowsUpdate: 'manageWindowsUpdateExclusivelyThroughBreeze',
      rebootSuspendBitLocker: 'rebootSuspendBitLocker',
    },
  },
  remote_access: {
    tab: 'remoteAccessTab',
    labels: {
      webrtcDesktop: 'remoteDesktop',
      vncRelay: 'vNCRelayMacOS',
      remoteTools: 'remoteSystemTools',
      clipboardHostToViewer: 'clipboardRemoteViewerCopyFromRemote',
      clipboardViewerToHost: 'clipboardViewerRemotePasteToRemote',
      blankWallpaper: 'blackOutWallpaper',
      enableProxy: 'enableProxyThroughManagedDevices',
      defaultAllowedPorts: 'defaultAllowedPorts',
      autoEnableProxy: 'autoEnableProxyForDiscoveredDevices',
      maxConcurrentTunnels: 'maxConcurrentTunnelsPerAgent',
      idleTimeoutMinutes: 'idleTimeoutMinutes',
      maxSessionDurationHours: 'maxSessionDurationHours',
      sessionPromptMode: 'sessionPrompt',
      consentUnavailableBehavior: 'consentUnavailable',
      notifyOnSessionEnd: 'notifyOnEnd',
      showActiveIndicator: 'showIndicator',
      allowUserEndSession: 'allowUserEnd',
      technicianIdentityLevel: 'identityLevel',
    },
  },
  helper: {
    tab: 'helperTab',
    labels: {
      enabled: 'deployBreezeAssistToDevices',
      showOpenPortal: 'openBreezePortal',
      showDeviceInfo: 'computerTabSwitch',
      showRequestSupport: 'requestsSwitch',
      portalUrl: 'customPortalURL',
      lifecycleMode: 'lifecycleMode',
      endpointMessaging: 'endpointMessaging',
      branding: 'brandingTitle',
      assistantEnabled: 'assistantSwitch',
      firstTab: 'firstTab',
      firstRunNotice: 'firstRunNotice',
      customLinks: 'customLinks',
    },
  },
  warranty: {
    tab: 'warrantyTab',
    labels: {
      enabled: 'enableWarrantyExpiryAlerts',
      warnDays: 'warningThresholdDays',
      criticalDays: 'urgentThresholdDays',
      hpCmsl: 'collectHpWarrantyFromTheDevice',
    },
  },
  pam: { tab: 'pamTab', labels: { uacInterceptionEnabled: 'captureWindowsUACElevationPrompts' } },
  vulnerability: { tab: 'vulnerabilityTab', labels: { enabled: 'enableVulnerabilityScanning' } },
};

/** What differs between two reads of one link, in the words of its tab. Empty when nothing can be named. */
export function changedSettingNames(opened: FeatureLink, stored: FeatureLink): string[] {
  const a = opened.inlineSettings ?? {};
  const b = stored.inlineSettings ?? {};
  const known = SETTING_LABELS[opened.featureType];
  const names = new Set<string>();
  let others = (opened.featurePolicyId ?? null) !== (stored.featurePolicyId ?? null);
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (sameValue(a[key], b[key])) continue;
    const label = known?.labels[key];
    if (known && label) names.add(i18n.t(/* i18n-dynamic */ `${TABS}${known.tab}.${label}`));
    else others = true;
  }
  if (names.size > 0 && others) names.add(i18n.t('policies:configurationPolicies.lostAnswer.otherSettings'));
  return [...names];
}
