import { useMemo, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { isFlowFormDeviceAction, recognizeFlowForm, type DeploymentTargetConfig, type FlowDetailDto } from '@breeze/shared';
import { TargetCountRegion } from '../filters/TargetCount';
import { RUN_EXCLUDED_STATUS, useTargetCount } from '../filters/useTargetCount';

/**
 * The devices the flow names, or null when no number can be told beforehand:
 * the device of an event, a value the run fills in, or a document written by hand.
 */
function countableTarget(definition: unknown): DeploymentTargetConfig | null {
  const form = recognizeFlowForm(definition);
  if (!form.formShaped || form.values.target.kind !== 'target' || !form.values.actions.some(isFlowFormDeviceAction)) return null;
  const { target } = form.values.target;
  if (target.type === 'filter' && !target.filter) return null;
  return JSON.stringify(target).includes('{{') ? null : target;
}

/** What a run started now reaches, in the question before a flow is enabled or run: the number of the target picker. */
export function FlowTargetCount({ flow, orgId }: { flow: Pick<FlowDetailDto, 'definition' | 'ownerScope'>; orgId?: string }): JSX.Element | null {
  const { t } = useTranslation('common');
  const target = useMemo(() => countableTarget(flow.definition), [flow.definition]);
  const allOrgs = !orgId && flow.ownerScope === 'partner';
  const known = allOrgs || Boolean(orgId);
  const counted = !known || !target ? null
    : target.type === 'all' ? { type: 'all' as const }
      : target.type === 'filter' && target.filter ? { type: 'filter' as const, filter: target.filter } : null;
  const read = useTargetCount({ target: counted, orgId, allOrgs, excludeStatus: RUN_EXCLUDED_STATUS });
  if (!target || !known) return null;
  return (
    <div className="rounded-md border bg-muted/40 p-3 text-sm" data-testid="flow-target-count">
      <p className="text-muted-foreground">{t('filters.targets.count.runReaches')}</p>
      <div className="font-medium">
        {target.type === 'devices' ? t('filters.targets.selectedDevices', { count: target.deviceIds?.length ?? 0 })
          : target.type === 'groups' ? t('filters.targets.selectedGroups', { count: target.groupIds?.length ?? 0 })
            : <TargetCountRegion read={read} allOrgs={allOrgs} />}
      </div>
    </div>
  );
}
