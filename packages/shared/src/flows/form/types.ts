import type { z } from 'zod';
import type { ALERT_SEVERITIES } from '../../constants';
import type { DeploymentTargetConfig } from '../../types/filters';
import type { flowDocumentV2InputSchema, FlowWebhookOrgResolver } from '../../validators/flows';

/**
 * The values the guided flow form edits (flows completion W01a; several
 * triggers since #13824 B2b). A form is a deliberately small subset of the
 * document: a list of triggers and a quiet period, one target, an ordered list
 * of script / notify / alert actions and an on-failure rule. Anything outside
 * that subset is a document the form refuses to open for editing
 * (`recognizeFlowForm`).
 */

/** An event filter the form can show: scalar equality per key (a stored `null` has no control). */
export type FlowFormEventFilter = Record<string, string | number | boolean>;

/**
 * One trigger, in the v2 document's own shape (`kind`, `eventType`, ...). `id`
 * is the stored trigger's id, kept so a save keeps the trigger's run history
 * and schedule cursor; a new trigger, and the single trigger of a v1 document,
 * has none (the server mints it).
 */
export type FlowFormTrigger =
  | { id?: string; kind: 'schedule'; cron: string; timezone: string }
  | { id?: string; kind: 'event'; eventType: string; filter: FlowFormEventFilter }
  | { id?: string; kind: 'webhook'; auth: 'hmac' | 'token'; orgResolver?: FlowWebhookOrgResolver; devicePath?: string };

/** What `compileFlowForm` writes: a version 2 document as a caller sends it (trigger ids optional). */
export type FlowFormDocument = z.infer<typeof flowDocumentV2InputSchema>;

/**
 * Where the script and alert actions run. `unset`: no devices chosen yet. The
 * form never assumes "all devices" for the person (#14538 review): a trigger
 * edit that leaves the triggering device without meaning, a new flow, a
 * notification-only flow whose triggers are not all events, and "Devices you
 * choose" all start here, and the editor holds Save until a target is chosen
 * (`formNeedsTarget`).
 */
export type FlowFormTarget =
  | { kind: 'trigger_device' }
  | { kind: 'target'; target: DeploymentTargetConfig }
  | { kind: 'unset' };

export type FlowFormAction =
  | { type: 'run_script'; scriptId: string; parameters?: Record<string, string | number | boolean>; runAs?: 'system' | 'user'; whenOffline: 'queue' | 'skip' }
  | { type: 'notify'; channelId: string; title: string; message: string; severity: 'info' | 'warning' | 'critical' }
  | { type: 'create_alert'; severity: (typeof ALERT_SEVERITIES)[number]; title: string; message: string };

/**
 * How the on-failure notice is shaped (#12596). `summary`: one notice per
 * channel for each script step that had failures, with the succeeded and
 * failed counts; what the editor creates. `perDevice`: one notice per channel
 * for each failed device, the legacy-Job converter's shape; kept so a flow
 * moved from a Job saves unchanged. Decoded from the document, never defaulted.
 */
export type FlowFormFailureNotice = 'summary' | 'perDevice';

export type FlowFormOnFailure =
  | { mode: 'stop' }
  | { mode: 'continue' }
  | { mode: 'notify'; channelIds: string[]; notice: FlowFormFailureNotice };

export interface FlowFormValues {
  name: string;
  description?: string;
  /** None: the flow runs on demand only (v1 `manual`). */
  triggers: FlowFormTrigger[];
  /** Minutes in which a device runs at most once for the flow, whichever trigger started it; 0 for a flow opened from a v1 document. */
  quietPeriodMinutes: number;
  target: FlowFormTarget;
  actions: FlowFormAction[];
  onFailure: FlowFormOnFailure;
}

/**
 * Whether `{{trigger.device.id}}` names a device on every run the triggers can
 * start: only an event names one. With a schedule or a webhook in the list (or
 * no trigger, on demand only) runs from those would target no device, so the
 * form offers the triggering device only when every trigger is an event.
 */
export function triggersAllowTriggerDevice(triggers: readonly FlowFormTrigger[]): boolean {
  return triggers.length > 0 && triggers.every((t) => t.kind === 'event');
}

/** A script or alert action runs on devices; a notify action does not. */
export const isFlowFormDeviceAction = (a: FlowFormAction): boolean => a.type === 'run_script' || a.type === 'create_alert';

/**
 * Whether the values cannot be saved until the person chooses devices: the
 * target is unset and some action runs on devices. Such values compile to device
 * steps that name no devices, which the API refuses; the editor holds Save first.
 */
export function formNeedsTarget(values: Pick<FlowFormValues, 'target' | 'actions'>): boolean {
  return values.target.kind === 'unset' && values.actions.some(isFlowFormDeviceAction);
}
