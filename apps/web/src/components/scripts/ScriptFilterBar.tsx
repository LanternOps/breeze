// The shared filter bar with what the scripts list brings to it: the
// categories and organizations of its rows, and the way to the built-in scripts.
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Library } from 'lucide-react';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { conditionText } from '../shared/filter/conditionText';
import { FilterBar } from '../shared/filter/FilterBar';
import { isGroup } from '../shared/filter/filterGroup';
import type { FilterBarState, FilterSupports } from '../shared/filter/types';
import type { Script } from './ScriptList';
import { scriptFilterFields, scriptQuickFilters } from './scriptFilterCatalog';
import { ownerOf, PARTNER_WIDE } from './scriptFilterQuery';

export interface ScriptFilterBarProps {
  state: FilterBarState;
  /** The list's own rule for what it can be asked for. */
  supports: FilterSupports;
  scripts: readonly Script[];
  categories: readonly string[];
  organizations: ReadonlyArray<{ id: string; name: string }>;
  onOpenLibrary?(): void;
}

/** The texts the filter names for `field`, at any depth: each needs a label, also one that is no choice (any more). */
const namedIn = (filter: FilterConditionGroup | null, field: string): string[] =>
  (filter?.conditions ?? []).flatMap((entry) =>
    isGroup(entry) ? namedIn(entry, field) : entry.field === field ? ([entry.value].flat() as unknown[]).map(String) : [],
  );

export default function ScriptFilterBar({ state, supports, scripts, categories, organizations, onOpenLibrary }: ScriptFilterBarProps) {
  const { t } = useTranslation('scripts');
  const { filter } = state;
  const owners = useMemo(() => {
    const present = new Set(scripts.map(ownerOf));
    const orgs = organizations.filter((org) => present.has(org.id)).sort((a, b) => a.name.localeCompare(b.name));
    return [...(present.has(PARTNER_WIDE) ? [PARTNER_WIDE] : []), ...orgs.map((org) => org.id)];
  }, [scripts, organizations]);
  // Rows of one organization alone: the filter would say nothing.
  const hiddenFields = useMemo(
    () => [...(categories.length === 0 ? ['category'] : []), ...(owners.length > 1 || owners[0] === PARTNER_WIDE ? [] : ['orgId'])],
    [categories, owners],
  );

  const fields = useMemo(() => scriptFilterFields(t).map((field) => {
    const labels = (values: readonly string[], label: (value: string) => string) => ({
      enumValues: [...values],
      enumLabels: Object.fromEntries([...values, ...namedIn(filter, field.key)].map((v) => [v, label(v)])),
    });
    if (field.key === 'category') return { ...field, ...labels(categories, (v) => v) };
    if (field.key !== 'orgId') return field;
    return {
      ...field,
      ...labels(owners, (id) =>
        id === PARTNER_WIDE ? t('common:shared.scope.partnerWide') : (organizations.find((org) => org.id === id)?.name ?? t('scriptFilters.unknownOrganization'))),
    };
  }), [filter, categories, owners, organizations, t]);
  const quickFilters = useMemo(() => scriptQuickFilters(t), [t]);

  // The rule for months goes when the editor gives it as the reason for a refusal.
  const showsMonthRule = (value: unknown) => {
    const { amount, unit } = (value ?? {}) as { amount?: unknown; unit?: unknown };
    return unit === 'months' && Number.isInteger(amount);
  };
  const footer = ({ operator, value }: FilterCondition) => (
    <>
      {operator === 'notWithinLast' && <p>{t('scriptFilters.includesNeverRun')}</p>}
      {showsMonthRule(value) && <p>{t('scriptFilters.wholeMonths')}</p>}
    </>
  );

  return (
    <FilterBar
      state={state}
      fields={fields}
      quickFilters={quickFilters}
      hiddenFields={hiddenFields}
      supports={supports}
      // Every row is here already, so the list follows each key.
      search={{ scope: t('scriptFilters.search'), wait: false }}
      valueFooter={(_field, condition) => footer(condition)}
      describe={(field, condition) =>
        condition.operator === 'notWithinLast' ? t('scriptFilters.orNever', { condition: conditionText(field, condition) }) : undefined}
      end={onOpenLibrary && (
        <button
          type="button"
          onClick={onOpenLibrary}
          data-testid="script-open-library"
          className="inline-flex min-h-6 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground max-sm:min-h-10"
        >
          <Library className="h-3.5 w-3.5" aria-hidden="true" />
          {t('scriptFilters.builtIn')}
        </button>
      )}
      testId="script-filter"
      testIds={(part) => (part === 'search' ? 'script-search' : undefined)}
    />
  );
}
