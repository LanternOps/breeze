import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { triggersAllowTriggerDevice, type FlowFormAction, type FlowFormTarget, type FlowFormTrigger, type FlowFormValues, type FlowIssue } from '@breeze/shared';
import { FlowTriggerList } from '../../configurationPolicies/featureTabs/AutomationTriggerList';
import { useFlowLookup } from '../flowLookups';
import { ActionsSection } from './ActionsSection';
import { OnFailureSection } from './OnFailureSection';
import { TargetSection } from './TargetSection';

export interface FlowFormViewProps {
  values: FlowFormValues;
  onChange: (values: FlowFormValues) => void;
  /** The flow is (or will be) owned partner-wide: targets are limited to all and filter. */
  partnerWide: boolean;
  /** Live validation issues, for inline hints (e.g. event delivery not durable). */
  issues: FlowIssue[];
  readOnly?: boolean;
  /** The owning org, to scope pickers. Undefined for a partner-wide flow. */
  orgId?: string;
}

const isDeviceAction = (a: FlowFormAction) => a.type === 'run_script' || a.type === 'create_alert';

/**
 * The target after the trigger list changes from `previous` to `next`.
 * - Not every trigger an event: a run from a schedule or a webhook names no
 *   device, so a triggering-device target becomes "all devices" (the person is
 *   asked to confirm); any other target is kept.
 * - Every trigger an event: the person may target the device that raised the
 *   event or devices they choose. When the list has just become event-only, the
 *   untouched "all devices" default becomes the triggering device (what an event
 *   flow means by default); a group, filter or device list the person chose is
 *   kept, so removing a schedule never changes which devices a flow reaches
 *   behind the person's back. An edit inside an event-only list keeps the target.
 */
export function targetForTriggers(
  previous: readonly FlowFormTrigger[],
  next: readonly FlowFormTrigger[],
  target: FlowFormTarget,
): FlowFormTarget {
  if (!triggersAllowTriggerDevice(next)) {
    return target.kind === 'trigger_device' ? { kind: 'target', target: { type: 'all' } } : target;
  }
  const becameEventOnly = !triggersAllowTriggerDevice(previous);
  if (becameEventOnly && target.kind === 'target' && target.target.type === 'all') return { kind: 'trigger_device' };
  return target;
}

const logPickerError = (reason: unknown) => console.error('[FlowFormView] could not load picker lists', reason);

/**
 * The guided form (spec §3.1): a list of triggers, one target, an ordered list of
 * script / notification / alert actions and an on-failure rule. Every change
 * is handed up as values; the editor compiles them into the document.
 */
export function FlowFormView({ values, onChange, partnerWide, issues, readOnly = false, orgId }: FlowFormViewProps) {
  const { t } = useTranslation('flows');
  const { t: ts } = useTranslation('scripts');
  const { rows: scripts, failed: scriptsFailed } = useFlowLookup('scripts', true, logPickerError);
  const { rows: channels, failed: channelsFailed } = useFlowLookup('channels', true, logPickerError);
  const listsFailed = scriptsFailed || channelsFailed;
  // Set when a device action is added to a flow that had none: the target shown is only a default.
  const [targetNeedsChoice, setTargetNeedsChoice] = useState(false);

  const hasDeviceAction = values.actions.some(isDeviceAction);

  const setTriggers = (triggers: FlowFormTrigger[], quietPeriodMinutes: number) => {
    const target = targetForTriggers(values.triggers, triggers, values.target);
    if (values.target.kind === 'trigger_device' && target.kind === 'target' && hasDeviceAction) setTargetNeedsChoice(true);
    if (triggersAllowTriggerDevice(triggers)) setTargetNeedsChoice(false);
    onChange({ ...values, triggers, quietPeriodMinutes, target });
  };

  const setActions = (actions: FlowFormAction[]) => {
    if (!hasDeviceAction && actions.some(isDeviceAction) && !triggersAllowTriggerDevice(values.triggers)) setTargetNeedsChoice(true);
    onChange({ ...values, actions });
  };

  const setTarget = (target: FlowFormTarget) => {
    setTargetNeedsChoice(false);
    onChange({ ...values, target });
  };

  const field = 'w-full rounded-md border bg-background px-3 py-2 text-sm disabled:opacity-60';

  return (
    <fieldset className="space-y-6 rounded-lg border bg-card p-4" disabled={readOnly} data-testid="flow-form-fieldset">
      <div className="grid gap-4 md:grid-cols-2" data-testid="flow-editor-form">
        <label className="space-y-1 text-sm">
          <span className="font-medium">{t('flowEditor.form.name')}</span>
          <input
            className={field}
            maxLength={120}
            value={values.name}
            placeholder={ts('automationForm.placeholders.name')}
            disabled={readOnly}
            data-testid="flow-form-name"
            onChange={(e) => onChange({ ...values, name: e.target.value })}
          />
        </label>
        <label className="space-y-1 text-sm">
          <span className="font-medium">{t('flowEditor.form.description')}</span>
          <input
            className={field}
            maxLength={2000}
            value={values.description ?? ''}
            disabled={readOnly}
            data-testid="flow-form-description"
            onChange={(e) => {
              const { description: _drop, ...rest } = values;
              onChange(e.target.value ? { ...rest, description: e.target.value } : rest);
            }}
          />
        </label>
      </div>

      {listsFailed && <p className="text-sm text-destructive" data-testid="flow-form-lists-failed">{t('flowEditor.form.listsFailed')}</p>}

      <section className="space-y-3" data-testid="flow-form-trigger">
        <h2 className="text-sm font-semibold">{t('flowEditor.form.trigger.title')}</h2>
        <FlowTriggerList
          idPrefix="flow-form"
          triggers={values.triggers}
          quietPeriodMinutes={values.quietPeriodMinutes}
          partnerWide={partnerWide}
          issues={issues}
          disabled={readOnly}
          onChange={setTriggers}
        />
      </section>

      {hasDeviceAction && (
        <TargetSection
          triggers={values.triggers}
          target={values.target}
          onChange={setTarget}
          partnerWide={partnerWide}
          orgId={orgId}
          readOnly={readOnly}
          needsChoice={targetNeedsChoice}
          onConfirm={() => setTargetNeedsChoice(false)}
        />
      )}

      <ActionsSection actions={values.actions} onChange={setActions} scripts={scripts} channels={channels} readOnly={readOnly} />

      {values.actions.some((a) => a.type === 'run_script') && (
        <OnFailureSection onFailure={values.onFailure} onChange={(onFailure) => onChange({ ...values, onFailure })} channels={channels} readOnly={readOnly} />
      )}
    </fieldset>
  );
}
