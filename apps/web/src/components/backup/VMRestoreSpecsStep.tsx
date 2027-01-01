
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';

/**
 * VM Restore Wizard — Step 3: VM Specifications
 *
 * Configure memory, CPU, and disk resources for the restored VM.
 * Pre-filled from the backup's hardware profile estimate; without one the
 * values are a suggestion, and the step says so.
 *
 * A rebuild takes no disk size: its disk gets that of the source. Memory and
 * CPU go with it only when Breeze creates a VM from the disk.
 */

/** Where the memory, CPU and disk values come from. */
export type SpecsSource = 'loading' | 'measured' | 'suggested';

/** An emptied field stays empty: it is no number, and the wizard asks for one. */
const typed = (value: string) => (value.trim() === '' ? Number.NaN : Number(value));
const shown = (value: number) => (Number.isNaN(value) ? '' : value);

type VMRestoreSpecsStepProps = {
  memoryMB: number;
  cpuCount: number;
  diskGB: number;
  source: SpecsSource;
  /** Set for the rebuild engine: whether it also creates a VM. */
  rebuild?: 'disk-only' | 'with-vm';
  /** The rebuild could create a VM: the host runs Windows. */
  mayCreateVm?: boolean;
  onMemoryChange: (v: number) => void;
  onCpuChange: (v: number) => void;
  onDiskChange: (v: number) => void;
};

export function SuggestedSpecsNote({ withDisk = true }: { withDisk?: boolean }) {
  const { t } = useTranslation('backup');
  return (
    <p
      role="status"
      data-testid="vm-specs-suggested"
      className="mt-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
    >
      {withDisk ? t('vMRestoreSpecsStep.suggestedNotMeasured') : t('vMRestoreSpecsStep.suggestedMemoryAndCpu')}
    </p>
  );
}

export default function VMRestoreSpecsStep({
  memoryMB,
  cpuCount,
  diskGB,
  source,
  rebuild,
  mayCreateVm = false,
  onMemoryChange,
  onCpuChange,
  onDiskChange,
}: VMRestoreSpecsStepProps) {
  const { t } = useTranslation('backup');
  const rebuiltDisk = rebuild && (
    <p data-testid="vm-specs-rebuild-disk" className="text-sm text-muted-foreground">{t('vMRestoreSpecsStep.rebuiltDiskSize')}</p>
  );
  if (rebuild === 'disk-only') {
    return (
      <div className="space-y-2">
        <h3 className="text-base font-semibold text-foreground">{t('vMRestoreSpecsStep.vmSpecifications')}</h3>
        {rebuiltDisk}
        <p data-testid="vm-specs-no-vm" className="text-sm text-muted-foreground">
          {t('vMRestoreSpecsStep.noVmToSize')}
          {mayCreateVm && <> {t('vMRestoreSpecsStep.sizedWithVm', { step: t('vMRestoreConfirmStep.mode') })}</>}
        </p>
      </div>
    );
  }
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
        {source === 'suggested' && <SuggestedSpecsNote withDisk={!rebuild} />}
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        <div className="space-y-2">
          <label htmlFor="vm-memory" className="text-xs font-medium text-muted-foreground">{t('vMRestoreSpecsStep.memoryMb')}</label>
          <input
            id="vm-memory"
            type="number"
            min={512}
            step={512}
            value={shown(memoryMB)}
            onChange={(e) => onMemoryChange(typed(e.target.value))}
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
            value={shown(cpuCount)}
            onChange={(e) => onCpuChange(typed(e.target.value))}
            disabled={source === 'loading'}
            className="w-full rounded-md border bg-background px-3 py-2 text-sm"
          />
        </div>
        {!rebuild && <div className="space-y-2">
          <label htmlFor="vm-disk" className="text-xs font-medium text-muted-foreground">{t('vMRestoreSpecsStep.diskGb')}</label>
          <input
            id="vm-disk"
            type="number"
            min={10}
            value={shown(diskGB)}
            onChange={(e) => onDiskChange(typed(e.target.value))}
            disabled={source === 'loading'}
            className="w-full rounded-md border bg-background px-3 py-2 text-sm"
          />
        </div>}
      </div>
      {rebuiltDisk}
    </div>
  );
}
