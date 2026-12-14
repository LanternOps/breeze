// The review-list bar above the Devices list while a reviewed group is chosen
// (#13824 A3b): each count opens its set (ui-coherence rule 5), and a note says
// which of the group's fields the device reports itself.
import { GROUP_ADMISSION_STATES, type GroupAdmissionState } from '@breeze/shared';
import { useTranslation } from 'react-i18next';
import { FILTER_FIELDS } from '../../filters/filterFields';
import { admissionStateLabel } from './AdmissionCell';
import type { ReviewList } from './useReviewList';

const COUNT_KEY = {
  admitted: 'admitted', proposed: 'proposed', removal_proposed: 'removalProposed',
  dismissed: 'dismissed', pinned_unmatched: 'pinnedUnmatched',
} as const;

const chip = 'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition';

export function AdmissionReviewBar({ review, filter, onFilter }: {
  review: ReviewList;
  filter: GroupAdmissionState | null;
  onFilter: (next: GroupAdmissionState | null) => void;
}) {
  const { t } = useTranslation('devices');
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
          <button key={state} type="button" data-testid={`admission-filter-${state}`} aria-pressed={filter === state}
            className={chipClass(filter === state)} onClick={() => onFilter(state)}>
            {admissionStateLabel(t, state)}{review.hasData && !review.loading && <> <span className="tabular-nums">{review.counts[COUNT_KEY[state]]}</span></>}
          </button>
        ))}
        {review.loading && <span className="text-xs text-muted-foreground" role="status">{t('admissions.review.loading')}</span>}
      </div>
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
