import { Fragment } from 'react';
import { useTranslation } from 'react-i18next';
import { Layers, ShieldMinus } from 'lucide-react';
import { i18n } from '@/lib/i18n';
import ReadFailedLine from '@/components/shared/ReadFailedLine';
import { DeviceGroupLink } from '../TargetLink';
import { FEATURE_META, type FeatureType } from '../featureTabs/types';
import type { FeatureState } from './featureState';
import { featureInEffect, outrankedFor, restrictingFor, type PolicyPrecedence } from './precedenceApi';

/** Stands for the group links in the translated sentence. */
const GROUPS_HERE = '[[groups]]';

type OutrankedLineProps = {
  /** The organization that owns the policy, and with it every group it applies to; null for a policy of the MSP. */
  policyOrgId: string | null;
  featureType: FeatureType;
  state: FeatureState;
  precedence: PolicyPrecedence | null;
  /** Given when the answer could not be read: the line then says so, with a Retry. */
  onReadAgain?: () => unknown;
};

/**
 * "Outranked on N devices" for the open feature (#12472, plan W05a O3): where
 * a more specific or higher-priority policy wins this feature. Renders nothing
 * when the answer is not there yet, zero, or silent about the feature; an
 * answer that could not be read is said. Capped is its
 * own message with no number. There is no device-list filter by policy, so
 * the line points at a device's Configuration tab instead of a link.
 */
export default function OutrankedLine({ policyOrgId, featureType, state, precedence, onReadAgain }: OutrankedLineProps) {
  useTranslation('policies');
  const outranked = outrankedFor(precedence, featureType, state);
  const restricting = restrictingFor(precedence, featureType, state);
  return (
    <>
      <ReadFailedLine
        label={FEATURE_META[featureType].label}
        message={i18n.t('policies:configurationPolicies.outranked.notRead')}
        onReadAgain={!precedence && featureInEffect(state) ? onReadAgain : undefined}
        variant="warning"
        testId="config-policy-outranked-failed"
      />
      {restricting && <RestrictingNote policyOrgId={policyOrgId} featureType={featureType} {...restricting} />}
      {outranked && <OutrankedNote outranked={outranked} />}
    </>
  );
}

/**
 * Remote access and containment: where this policy comes through a group that
 * matches on details the device reports, it only restricts. Peripheral control
 * (#14069): where it comes through a group the device is a member of but does
 * not run in, it applies only to the device classes where it is at least as
 * strict; the devices not admitted yet get it in full once they are. Names the
 * groups.
 */
function RestrictingNote({ policyOrgId, featureType, count, groups, awaitingAdmission }: {
  policyOrgId: string | null;
  featureType: FeatureType;
  count: number;
  groups: Array<{ id: string; name: string | null }>;
  awaitingAdmission: number;
}) {
  const detail = featureType === 'peripheral_control'
    ? i18n.t('policies:configurationPolicies.restricting.peripheralDetail', { groups: GROUPS_HERE })
    : i18n.t('policies:configurationPolicies.restricting.detail', { groups: GROUPS_HERE });
  const [before, after] = detail.split(GROUPS_HERE);
  return (
    <div
      data-testid="config-policy-restricting"
      role="note"
      className="flex items-start gap-2 rounded-md border bg-muted/40 px-3 py-2 text-sm"
    >
      <ShieldMinus className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <p>
        <span className="font-medium">{i18n.t('policies:configurationPolicies.restricting.line', { count })}</span>{' '}
        <span className="text-muted-foreground">
          {before}
          {groups.map((group, index) => (
            <Fragment key={group.id}>
              {index > 0 && ', '}
              {group.name === null
                ? i18n.t('policies:configurationPolicies.appliesToPanel.unnamedTarget', { id: group.id.slice(0, 8) })
                : <DeviceGroupLink id={group.id} name={group.name} orgId={policyOrgId ?? undefined} className="align-bottom" />}
            </Fragment>
          ))}
          {after}
        </span>
        {awaitingAdmission > 0 && (
          <>
            {' '}
            <span data-testid="config-policy-restricting-awaiting-admission" className="text-muted-foreground">
              {i18n.t('policies:configurationPolicies.restricting.awaitingAdmission', { count: awaitingAdmission })}
            </span>
          </>
        )}
      </p>
    </div>
  );
}

function OutrankedNote({ outranked }: { outranked: NonNullable<ReturnType<typeof outrankedFor>> }) {
  return (
    <div
      data-testid="config-policy-outranked"
      data-state={outranked.kind}
      role="note"
      className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm"
    >
      <Layers className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
      {outranked.kind === 'capped' ? (
        <p>
          <span className="font-medium">{i18n.t('policies:configurationPolicies.outranked.capped')}</span>{' '}
          <span className="text-muted-foreground">{i18n.t('policies:configurationPolicies.outranked.openDevice')}</span>
        </p>
      ) : (
        <p>
          <span className="font-medium">{i18n.t('policies:configurationPolicies.outranked.line', { count: outranked.count })}</span>{' '}
          <span className="text-muted-foreground">
            {i18n.t('policies:configurationPolicies.outranked.detail', { reached: outranked.reached })} {i18n.t('policies:configurationPolicies.outranked.openDevice')}
          </span>
        </p>
      )}
    </div>
  );
}
