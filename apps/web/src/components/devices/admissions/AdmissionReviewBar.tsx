// The review-list bar above the Devices list while a reviewed group is chosen
// (#13824 A3b): each count opens its set (ui-coherence rule 5), and a note says
// which of the group's fields the device reports itself.
import { useEffect, useState } from 'react';
import { GROUP_ADMISSION_STATES, type GroupAdmissionState } from '@breeze/shared';
import { useTranslation } from 'react-i18next';
import { applyOrgSwitch, keepHashAcrossOrgSwitch } from '../../../lib/orgSwitch';
import { FILTER_FIELDS } from '../../filters/filterFields';
import { EntityLink } from '../../shared/EntityLink';
import { reviewHashAcrossOrgSwitch } from './admissionHash';
import { admissionStateLabel } from './AdmissionCell';
import type { ReviewList } from './useReviewList';

const COUNT_KEY = {
  admitted: 'admitted', proposed: 'proposed', removal_proposed: 'removalProposed',
  dismissed: 'dismissed', pinned_unmatched: 'pinnedUnmatched',
} as const;

const chip = 'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition';

/** Shown to a caller who may review a partner-wide group while one organization is selected. */
export function AllOrgsReviewNote() {
  const { t } = useTranslation('devices');
  const [switching, setSwitching] = useState(false);
  // The switch keeps the hash, which names the group and the admission filter.
  useEffect(() => keepHashAcrossOrgSwitch(() => reviewHashAcrossOrgSwitch(window.location.hash)), []);
  const selectAll = async () => {
    setSwitching(true);
    try {
      await applyOrgSwitch(null, t('common:layout.org.toast.showingAll'));
    } finally {
      setSwitching(false);
    }
  };
  return (
    <p className="flex flex-wrap items-center gap-2 border-b px-4 py-3 text-xs text-muted-foreground" data-testid="admission-select-all-orgs">
      {t('admissions.review.selectAllOrgs')}
      <button type="button" className="rounded border px-2 py-0.5 text-foreground hover:bg-muted disabled:opacity-50"
        data-testid="admission-select-all-orgs-switch" disabled={switching} onClick={() => void selectAll()}>
        {t('common:layout.org.allOrganizations')}
      </button>
    </p>
  );
}

/** The check behind {@link AllOrgsReviewNote} failed. */
export function ReviewCheckError({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { t } = useTranslation('devices');
  return (
    <p role="alert" className="flex items-center gap-2 border-b px-4 py-3 text-xs text-destructive" data-testid="admission-check-error">
      {t('admissions.review.error', { message })}
      <button type="button" className="rounded border px-2 py-0.5 text-foreground hover:bg-muted" onClick={onRetry}>
        {t('admissions.review.retry')}
      </button>
    </p>
  );
}

export function AdmissionReviewBar({ review, filter, orgFilter, onFilter }: {
  review: ReviewList;
  filter: GroupAdmissionState | null;
  /** The organization the filter is narrowed to (partner-wide groups). */
  orgFilter: string | null;
  onFilter: (next: GroupAdmissionState | null, orgId?: string) => void;
}) {
  const { t } = useTranslation('devices');
  useEffect(() => (review.partnerWide
    ? keepHashAcrossOrgSwitch(() => reviewHashAcrossOrgSwitch(window.location.hash))
    : undefined), [review.partnerWide]);
  const labels = review.fields.map((key) => FILTER_FIELDS.find((f) => f.key === key)?.label ?? key);
  const chipClass = (on: boolean) => `${chip} ${on ? 'border-primary bg-primary/10 text-foreground' : 'text-muted-foreground hover:bg-muted'}`;
  return (
    <div className="space-y-2 border-b px-4 py-3" data-testid="admission-review-bar">
      <div role="group" aria-label={t('admissions.review.filterLabel', { group: review.groupName })} className="flex flex-wrap items-center gap-2">
        <button type="button" data-testid="admission-filter-all" aria-pressed={filter === null}
          className={chipClass(filter === null)} onClick={() => onFilter(null)}>
          {t('admissions.review.all')}
        </button>
        {GROUP_ADMISSION_STATES.map((state) => (
          <button key={state} type="button" data-testid={`admission-filter-${state}`} aria-pressed={filter === state && !orgFilter}
            className={chipClass(filter === state && !orgFilter)} onClick={() => onFilter(state)}>
            {admissionStateLabel(t, state)}{review.hasData && !review.loading && <> <span className="tabular-nums">{review.counts[COUNT_KEY[state]]}</span></>}
          </button>
        ))}
        {review.loading && <span className="text-xs text-muted-foreground" role="status">{t('admissions.review.loading')}</span>}
      </div>
      {!review.loading && review.orgCounts.length > 0 && (
        <ul className="space-y-1" data-testid="admission-org-counts">
          {review.orgCounts.map((org) => (
            <li key={org.orgId} data-testid={`admission-org-${org.orgId}`} className="flex flex-wrap items-center gap-2 text-xs">
              <EntityLink kind="org" id={org.orgId} name={org.orgName} />
              {GROUP_ADMISSION_STATES.filter((state) => org.counts[COUNT_KEY[state]] > 0
                || (filter === state && orgFilter === org.orgId)).map((state) => {
                const on = filter === state && orgFilter === org.orgId;
                return (
                  <button key={state} type="button" data-testid={`admission-org-${org.orgId}-${state}`} aria-pressed={on}
                    className={chipClass(on)} onClick={() => onFilter(state, org.orgId)}>
                    {admissionStateLabel(t, state)} <span className="tabular-nums">{org.counts[COUNT_KEY[state]]}</span>
                  </button>
                );
              })}
            </li>
          ))}
        </ul>
      )}
      {review.error && (
        <p role="alert" className="flex items-center gap-2 text-xs text-destructive" data-testid="admission-review-error">
          {t('admissions.review.error', { message: review.error })}
          <button type="button" className="rounded border px-2 py-0.5 text-foreground hover:bg-muted" onClick={review.reload}>
            {t('admissions.review.retry')}
          </button>
        </p>
      )}
      {labels.length > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="admission-reported-note">
          {t('admissions.review.reportedNote', { count: labels.length, fields: labels.join(', ') })}
        </p>
      )}
      {review.truncated && (
        <p className="text-xs text-muted-foreground" data-testid="admission-truncated-note">{t('admissions.review.truncated')}</p>
      )}
    </div>
  );
}
