import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { FlowPrefill } from '@/lib/flowPrefill';

/** Says what the run dialog filled in, and what the person does next (#15671). */
export function FlowPrefillNotice({ prefill, canSave }: {
  prefill: FlowPrefill;
  /** The person may save the flow: else the steps after this one are not theirs. */
  canSave: boolean;
}) {
  const { t } = useTranslation('scriptSchedule');
  const { type, items } = prefill.target;
  const script = prefill.script.name;
  return (
    <div role="status" className="max-w-3xl space-y-1 rounded border bg-muted/40 p-3 text-sm" data-testid="flow-prefill-notice">
      <p className="font-medium">
        {items.length === 1
          ? t('notice.item', { script, name: items[0]!.name })
          : t(/* i18n-dynamic */ `notice.${type}`, { script, count: items.length })}
      </p>
      {canSave && (
        <>
          <p>{t('notice.next')}</p>
          <p>{t('notice.approval')}</p>
          {type === 'devices' && items.length > 1 && <p>{t('notice.moved')}</p>}
        </>
      )}
    </div>
  );
}

/** The address names a choice that is not here: used, too old, or another person's. */
export function FlowPrefillGone() {
  const { t } = useTranslation('scriptSchedule');
  return <p role="status" className="max-w-3xl rounded border bg-muted/40 p-3 text-sm" data-testid="flow-prefill-gone">{t('notice.gone')}</p>;
}
