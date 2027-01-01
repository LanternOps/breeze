import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { isFlowFormDeviceAction, triggersAllowTriggerDevice, type FlowFormAction, type FlowFormTarget, type FlowFormTrigger, type FlowFormValues, type FlowIssue } from '@breeze/shared';
import { FlowTriggerList } from '../../configurationPolicies/featureTabs/AutomationTriggerList';
import { nameWithOrg, type OrgNamer } from '@/lib/nameWithOrg';
import { useFlowLookup } from '../flowLookups';
import { ActionsSection } from './ActionsSection';
import { OnFailureSection } from './OnFailureSection';
import type { TypedNames } from './scriptParameterNames';
import { TargetSection } from './TargetSection';

/** Which lists of the form could not be read. */
export interface FailedLists {
  scripts: boolean;
  channels: boolean;
  /** Devices, groups or sites of the target. */
  target: boolean;
}

export interface FlowFormViewProps {
  values: FlowFormValues;
  onChange: (values: FlowFormValues) => void;
  /** The flow is (or will be) owned partner-wide: targets are limited to all and filter. */
  partnerWide: boolean;
  /** Live validation issues, for inline hints (e.g. event delivery not durable). */
  issues: FlowIssue[];
  readOnly?: boolean;
  /** The owning org, to scope pickers. Undefined for a partner-wide flow, and while a new flow has none. */
  orgId?: string;
  /** Names an organization, so that entries of several organizations can be told apart. */
  orgName?: OrgNamer;
  /** Whether a list the form offers could not be read, and which. Must be stable. */
  onListsFailedChange?: (failed: boolean, lists: FailedLists) => void;
  /** Parameter names as typed that the document does not hold yet, by the place of the action. */
  typedNames?: readonly TypedNames[];
  onTypedNamesChange?: (names: TypedNames[]) => void;
  /** Whether a typed parameter name is refused: the document does not hold it. Must be stable. */
  onNamesHeldChange?: (held: boolean) => void;
}

/**
 * The target once the trigger list becomes `next` (#14538 review). The form
 * never chooses devices for the person:
 * - The triggering device under a list where it names no device (a schedule,
 *   a webhook, or no trigger at all) becomes unset, never "all devices". The
 *   target section asks the person to choose and the editor holds Save until
 *   they do (`formNeedsTarget`).
 * - Every other target is kept exactly as it is. A list that becomes
 *   event-only keeps "all devices", a group or a filter: the triggering device
 *   is offered in the target section, not chosen.
 * Every change to the list (add, remove, change kind, a loaded draft's first
 * edit) comes through FlowTriggerList's onChange and so through here.
 */
export function targetForTriggers(next: readonly FlowFormTrigger[], target: FlowFormTarget): FlowFormTarget {
  return target.kind === 'trigger_device' && !triggersAllowTriggerDevice(next) ? { kind: 'unset' } : target;
}

const logPickerError = (reason: unknown) => console.error('[FlowFormView] could not load picker lists', reason);

/**
 * The guided form (spec §3.1): a list of triggers, one target, an ordered list of
 * script / notification / alert actions and an on-failure rule. Every change
 * is handed up as values; the editor compiles them into the document.
 */
export function FlowFormView({ values, onChange, partnerWide, issues, readOnly = false, orgId, orgName, onListsFailedChange, typedNames, onTypedNamesChange, onNamesHeldChange }: FlowFormViewProps) {
  const { t } = useTranslation('flows');
  const { t: ts } = useTranslation('scripts');
  const { rows: scriptRows, failed: scriptsFailed, loaded: scriptsLoaded } = useFlowLookup('scripts', true, logPickerError, orgId ?? null);
  const channelsRead = useFlowLookup('channels', true, logPickerError, orgId ?? null);
  const { rows: channelRows, failed: channelsFailed } = channelsRead;
  const scripts = nameWithOrg(scriptRows, orgId ? undefined : orgName);
  const channels = nameWithOrg(channelRows, orgId ? undefined : orgName);
  const [targetReadFailed, setTargetReadFailed] = useState(false);
  const anyFailed = scriptsFailed || channelsFailed || targetReadFailed;
  useEffect(
    () => onListsFailedChange?.(anyFailed, { scripts: scriptsFailed, channels: channelsFailed, target: targetReadFailed }),
    [anyFailed, scriptsFailed, channelsFailed, targetReadFailed, onListsFailedChange],
  );
  // Set when a device action is added to a flow that had none and kept a target from before: that target is only a default.
  const [targetNeedsChoice, setTargetNeedsChoice] = useState(false);

  const hasDeviceAction = values.actions.some(isFlowFormDeviceAction);
  const runsScript = values.actions.some((a) => a.type === 'run_script');
  const notifies = values.actions.some((a) => a.type === 'notify') || (runsScript && values.onFailure.mode === 'notify');
  // Only of a list that the flow uses.
  const listsFailed = (scriptsFailed && runsScript) || (channelsFailed && notifies);

  const setTriggers = (triggers: FlowFormTrigger[], quietPeriodMinutes: number) => {
    onChange({ ...values, triggers, quietPeriodMinutes, target: targetForTriggers(triggers, values.target) });
  };

  const setActions = (actions: FlowFormAction[]) => {
    // A target kept from before the flow had a device action is only a default: say so (an unset one is held at Save).
    if (!hasDeviceAction && actions.some(isFlowFormDeviceAction) && values.target.kind === 'target') setTargetNeedsChoice(true);
    onChange({ ...values, actions });
  };

  const setTarget = (target: FlowFormTarget) => {
    setTargetNeedsChoice(false);
    onChange({ ...values, target });
  };

  const field = 'w-full rounded-md border bg-background px-3 py-2 text-sm disabled:opacity-60';

  return (
    <div className="space-y-6 rounded-lg border bg-card p-4">
    <fieldset className="min-w-0 space-y-6" disabled={readOnly} data-testid="flow-form-fieldset">
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2" data-testid="flow-editor-form">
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
    </fieldset>

      {/* Outside the fieldset: a flow that is only read still offers Retry for the names. The section disables its own controls. */}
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
          onReadFailedChange={setTargetReadFailed}
        />
      )}

    <fieldset className="min-w-0" disabled={readOnly}>
      <ActionsSection actions={values.actions} onChange={setActions} scripts={scripts} scriptsLoaded={scriptsLoaded} channels={channels} readOnly={readOnly} typedNames={typedNames} onTypedNamesChange={onTypedNamesChange} onNamesHeldChange={onNamesHeldChange} />
    </fieldset>
      {/* Outside the fieldset as well: a flow that is only read still offers Retry. The section disables its own controls. */}
      {runsScript && (
        <OnFailureSection onFailure={values.onFailure} onChange={(onFailure) => onChange({ ...values, onFailure })} channels={channels} channelsRead={channelsRead} readOnly={readOnly} />
      )}
    </div>
  );
}
