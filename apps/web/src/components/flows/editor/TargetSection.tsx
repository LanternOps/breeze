import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { triggersAllowTriggerDevice, type DeploymentTargetConfig, type FilterConditionGroup, type FlowFormTarget, type FlowFormTrigger } from '@breeze/shared';
import { DeviceTargetSelector } from '../../filters/DeviceTargetSelector';

type PickMode = 'all' | 'manual' | 'groups' | 'filter';

/** What each kind of target starts as when the person picks it: nothing chosen yet, never wider than they asked. */
const EMPTY_FILTER: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: '' }] };
const START_TARGET: Record<PickMode, DeploymentTargetConfig> = {
  all: { type: 'all' },
  manual: { type: 'devices', deviceIds: [] },
  groups: { type: 'groups', groupIds: [] },
  filter: { type: 'filter', filter: EMPTY_FILTER },
};

/**
 * Where the script and alert actions run. When every trigger is an event the
 * person chooses between the device that raised the event (as converted Jobs
 * do) and devices they pick; any schedule or webhook in the list needs a real
 * target. A partner-wide flow is offered "all", "groups" (partner-wide groups
 * only) and "filter": the validator refuses a literal device or an
 * organization's group in a partner-wide flow. A stored group the partner list
 * does not hold stays selected and is reported here.
 *
 * An unset target (#14538 review) shows the kinds of target with none
 * selected and a message that Save waits for a choice. "Devices you choose"
 * opens it that way too: this section never sets "all devices" by itself.
 */
export function TargetSection({
  triggers,
  target,
  onChange,
  partnerWide,
  orgId,
  readOnly = false,
  needsChoice,
  onConfirm,
  onReadFailedChange,
}: {
  triggers: FlowFormTrigger[];
  target: FlowFormTarget;
  onChange: (target: FlowFormTarget) => void;
  partnerWide: boolean;
  orgId?: string;
  readOnly?: boolean;
  /** A device action was just added to a flow that had none: the default target must be chosen, not assumed. */
  needsChoice: boolean;
  onConfirm: () => void;
  /** See `DeviceTargetSelector`. */
  onReadFailedChange?: (failed: boolean) => void;
}) {
  const { t } = useTranslation('flows');
  const { t: tc } = useTranslation('common');
  const modes: PickMode[] = partnerWide ? ['all', 'groups', 'filter'] : ['all', 'manual', 'groups', 'filter'];
  const [unavailableGroupIds, setUnavailableGroupIds] = useState<string[]>([]);

  // Every trigger an event: the device that raised it, or devices the person chooses.
  const eventOnly = triggersAllowTriggerDevice(triggers);
  const modeButton = (active: boolean) =>
    active ? 'rounded-md border border-primary bg-primary/10 px-3 py-1.5 text-sm font-medium' : 'rounded-md border px-3 py-1.5 text-sm';
  const modeChoice = eventOnly && (
    <div role="radiogroup" aria-label={t('flowEditor.form.target.title')} className="flex flex-wrap gap-2">
      <button
        type="button"
        role="radio"
        aria-checked={target.kind === 'trigger_device'}
        disabled={readOnly}
        data-testid="flow-form-target-mode-trigger-device"
        className={modeButton(target.kind === 'trigger_device')}
        onClick={() => onChange({ kind: 'trigger_device' })}
      >
        {t('flowEditor.form.target.triggerDevice')}
      </button>
      <button
        type="button"
        role="radio"
        aria-checked={target.kind !== 'trigger_device'}
        disabled={readOnly}
        data-testid="flow-form-target-mode-choose"
        className={modeButton(target.kind !== 'trigger_device')}
        onClick={() => target.kind === 'trigger_device' && onChange({ kind: 'unset' })}
      >
        {t('flowEditor.form.target.modeChoose')}
      </button>
    </div>
  );

  if (eventOnly && target.kind === 'trigger_device') {
    return (
      <section className="space-y-2" data-testid="flow-form-target">
        <h2 className="text-sm font-semibold">{t('flowEditor.form.target.title')}</h2>
        {modeChoice}
        <p className="text-sm text-muted-foreground" data-testid="flow-form-target-trigger-device">{t('flowEditor.form.target.triggerDevice')}</p>
      </section>
    );
  }

  if (target.kind !== 'target') {
    return (
      <section className="space-y-2" data-testid="flow-form-target">
        <h2 className="text-sm font-semibold">{t('flowEditor.form.target.title')}</h2>
        {modeChoice}
        {!readOnly && (
          <p role="alert" className="rounded border border-destructive/40 bg-destructive/10 p-2 text-sm text-destructive" data-testid="flow-form-target-unset">
            {t('flowEditor.form.target.unset')}
          </p>
        )}
        {partnerWide && <p className="text-xs text-muted-foreground">{t('flowEditor.form.target.partnerWide')}</p>}
        <div className="flex flex-wrap gap-2" data-testid="flow-form-target-pick">
          {modes.map((mode) => (
            <button
              key={mode}
              type="button"
              aria-pressed={false}
              disabled={readOnly}
              data-testid={`flow-form-target-pick-${mode}`}
              className="rounded-md border px-3 py-1.5 text-sm"
              onClick={() => onChange({ kind: 'target', target: START_TARGET[mode] })}
            >
              {tc(/* i18n-dynamic */ `filters.targets.modes.${mode}`)}
            </button>
          ))}
        </div>
      </section>
    );
  }

  const value: DeploymentTargetConfig = target.target;
  return (
    <section className="space-y-2" data-testid="flow-form-target">
      <h2 className="text-sm font-semibold">{t('flowEditor.form.target.title')}</h2>
      {modeChoice}
      {needsChoice && !readOnly && (
        <div role="status" className="flex flex-wrap items-center gap-2 rounded border border-amber-500/40 bg-amber-500/10 p-2 text-sm" data-testid="flow-form-target-choose">
          <span>{t('flowEditor.form.target.choose')}</span>
          <button type="button" className="rounded border px-2 py-0.5 text-xs" data-testid="flow-form-target-confirm" onClick={onConfirm}>
            {t('flowEditor.form.target.keep')}
          </button>
        </div>
      )}
      {partnerWide && <p className="text-xs text-muted-foreground">{t('flowEditor.form.target.partnerWide')}</p>}
      {readOnly ? (
        <pre className="rounded border bg-muted/40 p-2 text-xs" data-testid="flow-form-target-readonly">{JSON.stringify(value, null, 2)}</pre>
      ) : (
        <DeviceTargetSelector
          value={value}
          onChange={(next) => onChange({ kind: 'target', target: next })}
          modes={modes}
          orgId={partnerWide ? undefined : orgId}
          groupOwnerScope={partnerWide ? 'partner' : 'organization'}
          onUnavailableGroupsChange={setUnavailableGroupIds}
          onReadFailedChange={onReadFailedChange}
          executionTarget
        />
      )}
      {unavailableGroupIds.length > 0 && (
        <p role="alert" className="rounded border border-destructive/40 bg-destructive/10 p-2 text-sm text-destructive" data-testid="flow-form-target-group-unavailable">
          {t('flowEditor.form.target.groupUnavailable')}
        </p>
      )}
    </section>
  );
}
