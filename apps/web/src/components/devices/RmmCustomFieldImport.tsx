import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { X } from 'lucide-react';
import { useSiteLimit } from '../../lib/siteLimit';
import { useHashState } from '../../lib/useHashState';
import { UnsavedFormsContext, useUnsavedForms } from '../settings/unsavedForms';
import { Dialog } from '../shared/Dialog';
import { dialogInHash, setDevicesDialogHash } from './devicesDialogHash';
import CustomFieldDefinitionImportStep, { type ImportSystem } from './CustomFieldDefinitionImportStep';
import CustomFieldValueImportStep from './CustomFieldValueImportStep';

/**
 * The "Import from another RMM" wizard shell (#3257 W09).
 *
 * Step state lives in `window.location.hash` (`#import-definitions` /
 * `#import-values`), never a query param, per repo convention
 * (`DeviceDetails.tsx`, `OrganizationsPage.tsx`). The source picker (plan's
 * "Step 0") lives here rather than in the definitions step, since the values
 * step needs no source at all — it maps CSV columns directly.
 */

const STEPS = ['import-definitions', 'import-values'] as const;
type WizardStep = (typeof STEPS)[number];

/** The step a hash names, if it names one. */
function stepInHash(hash: string): WizardStep | undefined {
  const token = dialogInHash(hash);
  return (STEPS as readonly string[]).includes(token ?? '') ? (token as WizardStep) : undefined;
}

const IMPORT_SYSTEMS: ImportSystem[] = ['datto_rmm', 'ninjaone', 'cw_automate', 'n_central', 'csv'];

interface Props {
  organizationId: string | null;
  onClose: () => void;
}

export default function RmmCustomFieldImport({ organizationId, onClose }: Props) {
  const { t } = useTranslation('devices');
  // The step is the Devices page's dialog token; the list's own hash keys stay beside it (#13862).
  const [step, setStep] = useHashState<WizardStep>('import-definitions', stepInHash);
  const [source, setSource] = useState<ImportSystem>('datto_rmm');

  // A field holds for the whole organization; its values are those of a device.
  const definitionsLocked = useSiteLimit() === 'limited';

  const titleId = useId();

  // The step this wizard goes to by itself after an import. The browser reports
  // the new hash before the finished step has gone: that is no reason to ask.
  const ownStep = useRef<WizardStep | null>(null);
  const { register, leaveView, leaveViewDialog } = useUnsavedForms({
    view: step,
    viewOf: (hash) => {
      const next = stepInHash(hash);
      return next === undefined ? 'closed' : next === ownStep.current ? step : next;
    },
  });
  useEffect(() => {
    if (step !== ownStep.current) ownStep.current = null;
  }, [step]);
  // While values are being written, closing would hide which rows failed.
  const [importing, setImporting] = useState(false);
  const requestClose = () => { if (!importing) leaveView(onClose); };

  function goToStep(next: WizardStep) {
    ownStep.current = next;
    setDevicesDialogHash(next);
    setStep(next);
  }

  return (
    <UnsavedFormsContext.Provider value={register}>
      <Dialog open onClose={requestClose} title={t('rmmCustomFieldImport.title')} labelledBy={titleId} maxWidth="3xl" alignTop className="p-6">
        <div data-testid="rmm-import-wizard">
        <div className="flex items-center justify-between">
          <div>
            <h2 id={titleId} className="text-lg font-semibold">{t('rmmCustomFieldImport.title')}</h2>
            <p className="mt-1 text-sm text-muted-foreground">{t('rmmCustomFieldImport.description')}</p>
          </div>
          <button
            type="button"
            data-testid="rmm-import-close"
            onClick={requestClose}
            disabled={importing}
            className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
            aria-label={t('rmmCustomFieldImport.close')}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <ol className="mt-4 flex items-center gap-4 text-xs font-medium text-muted-foreground">
          <li
            data-testid="rmm-import-step-definitions-tab"
            className={step === 'import-definitions' ? 'text-foreground' : ''}
          >
            1. {t('rmmCustomFieldImport.steps.definitions')}
          </li>
          <li data-testid="rmm-import-step-values-tab" className={step === 'import-values' ? 'text-foreground' : ''}>
            2. {t('rmmCustomFieldImport.steps.values')}
          </li>
        </ol>

        {step === 'import-definitions' && (
          <div className="mt-4 space-y-4">
            <label className="flex items-center gap-2 text-sm">
              <span className="text-muted-foreground">{t('rmmCustomFieldImport.sourceLabel')}</span>
              <select
                data-testid="rmm-import-source"
                value={source}
                onChange={(e) => setSource(e.target.value as ImportSystem)}
                className="h-9 rounded-md border bg-background px-2 text-sm"
              >
                {IMPORT_SYSTEMS.map((s) => (
                  <option key={s} value={s}>
                    {t(/* i18n-dynamic */ `rmmCustomFieldImport.sources.${s}`)}
                  </option>
                ))}
              </select>
            </label>
            {definitionsLocked ? (
              <>
                <p data-testid="rmm-import-definitions-locked" className="rounded-md border bg-muted/30 px-3 py-2 text-sm">
                  {t('rmmCustomFieldImport.definitionsLocked')}
                </p>
                <button
                  type="button"
                  data-testid="rmm-import-to-values"
                  onClick={() => goToStep('import-values')}
                  className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90"
                >
                  {t('customFieldDefinitionImport.actions.skipToValues')}
                </button>
              </>
            ) : <CustomFieldDefinitionImportStep
              source={source}
              organizationId={organizationId}
              onSkipToValues={() => goToStep('import-values')}
              onBusyChange={setImporting}
              onCommitted={(summary) => {
                // A definitions commit always leaves this step meaningfully
                // done — created rows exist now, and any row that didn't
                // commit needed a fix the operator has already seen. Either
                // way there's nothing further to do on this step.
                if (summary.created.length > 0 || summary.errors.length === 0) {
                  goToStep('import-values');
                }
              }}
            />}
          </div>
        )}

        {step === 'import-values' && (
          <div className="mt-4 space-y-4">
            <button
              type="button"
              data-testid="rmm-import-back-to-definitions"
              onClick={() => leaveView(() => goToStep('import-definitions'))}
              disabled={importing}
              className="text-xs font-medium text-primary hover:underline"
            >
              {t('rmmCustomFieldImport.backToDefinitions')}
            </button>
            <CustomFieldValueImportStep organizationId={organizationId} source={source} onBusyChange={setImporting} />
          </div>
        )}
        </div>
      </Dialog>
      {leaveViewDialog}
    </UnsavedFormsContext.Provider>
  );
}
