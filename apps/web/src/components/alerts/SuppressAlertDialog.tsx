import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { Dialog } from '../shared/Dialog';

// Preset suppression windows offered by the one-click Suppress action. The API
// (`POST /alerts/:id/suppress`) accepts an absolute `until` timestamp, so each
// timed preset is resolved to `now + ms` at confirm time. '24h' is the default.
// The 'forever' choice sends no `until`, leaving the alert muted indefinitely.
const PRESETS = [
  { id: '1h', ms: 60 * 60 * 1000 },
  { id: '8h', ms: 8 * 60 * 60 * 1000 },
  { id: '24h', ms: 24 * 60 * 60 * 1000 },
  { id: '7d', ms: 7 * 24 * 60 * 60 * 1000 },
] as const;

type PresetId = (typeof PRESETS)[number]['id'];
type Choice = PresetId | 'forever';

type SuppressAlertDialogProps = {
  /** Single-alert title. Omit (and pass `count`) when suppressing in bulk. */
  alertTitle?: string;
  /** Number of alerts being suppressed; drives the bulk copy. Defaults to 1. */
  count?: number;
  /** Said under the question, e.g. that some alerts are left out. */
  notice?: ReactNode;
  disabled?: boolean;
  onCancel: () => void;
  /**
   * Receives the resolved absolute, strictly-future suppression deadline, or
   * `null` for indefinite ("Forever") suppression.
   */
  onConfirm: (until: Date | null) => void;
};

export default function SuppressAlertDialog({ alertTitle, count = 1, notice, disabled = false, onCancel, onConfirm }: SuppressAlertDialogProps) {
  const { t } = useTranslation('alerts');
  const [choice, setChoice] = useState<Choice>('24h');

  const confirm = () => {
    if (choice === 'forever') {
      onConfirm(null);
      return;
    }
    // `choice` is a PresetId here, so the preset always resolves.
    const preset = PRESETS.find((p) => p.id === choice);
    if (preset) onConfirm(new Date(Date.now() + preset.ms));
  };

  return (
    <Dialog open onClose={onCancel} title={t('suppressAlertDialog.suppressAlert')} maxWidth="md" className="p-6">
      <h2 className="text-lg font-semibold">{t('suppressAlertDialog.suppressAlert')}</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        {count > 1
          ? t('suppressAlertDialog.bulkQuestion', { count })
          : t('suppressAlertDialog.question', { title: alertTitle })}
        {notice}
      </p>

      <fieldset className="mt-4 space-y-2" data-testid="suppress-duration-options">
        <legend className="sr-only">{t('suppressAlertDialog.suppressionDuration')}</legend>
        {PRESETS.map((p) => (
          <label
            key={p.id}
            className="flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-sm hover:bg-muted"
          >
            <input
              type="radio"
              name="suppress-duration"
              value={p.id}
              checked={choice === p.id}
              onChange={() => setChoice(p.id)}
              data-testid={`suppress-duration-${p.id}`}
            />
            <span>{t(/* i18n-dynamic */ `suppressAlertDialog.preset.${p.id}`)}</span>
          </label>
        ))}
        <label className="flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-sm hover:bg-muted">
          <input
            type="radio"
            name="suppress-duration"
            value="forever"
            checked={choice === 'forever'}
            onChange={() => setChoice('forever')}
            data-testid="suppress-duration-forever"
          />
          <span>{t('suppressAlertDialog.forever')}</span>
        </label>
      </fieldset>

      <div className="mt-5 flex justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted"
          data-testid="suppress-cancel"
        >
          {t('suppressAlertDialog.cancel')}
        </button>
        <button
          type="button"
          onClick={confirm}
          disabled={disabled}
          className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          data-testid="suppress-confirm"
        >
          {t('suppressAlertDialog.suppress')}
        </button>
      </div>
    </Dialog>
  );
}
