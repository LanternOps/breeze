import { ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import ReadFailed from '../shared/ReadFailed';
import { StateRegion, type LoadError } from '../shared/states';

export type UpdateRing = {
  id: string;
  name: string;
  ringOrder: number;
  deferralDays: number;
  enabled: boolean;
};

type RingSelectorProps = {
  rings: UpdateRing[];
  selectedRingId: string | null;
  onChange: (ringId: string | null) => void;
  loading?: boolean;
  /** Why the rings could not be read: without it a choice of "all rings" reads as if there were none. */
  failure?: LoadError | null;
  onRetry?: () => unknown;
  className?: string;
};

export default function RingSelector({
  rings,
  selectedRingId,
  onChange,
  loading,
  failure,
  onRetry,
  className,
}: RingSelectorProps) {
  const { t } = useTranslation('patches');
  const sorted = [...rings].sort((a, b) => a.ringOrder - b.ringOrder);

  return (
    <StateRegion label={t('ringSelector.label')} className={cn('flex flex-wrap items-center gap-2', className)}>
      <label htmlFor="patch-ring-selector" className="text-sm font-medium text-muted-foreground whitespace-nowrap">
        {t('ringSelector.label')}
      </label>
      <div className="relative">
        <select
          id="patch-ring-selector"
          value={selectedRingId ?? ''}
          onChange={(e) => onChange(e.target.value || null)}
          disabled={loading}
          className="h-9 w-full appearance-none rounded-md border bg-background pl-3 pr-8 text-sm font-medium focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-50 sm:w-52"
        >
          <option value="">{t('ringSelector.allRings')}</option>
          {/* The page can be on a ring whose name is not loaded: never shown as "all rings". */}
          {selectedRingId && !rings.some((ring) => ring.id === selectedRingId) && (
            <option value={selectedRingId}>{t('ringSelector.unknownRing')}</option>
          )}
          {sorted.map((ring) => (
            <option key={ring.id} value={ring.id}>
              {t('ringSelector.ringOption', {
                name: ring.name,
                order: ring.ringOrder,
                days: ring.deferralDays,
              })}
            </option>
          ))}
        </select>
        <ChevronDown className="pointer-events-none absolute right-2 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
      </div>
      {failure?.kind === 'forbidden' ? (
        <p role="alert" className="text-xs text-muted-foreground" data-testid="patch-ring-selector-denied">
          {t('patchesPage.errors.fetchRingsSentence')} {t('common:shared.accessDenied.message')}
        </p>
      ) : failure && onRetry ? (
        <ReadFailed
          message={t('patchesPage.errors.fetchRingsSentence')}
          onRetry={onRetry}
          retrying={loading}
          testId="patch-ring-selector-failed"
        />
      ) : null}
    </StateRegion>
  );
}
