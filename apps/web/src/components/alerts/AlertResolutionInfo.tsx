import { useTranslation } from 'react-i18next';

// Reasons the system (not a person) closes an alert; mirrors the non-manual
// members of ALERT_RESOLUTION_REASONS. Anything else shows the stored note.
const AUTO_REASONS = ['condition_cleared', 'source_retired', 'expired'] as const;
type AutoReason = (typeof AUTO_REASONS)[number];

const isAutoReason = (value: unknown): value is AutoReason =>
  typeof value === 'string' && (AUTO_REASONS as readonly string[]).includes(value);

type Props = {
  resolvedBy?: string | null;
  resolutionReason?: string | null;
  resolutionNote?: string | null;
};

/** Who/what resolved an alert, and why. Never renders a raw user id. */
export default function AlertResolutionInfo({ resolvedBy, resolutionReason, resolutionNote }: Props) {
  const { t } = useTranslation('alerts');
  const automatic = !resolvedBy && isAutoReason(resolutionReason);
  const note = resolutionNote?.trim() ?? '';
  const reasonText = isAutoReason(resolutionReason)
    ? t(/* i18n-dynamic */ `alertResolution.reason.${resolutionReason}`)
    : note;
  if (!automatic && !reasonText) return null;
  return (
    <span className="mt-0.5 block text-xs text-muted-foreground" data-testid="alert-resolution-info">
      {automatic && <span className="font-medium">{t('alertResolution.automatically')}</span>}
      {automatic && reasonText ? ': ' : ''}
      {reasonText}
    </span>
  );
}
