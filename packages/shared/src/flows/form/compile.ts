import { FLOW_DOCUMENT_VERSION } from '../../validators/flows';
import {
  deviceCountsSuffix,
  emitCreateAlertStep,
  emitDeviceItems,
  emitFailureNoticeSteps,
  emitFailureSummarySteps,
  emitRunScriptStep,
  flowStep,
  type ActiveSet,
  type FleetChainSet,
  type FlowStep,
} from './emit';
import { triggersAllowTriggerDevice, type FlowFormDocument, type FlowFormTrigger, type FlowFormValues } from './types';

export const TRIGGER_DEVICE_SELECTOR = { deviceIds: ['{{trigger.device.id}}'] } as const;

/** Thrown by `compileFlowForm` for the triggering-device target under a list that is not all events. */
export class FlowFormTargetError extends Error {
  constructor() {
    super('The triggering device can be the target only when every trigger is an event trigger');
    this.name = 'FlowFormTargetError';
  }
}

/** One v2 trigger; `id` only when the trigger has one, so a new trigger gets the server's. */
function compileTrigger(t: FlowFormTrigger): FlowFormDocument['triggers'][number] {
  const id = t.id !== undefined ? { id: t.id } : {};
  switch (t.kind) {
    case 'schedule': return { ...id, kind: 'schedule', cron: t.cron, timezone: t.timezone };
    case 'event': return { ...id, kind: 'event', eventType: t.eventType, filter: { ...t.filter } };
    case 'webhook': return {
      ...id,
      kind: 'webhook',
      auth: t.auth,
      ...(t.orgResolver ? { orgResolver: { ...t.orgResolver } } : {}),
      ...(t.devicePath !== undefined ? { devicePath: t.devicePath } : {}),
    };
  }
}

/**
 * Compiles guided-form values into a version 2 flow document (#13824 B2b),
 * with the step shapes the legacy-Job converter proved (shared emitters).
 * Deterministic. The document has no `inputs`, `limits` or `notices`; a
 * notify-only form has no `targets` step; a notify action is one step (not per
 * device) and, after a script, carries the succeeded and failed device counts.
 *
 * Throws when the target is the triggering device and not every trigger is an
 * event (`triggersAllowTriggerDevice`): runs from the other triggers would act
 * on no device. The editor never sends such values; refusing here keeps a
 * caller that does from saving a flow that silently targets nothing.
 *
 * An unset target (`formNeedsTarget`) compiles to device steps with no
 * selector, so the Document tab shows what is missing; the editor holds Save
 * while it is unset, and the API refuses such a step if one is sent anyway.
 */
export function compileFlowForm(values: FlowFormValues): FlowFormDocument {
  if (values.target.kind === 'trigger_device' && !triggersAllowTriggerDevice(values.triggers)) {
    throw new FlowFormTargetError();
  }
  // An unset target names no devices: the device steps carry no selector, which the
  // API's step schema refuses (exactly one selector), so they can never mean "all devices".
  const selectorInput: Record<string, unknown> = values.target.kind === 'trigger_device'
    ? { deviceIds: [...TRIGGER_DEVICE_SELECTOR.deviceIds] }
    : values.target.kind === 'target' ? { target: values.target.target } : {};
  const chainSet: FleetChainSet = values.onFailure.mode === 'continue' ? 'dispatched' : 'succeeded';
  const onFailure = values.onFailure;
  /** The on-failure block after a script step: the shape the values record, never a default. */
  const failureNotice = (i: number, fleetStepId: string): FlowStep[] => {
    if (onFailure.mode !== 'notify') return [];
    switch (onFailure.notice) {
      case 'summary': return emitFailureSummarySteps(i, fleetStepId, values.name, onFailure.channelIds);
      case 'perDevice': return emitFailureNoticeSteps(i, fleetStepId, values.name, onFailure.channelIds);
      default: throw new Error(`Unknown on-failure notice: ${String((onFailure as { notice?: unknown }).notice)}`);
    }
  };

  const steps: FlowStep[] = [];
  let active: ActiveSet | null = null;
  let lastScriptStepId: string | null = null;

  values.actions.forEach((a, i) => {
    if (a.type === 'run_script') {
      const input: Record<string, unknown> = { scriptId: a.scriptId };
      if (a.parameters && Object.keys(a.parameters).length > 0) input.parameters = a.parameters;
      if (a.runAs) input.runAs = a.runAs;
      input.whenOffline = a.whenOffline;
      Object.assign(input, active ? { fromStep: { stepId: active.stepId, set: chainSet } } : selectorInput);
      const step = emitRunScriptStep(i, 'run_script', input);
      steps.push(step, ...failureNotice(i, step.id));
      active = { stepId: step.id, kind: 'fleet' };
      lastScriptStepId = step.id;
    } else if (a.type === 'create_alert') {
      const dev = emitDeviceItems(i, active, selectorInput, chainSet);
      steps.push(...dev.steps, emitCreateAlertStep(i, dev.items, { severity: a.severity, title: a.title, message: a.message }));
      active = dev.active;
    } else {
      const message = lastScriptStepId ? `${a.message}${deviceCountsSuffix(lastScriptStepId)}` : a.message;
      steps.push(flowStep({
        id: `a${i}_notify`,
        tool: 'notify',
        input: { channelId: a.channelId, title: a.title, message, severity: a.severity },
      }));
    }
  });

  const description = values.description?.trim() ? values.description : undefined;
  return {
    version: FLOW_DOCUMENT_VERSION,
    name: values.name,
    ...(description !== undefined ? { description } : {}),
    triggers: values.triggers.map(compileTrigger),
    quietPeriodMinutes: values.quietPeriodMinutes,
    inputs: [],
    steps,
  };
}
