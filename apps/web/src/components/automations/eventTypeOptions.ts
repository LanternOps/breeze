import type { TFunction } from 'i18next';

/**
 * The events an automation or a flow can start from, with their labels. Kept
 * free of component imports: the flow triggers list (configurationPolicies/
 * featureTabs/AutomationTriggerList.tsx, host `flow`) and the automation form
 * both read it. Each event needs an entry in flows/editor/eventDeviceHelp.ts
 * (eventDeviceHelp.test.tsx checks).
 */
export const getEventTypeOptions = (t: TFunction<'scripts'>) => [
  { value: 'device.online', label: t('scripts:automationForm.eventTypes.deviceOnline') },
  { value: 'device.offline', label: t('scripts:automationForm.eventTypes.deviceOffline') },
  { value: 'device.enrolled', label: t('scripts:automationForm.eventTypes.deviceEnrolled') },
  { value: 'alert.triggered', label: t('scripts:automationForm.eventTypes.alertTriggered') },
  { value: 'alert.resolved', label: t('scripts:automationForm.eventTypes.alertResolved') },
  { value: 'script.completed', label: t('scripts:automationForm.eventTypes.scriptCompleted') },
  { value: 'script.failed', label: t('scripts:automationForm.eventTypes.scriptFailed') },
  { value: 'policy.violation', label: t('scripts:automationForm.eventTypes.policyViolation') },
  { value: 'huntress.incident_created', label: t('scripts:automationForm.eventTypes.huntressIncidentCreated') },
  { value: 'huntress.incident_updated', label: t('scripts:automationForm.eventTypes.huntressIncidentUpdated') },
  { value: 'huntress.agent_offline', label: t('scripts:automationForm.eventTypes.huntressAgentOffline') },
  { value: 's1.threat_detected', label: t('scripts:automationForm.eventTypes.sentinelOneThreatDetected') },
  { value: 's1.device_isolated', label: t('scripts:automationForm.eventTypes.sentinelOneDeviceIsolated') },
  { value: 's1.threat_action_completed', label: t('scripts:automationForm.eventTypes.sentinelOneThreatActionCompleted') }
];
