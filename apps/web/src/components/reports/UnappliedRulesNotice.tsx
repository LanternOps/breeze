import { useTranslation } from 'react-i18next';
import { AlertTriangle } from 'lucide-react';
import type { UnappliedRule } from './unappliedRules';

/**
 * Says that a stored report's filter never worked and shows its rules as text.
 * They are never converted: the old rules and a real filter compare
 * differently, so a conversion could change what a customer receives.
 */
export function UnappliedRulesNotice({
  rules,
  fieldSection,
  series,
  removed,
  onRemove,
}: {
  rules: UnappliedRule[];
  fieldSection: string;
  series: boolean;
  removed: boolean;
  onRemove: () => void;
}) {
  const { t } = useTranslation('reports');
  if (rules.length === 0) return null;

  const describe = (rule: UnappliedRule): string => {
    const text = t(/* i18n-dynamic */ `reports.reportBuilder.unappliedRules.operators.${rule.operator}`, {
      field: rule.field === 'platform'
        ? t('reports.reportBuilder.unappliedRules.platform')
        : t(/* i18n-dynamic */ `reports.reportBuilder.fields.${fieldSection}.${rule.field}`, { defaultValue: rule.field }),
      value: rule.value,
    });
    if (!rule.logic) return text;
    return rule.logic === 'or'
      ? t('reports.reportBuilder.unappliedRules.or', { rule: text })
      : t('reports.reportBuilder.unappliedRules.and', { rule: text });
  };

  return (
    <section data-testid="report-unapplied-rules" className="flex gap-3 rounded-lg border border-warning/40 bg-warning/10 p-4 text-sm">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
      <div className="min-w-0 space-y-2">
        <h2 className="font-semibold">{t('reports.reportBuilder.unappliedRules.title')}</h2>
        <p>{t('reports.reportBuilder.unappliedRules.body')}</p>
        <ul className="list-disc break-words pl-5 italic">
          {rules.map((rule, index) => (
            <li key={index}>{describe(rule)}</li>
          ))}
        </ul>
        <p>{t('reports.reportBuilder.unappliedRules.later')}</p>
        {series && <p>{t('reports.reportBuilder.unappliedRules.series')}</p>}
        {removed ? (
          <p role="status" className="font-medium">{t('reports.reportBuilder.unappliedRules.removed')}</p>
        ) : (
          <button
            type="button"
            data-testid="report-unapplied-rules-remove"
            onClick={onRemove}
            className="rounded-md border bg-background px-3 py-1.5 text-xs font-medium hover:bg-muted"
          >
            {t('reports.reportBuilder.unappliedRules.remove')}
          </button>
        )}
      </div>
    </section>
  );
}
