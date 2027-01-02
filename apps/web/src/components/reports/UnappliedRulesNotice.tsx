import { useTranslation } from 'react-i18next';
import { AlertTriangle } from 'lucide-react';
import type { UnappliedRule } from '@breeze/shared';

/** The old builder's operators; a text of its own for each. */
const OPERATORS: ReadonlySet<string> = new Set(['is', 'is_not', 'contains', 'gt', 'lt']);

/** The section of `reportBuilder.fields` that names a stored rule's fields. */
const FIELD_SECTIONS: Record<string, string> = {
  device_inventory: 'devices',
  alert_summary: 'alerts',
  software_inventory: 'patches',
  compliance: 'compliance',
  performance: 'activity',
};

/** The old builder kept its own type beside the rules; it names the fields when present. */
export function ruleFieldSection(type: string, config: Record<string, unknown> | undefined): string {
  const stored = config?.builderType;
  return typeof stored === 'string' && Object.values(FIELD_SECTIONS).includes(stored) ? stored : (FIELD_SECTIONS[type] ?? 'devices');
}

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

  const fieldName = (field: string): string => {
    if (field === 'platform') return t('reports.reportBuilder.unappliedRules.platform');
    // Two places outside the rules held a severity, for any type.
    if (field === 'severity') return t('reports.reportBuilder.fields.alerts.severity');
    return t(/* i18n-dynamic */ `reports.reportBuilder.fields.${fieldSection}.${field}`, { defaultValue: field });
  };
  const describe = (rule: UnappliedRule): string => {
    const operator = OPERATORS.has(rule.operator) ? rule.operator : 'is';
    const text = t(/* i18n-dynamic */ `reports.reportBuilder.unappliedRules.operators.${operator}`, {
      field: fieldName(rule.field),
      value: rule.value,
    });
    if (!rule.join) return text;
    return rule.join === 'or'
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
