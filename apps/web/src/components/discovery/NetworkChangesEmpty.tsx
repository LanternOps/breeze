import { useTranslation } from 'react-i18next';
import HashLink from '../shared/HashLink';
import type { ChangeProfile } from './useNetworkChanges';
import type { AskedChanges } from './networkChangeFilter';

interface NetworkChangesEmptyProps {
  asked: AskedChanges;
  siteId: string | null;
  profiles: readonly ChangeProfile[];
  /** False when they could not be read: nothing is said about them then. */
  profilesKnown: boolean;
  onShowAcknowledged: () => void;
  onClearFilters: () => void;
}

const BUTTON = 'inline-flex items-center rounded-md border px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted';

/**
 * Why no change is listed. Discovery-scan changes are only recorded for
 * profiles with Alerting on and a recording sub-toggle set (assetApproval.ts
 * gates `shouldAlert` on it, and discoveryWorker.ts only then inserts a
 * network_change_event), so an empty list says that too, or it reads as a bug.
 */
export default function NetworkChangesEmpty({ asked, siteId, profiles, profilesKnown, onShowAcknowledged, onClearFilters }: NetworkChangesEmptyProps) {
  const { t } = useTranslation('discovery');
  const isNarrowed = siteId !== null || asked.profile !== null || asked.type !== null || asked.since !== null || asked.baseline !== null;
  const isFiltered = isNarrowed || asked.state !== 'unacknowledged';

  const showAcknowledged = (
    <button type="button" onClick={onShowAcknowledged} className={BUTTON}>{t('networkChangesPanel.actions.showAcknowledged')}</button>
  );
  // Without a filter the list leaves out the acknowledged ones, so only "all" may say that there are none.
  const reason = !isNarrowed && asked.state === 'all' ? (
    <p className="text-sm font-medium text-foreground">{t('networkChangesPanel.empty.noEventsTitle')}</p>
  ) : !isFiltered ? (
    <div className="space-y-3 text-sm">
      <p className="font-medium text-foreground">{t('networkChangesPanel.empty.noneUnacknowledged')}</p>
      {showAcknowledged}
    </div>
  ) : (
    <div className="space-y-3 text-sm text-muted-foreground">
      <p>{t('networkChangesPanel.empty.filtered')}</p>
      <button type="button" onClick={onClearFilters} className={BUTTON}>{t('networkChangesPanel.actions.clearFilters')}</button>
    </div>
  );

  if (profilesKnown && profiles.length === 0 && !isFiltered) {
    return (
      <div className="mx-auto max-w-xl space-y-3 py-8 text-center text-sm text-muted-foreground" data-testid="changes-no-profiles-hint">
        <div className="space-y-1">
          <p className="font-medium text-foreground">{t('networkChangesPanel.empty.noProfilesTitle')}</p>
          <p>{t('networkChangesPanel.empty.noProfilesDescription')}</p>
        </div>
        <HashLink hash="profiles" className={BUTTON} data-testid="changes-create-profile">{t('networkChangesPanel.actions.goToProfiles')}</HashLink>{' '}
        {/* Changes stay when their profile is deleted. */}
        {showAcknowledged}
      </div>
    );
  }

  // A baseline records by its own alert settings, whatever its site's profiles say. Otherwise the one
  // profile asked for, or all of the site: a disabled site is not masked by an enabled profile elsewhere.
  const chosen = asked.profile === null ? undefined : profiles.find((profile) => profile.id === asked.profile);
  const inScope = asked.profile !== null ? (chosen ? [chosen] : [])
    : siteId === null ? profiles : profiles.filter((profile) => profile.siteId === siteId);
  const recordsNothing = profilesKnown && asked.baseline === null && inScope.length > 0 && inScope.every((profile) => !profile.recordsChanges);
  if (!recordsNothing) return <div className="py-8 text-center">{reason}</div>;
  return (
    <div className="mx-auto max-w-xl space-y-3 py-8 text-center text-sm text-muted-foreground" data-testid="changes-alerting-hint">
      {reason}
      <p>
        {chosen
          ? t('networkChangesPanel.empty.profileAlertingDisabled', { profile: chosen.name })
          : t('networkChangesPanel.empty.alertingDisabled')}
        {' '}<span className="font-medium text-foreground">{t('networkChangesPanel.empty.enableAlerting')}</span>{' '}
        {t('networkChangesPanel.empty.enableAlertingSuffix')}
      </p>
    </div>
  );
}
