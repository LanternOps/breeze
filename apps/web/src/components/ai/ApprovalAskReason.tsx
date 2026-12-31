import { useTranslation } from 'react-i18next';
import { AI_APPROVAL_ASK_REASON_CODES, type AiApprovalAskReason } from '@breeze/shared';

/**
 * #11990 W01: one line on an approval card that says why a person is asked.
 * The API decides the reason in code (services/approvalAskReason.ts) and sends
 * it as a code. No reason, or a code this build does not know, shows nothing.
 */
export default function ApprovalAskReason({ reason, testId }: { reason?: AiApprovalAskReason; testId: string }) {
  const { t } = useTranslation('ai');
  if (!reason || !AI_APPROVAL_ASK_REASON_CODES.includes(reason.code)) return null;
  return (
    <p className="mt-1 text-xs text-muted-foreground" data-testid={testId}>
      {t(/* i18n-dynamic */ `aiApprovalDialog.askReason.${reason.code}`, reason.code === 'many_devices' ? { count: reason.count } : {})}
    </p>
  );
}
