import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';

/** Keys that are internal identifiers — not useful to show the user */
const HIDDEN_INPUT_KEYS = new Set(['deviceId', 'orgId', 'siteId', 'sessionId']);

function filterInput(input: Record<string, unknown>): Record<string, unknown> {
  const filtered: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (!HIDDEN_INPUT_KEYS.has(k)) filtered[k] = v;
  }
  return filtered;
}

/**
 * The collapsed "Show parameters" section of a request that waits for a
 * decision, for the chat card and the approvals page. Renders nothing when
 * only internal identifiers are left.
 */
export default function ApprovalParameters({
  input,
  className,
  heightClass = 'max-h-24',
  testId,
}: {
  input: Record<string, unknown> | null | undefined;
  className?: string;
  heightClass?: string;
  testId?: string;
}) {
  const { t } = useTranslation('ai');
  const visibleInput = filterInput(input ?? {});
  if (Object.keys(visibleInput).length === 0) return null;
  return (
    <details className={cn('group', className)} data-testid={testId}>
      <summary className="cursor-pointer select-none text-xs text-muted-foreground hover:text-foreground">
        {t('aiApprovalDialog.showParameters')}
      </summary>
      <pre className={cn('mt-1 overflow-auto rounded bg-muted px-3 py-2 text-xs text-muted-foreground', heightClass)}>
        {JSON.stringify(visibleInput, null, 2)}
      </pre>
    </details>
  );
}
