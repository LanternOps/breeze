import { useTranslation } from 'react-i18next';
import { ActionMenu, type ActionMenuItem } from '../../shared/ActionMenu';
import { entityHref } from '../../shared/EntityLink';
import type { ConfigPolicyReach } from '../appliesTo/appliesToApi';
import type { PolicyStatus } from './PolicyHeader';
import { usePolicyStateActions } from './PolicyStateActions';

type PolicyRowStateMenuProps = {
  policy: { id: string; name: string; status: PolicyStatus };
  reach: ConfigPolicyReach | null;
  childPolicyCount: number;
  /** The policy applies nowhere yet: activating it starts with that choice, on its own page. */
  needsTarget: boolean;
  onChanged: () => void;
};

/** Activate, Deactivate, Archive and Restore for a row of the list, as on the policy's own page. */
export default function PolicyRowStateMenu({ policy, reach, childPolicyCount, needsTarget, onChanged }: PolicyRowStateMenuProps) {
  const { t } = useTranslation('policies');
  const { actions, dialog } = usePolicyStateActions({
    policyId: policy.id,
    policyName: policy.name,
    status: policy.status,
    reach,
    childPolicyCount,
    readOnly: false,
    onChanged,
  });
  const items: ActionMenuItem[] = actions.map((action) => {
    const testId = `config-policy-row-${action.id}`;
    if (action.id === 'activate' && needsTarget) {
      return {
        id: action.id,
        label: t('configurationPolicies.configPolicyList.openToActivate'),
        hint: t('configurationPolicies.configPolicyList.openToActivateHint'),
        href: entityHref('policy', policy.id),
        testId,
      };
    }
    return {
      id: action.id,
      label: action.label,
      hint: action.blockedReason ?? action.hint,
      disabled: !!action.blockedReason,
      onSelect: () => void action.run?.({ mode: 'ids', ids: [policy.id], facts: [] }),
      testId,
    };
  });
  return (
    <>
      <ActionMenu
        label={t('configurationPolicies.configPolicyList.moreActionsFor', { name: policy.name })}
        items={items}
        testId="config-policy-row-more"
        triggerClassName="inline-flex h-8 w-8 items-center justify-center rounded-md border hover:bg-muted"
      />
      {dialog}
    </>
  );
}
