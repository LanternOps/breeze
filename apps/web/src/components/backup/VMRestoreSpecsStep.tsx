
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';

/**
 * VM Restore Wizard — Step 3: VM Specifications
 *
 * Configure memory, CPU, and disk resources for the restored VM.
 * Pre-filled from the backup's hardware profile estimate; without one the
 * values are a suggestion, and the step says so.
 */

/** Where the memory, CPU and disk values come from. */
export type SpecsSource = 'loading' | 'measured' | 'suggested';

type VMRestoreSpecsStepProps = {
  memoryMB: number;
  cpuCount: number;
  diskGB: number;
  source: SpecsSource;
  onMemoryChange: (v: number) => void;
  onCpuChange: (v: number) => void;
  onDiskChange: (v: number) => void;
};

export function SuggestedSpecsNote() {
  const { t } = useTranslation('backup');
  return (
    <p
      role="status"
      data-testid="vm-specs-suggested"
      className="mt-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
    >
      {t('vMRestoreSpecsStep.suggestedNotMeasured')}
    </p>
  );
}

export default function VMRestoreSpecsStep({
  memoryMB,
  cpuCount,
  diskGB,
  source,
  onMemoryChange,
  onCpuChange,
  onDiskChange,
}: VMRestoreSpecsStepProps) {
  const { t } = useTranslation('backup');
  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-base font-semibold text-foreground">{t('vMRestoreSpecsStep.vmSpecifications')}</h3>
        <p className="text-sm text-muted-foreground">
          {source === 'measured'
            ? t('vMRestoreSpecsStep.configureResourcesForTheVirtualMachinePreFilled')
            : t('vMRestoreSpecsStep.configureResourcesForTheVirtualMachine')}
        </p>
        {source === 'loading' && (
          <p role="status" className="mt-1 text-sm text-muted-foreground">{t('vMRestoreSpecsStep.readingHardware')}</p>
        )}
        {source === 'suggested' && <SuggestedSpecsNote />}
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        <div className="space-y-2">
          <label htmlFor="vm-memory" className="text-xs font-medium text-muted-foreground">{t('vMRestoreSpecsStep.memoryMb')}</label>
          <input
            id="vm-memory"
            type="number"
            min={512}
            step={512}
            value={memoryMB}
            onChange={(e) => onMemoryChange(Number(e.target.value) || 4096)}
            disabled={source === 'loading'}
            className="w-full rounded-md border bg-background px-3 py-2 text-sm"
          />
        </div>
        <div className="space-y-2">
          <label htmlFor="vm-cpu" className="text-xs font-medium text-muted-foreground">{t('vMRestoreSpecsStep.cpuCount')}</label>
          <input
            id="vm-cpu"
            type="number"
            min={1}
            max={64}
            value={cpuCount}
            onChange={(e) => onCpuChange(Number(e.target.value) || 2)}
            disabled={source === 'loading'}
            className="w-full rounded-md border bg-background px-3 py-2 text-sm"
          />
        </div>
        <div className="space-y-2">
          <label htmlFor="vm-disk" className="text-xs font-medium text-muted-foreground">{t('vMRestoreSpecsStep.diskGb')}</label>
          <input
            id="vm-disk"
            type="number"
            min={10}
            value={diskGB}
            onChange={(e) => onDiskChange(Number(e.target.value) || 80)}
            disabled={source === 'loading'}
            className="w-full rounded-md border bg-background px-3 py-2 text-sm"
          />
        </div>
      </div>
    </div>
  );
}
