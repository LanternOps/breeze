// Automation components
export { default as AutomationList } from './AutomationList';
export type { Automation, AutomationRun, TriggerType, AutomationStatus } from './AutomationList';

export { default as AutomationForm } from './AutomationForm';
export type { AutomationFormValues, ConditionFormValues, ActionFormValues } from './AutomationForm';

export { default as AutomationRunHistory } from './AutomationRunHistory';
export type { AutomationRun as RunHistoryRun, DeviceRunResult } from './AutomationRunHistory';

export { default as AutomationsPage } from './AutomationsPage';
export { default as AutomationEditPage } from './AutomationEditPage';
