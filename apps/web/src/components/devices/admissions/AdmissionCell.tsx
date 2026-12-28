// The Admission column of a reviewed group's review list (#13824 A3b): the
// device's state, who decided and when, when it enrolled, and its id.
import type { GroupAdmissionDevice, GroupAdmissionState } from '@breeze/shared';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';

export function admissionStateLabel(t: TFunction, state: GroupAdmissionState): string {
  switch (state) {
    case 'admitted': return t('admissions.review.state.admitted');
    case 'proposed': return t('admissions.review.state.proposed');
    case 'removal_proposed': return t('admissions.review.state.removalProposed');
    case 'dismissed': return t('admissions.review.state.dismissed');
    case 'pinned_unmatched': return t('admissions.review.state.pinnedUnmatched');
  }
}

/** What the cell says about one device: its state, who decided and when, its enrollment and its id. */
export function AdmissionCellContent({ deviceId, admission, enrolledAt }: {
  deviceId: string;
  admission: Pick<GroupAdmissionDevice['admission'], 'state' | 'decidedBy' | 'decidedAt'> | null;
  enrolledAt: string | null;
}) {
  const { t } = useTranslation('devices');
  return (
    <>
      {admission ? (
        <>
          <div className="font-medium">{admissionStateLabel(t, admission.state)}</div>
          {admission.decidedBy && (
            <div className="text-xs text-muted-foreground">
              {admission.decidedAt
                ? t('admissions.review.decidedBy', { name: admission.decidedBy.name, when: formatDateTime(admission.decidedAt) })
                : admission.decidedBy.name}
            </div>
          )}
          {enrolledAt && (
            <div className="text-xs text-muted-foreground">
              {t('admissions.review.enrolled', { date: formatDateTime(enrolledAt) })}
            </div>
          )}
        </>
      ) : (
        <div className="text-muted-foreground">{'—'}</div>
      )}
      <div className="font-mono text-[11px] text-muted-foreground" title={deviceId}>{deviceId.slice(0, 8)}</div>
    </>
  );
}

export function AdmissionCell({ deviceId, entry }: { deviceId: string; entry: GroupAdmissionDevice | undefined }) {
  return (
    <td className="px-3 py-3 text-sm" data-testid={`admission-cell-${deviceId}`}>
      <AdmissionCellContent deviceId={deviceId} admission={entry?.admission ?? null} enrolledAt={entry?.enrolledAt ?? null} />
    </td>
  );
}
