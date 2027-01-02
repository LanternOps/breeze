import { useTranslation } from 'react-i18next';
import { isExecutionGatedFeatureType, isRestrictOnlyFromNonExecutionGroup, isRestrictOnlyFromSelfReportedGroup, type ConfigFeatureType, type GroupExecutionVerdict } from '@breeze/shared';
import { useJwtClaims } from '@/lib/authScope';
import { brokenGroupReason } from '@/lib/groupExecutionVerdicts';
import { configFeatureLabel } from '../configurationPolicies/configPolicyLabels';
import { reviewListHref } from '../devices/admissions/admissionHash';
import { fieldLabel } from './filterFields';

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
  /**
   * The group belongs to the partner. A person of one organization cannot open
   * its review list (the server answers 403), so the Review link is left out
   * for them.
   */
  partnerWide?: boolean;
  /**
   * The assignment also has a role or operating system filter, so fewer devices
   * than the group admits can be reached: the sentence then names no number.
   */
  filtered?: boolean;
  className?: string;
};

/**
 * Whether admission changes what a policy does on a reviewed group: the group
 * is reviewed and the policy has a feature that runs on the device
 * (execution-gated) or applies in full only once a device is admitted
 * (Peripheral Control). A policy of protective features only, or a verdict
 * without the policy's feature list, is unchanged by admission.
 */
export function admissionChangesPolicy(verdict: GroupExecutionVerdict): boolean {
  if (verdict.execution.source !== 'admissions') return false;
  const applies = (verdict.policyEffect?.applies ?? []) as ConfigFeatureType[];
  return applies.some((type) => isExecutionGatedFeatureType(type) || isRestrictOnlyFromNonExecutionGroup(type));
}

/**
 * Whether this person can open the review list of a partner-wide group: not in
 * a session of one organization, and not before it is known whose session it is.
 */
export function useCanOpenPartnerReview(): boolean {
  const jwt = useJwtClaims();
  return jwt.status === 'resolved' && (jwt.claims.scope === 'partner' || jwt.claims.scope === 'system');
}

function ReviewLink({ groupId }: { groupId: string }) {
  const { t } = useTranslation('common');
  return (
    <>
      {' '}
      <a
        href={reviewListHref(groupId, 'proposed')}
        data-testid="group-execution-review-link"
        className="font-medium text-primary-ink underline underline-offset-2"
      >
        {t('filters.groupExecution.admissions.review')}
      </a>
      .
    </>
  );
}

function PartnerReviewLink({ groupId }: { groupId: string }) {
  return useCanOpenPartnerReview() ? <ReviewLink groupId={groupId} /> : null;
}

/** What a feature will do with a chosen group, before it is saved. Nothing when the group's members run. */
export function GroupExecutionNotice({ verdict, context = 'execution', groupName, partnerWide = false, filtered = false, className = '' }: GroupExecutionNoticeProps) {
  const { t } = useTranslation('common');
  if (!verdict) return null;
  const names = (types: string[]) => types.map((type) => configFeatureLabel(type as ConfigFeatureType)).join(', ');
  const restrictSentences = (types: string[], helper: boolean) => [
    types.length > 0
      ? t('policies:configurationPolicies.appliesToPanel.selfReportedGroup.restrictOnly', { features: names(types) })
      : '',
    helper ? t('policies:configurationPolicies.appliesToPanel.selfReportedGroup.helperCeiling') : '',
  ];
  if (verdict.execution.source === 'admissions') {
    const { admitted = 0, proposed = 0 } = verdict.execution;
    let runsOn: string[];
    if (context === 'policy') {
      // The server sends every feature as applying. Worded from the features, as
      // Effective Config is: execution-gated ones run on admitted devices, those
      // that also restrict the other members say that instead, Peripheral Control applies in full after admission, protective ones
      // say nothing here. A policy with neither, or a verdict without the
      // feature list, says nothing: admission changes nothing it does, so the
      // proposal count and Review link are left out too.
      if (!admissionChangesPolicy(verdict)) return null;
      const applies = (verdict.policyEffect?.applies ?? []) as ConfigFeatureType[];
      const restrictOnly = applies.filter(isRestrictOnlyFromSelfReportedGroup);
      const runsScripts = applies.some((type) => isExecutionGatedFeatureType(type) && type !== 'helper' && !restrictOnly.includes(type));
      const hasPeripheral = applies.some((type) => isRestrictOnlyFromNonExecutionGroup(type));
      runsOn = [
        runsScripts
          ? (admitted > 0
            ? t('filters.groupExecution.admissions.policyRunsOn', { count: admitted })
            : t('filters.groupExecution.admissions.policyRunsOnNone'))
          : '',
        ...restrictSentences(restrictOnly, applies.includes('helper')),
        hasPeripheral ? t('filters.groupExecution.admissions.policyPeripheral') : '',
      ];
    } else {
      runsOn = [admitted > 0
        ? (filtered
          ? t('filters.groupExecution.admissions.runsOnFiltered')
          : t('filters.groupExecution.admissions.runsOn', { count: admitted }))
        : t('filters.groupExecution.admissions.runsOnNone')];
    }
    const sentences = [...runsOn, admitted > 0 && proposed > 0 ? t('filters.groupExecution.admissions.proposed', { count: proposed }) : ''].filter(Boolean);
    const Review = partnerWide ? PartnerReviewLink : ReviewLink;
    return (
      <p data-testid={`group-execution-notice-${verdict.groupId}`} className={`text-xs text-muted-foreground ${className}`}>
        {groupName ? <span className="font-medium">{`${groupName}: `}</span> : null}
        {sentences.join(' ')}
        {proposed > 0 ? <Review groupId={verdict.groupId} /> : null}
      </p>
    );
  }
  if (verdict.execution.source !== 'refused') return null;
  const { reason, fields = [], causeGroupId } = verdict.execution;
  const viaReference = causeGroupId ? causeGroupId.toLowerCase() !== verdict.groupId.toLowerCase() : undefined;
  const labels = fields.map(fieldLabel).join(', ');
  const reportedFields = reason === 'refused_fields' && fields.length > 0;

  let sentences: string[];
  if (context === 'policy') {
    const effect = verdict.policyEffect;
    if (!effect || effect.skips.length === 0) return null;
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
      ...restrictSentences(restrictOnly, effect.skips.includes('helper')),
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
