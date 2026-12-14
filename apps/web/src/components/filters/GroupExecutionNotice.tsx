import { useTranslation } from 'react-i18next';
import { isRestrictOnlyFromSelfReportedGroup, type ConfigFeatureType, type GroupExecutionVerdict } from '@breeze/shared';
import { brokenGroupReason } from '@/lib/groupExecutionVerdicts';
import { configFeatureLabel } from '../configurationPolicies/configPolicyLabels';
import { FILTER_FIELDS } from './filterFields';

type GroupExecutionNoticeProps = {
  verdict: GroupExecutionVerdict | undefined;
  /**
   * `execution`: the target only runs things (scripts, automations, software
   * deployments). `policy`: a configuration policy assignment, worded from the
   * policy's own features.
   */
  context?: 'execution' | 'policy';
  /** Names the group in the text, where the notice is not beside it. */
  groupName?: string;
  className?: string;
};

const fieldLabel = (key: string) => FILTER_FIELDS.find((field) => field.key === key)?.label ?? key;

/** What a feature will do with a chosen group, before it is saved. Nothing when the group's members run. */
export function GroupExecutionNotice({ verdict, context = 'execution', groupName, className = '' }: GroupExecutionNoticeProps) {
  const { t } = useTranslation('common');
  if (!verdict || verdict.execution.source !== 'refused') return null;
  const { reason, fields = [], causeGroupId } = verdict.execution;
  const viaReference = causeGroupId ? causeGroupId.toLowerCase() !== verdict.groupId.toLowerCase() : undefined;
  const labels = fields.map(fieldLabel).join(', ');
  const reportedFields = reason === 'refused_fields' && fields.length > 0;

  let sentences: string[];
  if (context === 'policy') {
    const effect = verdict.policyEffect;
    if (!effect || effect.skips.length === 0) return null;
    const names = (types: string[]) => types.map((type) => configFeatureLabel(type as ConfigFeatureType)).join(', ');
    // The server lists every gated feature as skipping. Some of them still
    // restrict a device through the group, so those are not said to skip it.
    const restrictOnly = effect.skips.filter((type) => isRestrictOnlyFromSelfReportedGroup(type as ConfigFeatureType));
    const notApplied = effect.skips.filter((type) => type !== 'helper' && !restrictOnly.includes(type));
    sentences = [
      reportedFields
        ? (viaReference
          ? t('filters.groupExecution.policy.fieldsReferenced', { fields: labels })
          : t('filters.groupExecution.policy.fields', { fields: labels }))
        : brokenGroupReason(reason, viaReference),
      restrictOnly.length > 0
        ? t('policies:configurationPolicies.appliesToPanel.selfReportedGroup.restrictOnly', { features: names(restrictOnly) })
        : '',
      effect.skips.includes('helper') ? t('policies:configurationPolicies.appliesToPanel.selfReportedGroup.helperCeiling') : '',
      notApplied.length > 0
        ? t('filters.groupExecution.policy.skips', { count: notApplied.length, features: names(notApplied) })
        : '',
      effect.applies.length > 0
        ? t('filters.groupExecution.policy.applies', { count: effect.applies.length, features: names(effect.applies) })
        : '',
    ];
  } else if (reportedFields) {
    sentences = [viaReference
      ? t('filters.groupExecution.skipFieldsReferenced', { fields: labels })
      : t('filters.groupExecution.skipFields', { fields: labels })];
  } else {
    sentences = [t('filters.groupExecution.skip'), brokenGroupReason(reason, viaReference)];
  }

  return (
    <p data-testid={`group-execution-notice-${verdict.groupId}`} className={`text-xs text-warning-ink ${className}`}>
      {groupName ? <span className="font-medium">{`${groupName}: `}</span> : null}
      {sentences.filter(Boolean).join(' ')}
    </p>
  );
}
