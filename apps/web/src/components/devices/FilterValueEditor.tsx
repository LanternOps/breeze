// Renders the operator picker + value input(s) for one filter condition.
// Type/operator combinations supported:
//   - string + (equals/contains/...): text input
//   - number + (gt/lt/...): number input
//   - enum + (equals/notEquals): single select; enum + (in/notIn): multi-select
//   - datetime + (withinLast/notWithinLast): amount + unit; before/after: date picker
//   - array + hasAny/hasAll: comma-separated text → string[]
//   - any + isNull/isNotNull/isEmpty/isNotEmpty: no value input
//
// Spec section 4.1 — when the field is `orgId` / `siteId` / `groupId` and the
// parent provides the matching orgs/sites/groups name lookup, render a
// searchable multi-select of names instead of raw UUIDs. (Groups extend the
// spec text — #5342.)
// Spec section 4.2 — when the field is `software.installed` /
// `software.notInstalled` and softwareOptions are provided, render a
// multi-select chip list with All/Any combinator.
import { useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  FilterCondition,
  FilterFieldDefinition,
  FilterOperator,
  FilterValue
} from '@breeze/shared';
import { operatorLabel } from './filterFields';
import { defaultFilterValue } from './defaultFilterValue';
import { valueShape } from '../filters/ConditionRow';
import { ValueInput } from '../filters/ValueInput';
import { conditionIsComplete } from '../../lib/filterConditionCompleteness';
import { formatHeldDateTime } from '../../lib/filterDateTime';
import { filterValueLabel } from '../filters/filterValueLabels';
import { X, Search } from 'lucide-react';

const NO_VALUE_OPERATORS: FilterOperator[] = ['isNull', 'isNotNull', 'isEmpty', 'isNotEmpty'];

export interface NamedRef { id: string; name: string }

export interface FilterValueEditorProps {
  field: FilterFieldDefinition;
  condition: FilterCondition;
  onChange: (next: FilterCondition) => void;
  // Spec 4.1 — name lookups for hierarchy fields.
  orgs?: NamedRef[];
  sites?: NamedRef[];
  // Device groups (static + dynamic) — same named picker as org/site.
  groups?: NamedRef[];
  // Spec 4.2 — distinct software-name list pulled from API.
  softwareOptions?: string[];
  // The last read of those names failed.
  softwareFailed?: boolean;
  // Optional per-name device counts to surface in the picker list.
  softwareOptionCounts?: Record<string, number>;
  // #1459 — called (debounced by the parent) as the user types in the
  // software picker, so the parent can refetch matching names from the
  // server-side distinct-name endpoint.
  onSoftwareSearch?: (q: string) => void;
}

function isSoftwareField(key: string): boolean {
  return key === 'software.installed' || key === 'software.notInstalled';
}

function isOrgField(key: string): boolean { return key === 'orgId'; }
function isSiteField(key: string): boolean { return key === 'siteId'; }
function isGroupField(key: string): boolean { return key === 'groupId'; }

export function FilterValueEditor({
  field, condition, onChange, orgs, sites, groups, softwareOptions, softwareFailed, softwareOptionCounts, onSoftwareSearch
}: FilterValueEditorProps) {
  const { t } = useTranslation('devices');
  const op = condition.operator;

  // Drawing the editor never calls `onChange`: only something a person does changes a filter. An
  // operator the field does not take is shown as it is stored until another one is chosen.

  const setOp = (nextOp: FilterOperator) => {
    // below / atLeast / equals all take the same { name, version } value: keep what was typed.
    const v = condition.value;
    const keepSoftwareVersion = field.key === 'software.version' && typeof v === 'object' && v !== null && 'name' in v && 'version' in v;
    // A typed number too, where the next operator takes one.
    const keepNumber = field.type === 'number' && typeof v !== 'object'
      && valueShape(nextOp) === 'scalar' && conditionIsComplete({ ...condition, operator: nextOp }, field);
    onChange({ ...condition, operator: nextOp, value: keepSoftwareVersion || keepNumber ? v : defaultFilterValue(field, nextOp) });
  };

  const setValue = (v: FilterValue) => {
    onChange({ ...condition, value: v });
  };

  // Org/Site/Group name pickers replace the free operator dropdown: they are
// always multi-select, so the only operator choice is any-of vs none-of, and
// only when the field offers the negated form (Device Group, #9215).
  if (isOrgField(field.key) && orgs) {
    return (
      <NamedMultiSelect
        label={t('filterValueEditor.organizations')}
        options={orgs}
        field={field}
        condition={condition}
        onChange={onChange}
        testId="filter-org-picker"
      />
    );
  }
  if (isSiteField(field.key) && sites) {
    return (
      <NamedMultiSelect
        label={t('filterValueEditor.sites')}
        options={sites}
        field={field}
        condition={condition}
        onChange={onChange}
        testId="filter-site-picker"
      />
    );
  }
  if (isGroupField(field.key) && groups) {
    return (
      <NamedMultiSelect
        label={t('filterValueEditor.deviceGroups')}
        options={groups}
        field={field}
        condition={condition}
        onChange={onChange}
        testId="filter-group-picker"
      />
    );
  }

  // Software fields render multi-select chip + All/Any combinator.
  if (isSoftwareField(field.key)) {
    return (
      <SoftwareMultiSelect
        field={field}
        condition={condition}
        onChange={onChange}
        options={softwareOptions}
        failed={softwareFailed}
        optionCounts={softwareOptionCounts}
        onSearch={onSoftwareSearch}
      />
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <label className="text-xs font-medium text-muted-foreground">{t('filterValueEditor.operator')}</label>
      <select
        data-testid="filter-operator-select"
        value={op}
        onChange={e => setOp(e.target.value as FilterOperator)}
        className="rounded border bg-background px-2 py-1 text-sm"
      >
        {(field.operators.includes(op) ? field.operators : [op, ...field.operators]).map(o => (
          <option key={o} value={o}>{operatorLabel(o, field.key)}</option>
        ))}
      </select>

      {!NO_VALUE_OPERATORS.includes(op) && (
        <>
          <label className="text-xs font-medium text-muted-foreground">{t('filterValueEditor.value')}</label>
          <ValueInput field={field} operator={op} value={condition.value} onChange={setValue} />
        </>
      )}
    </div>
  );
}

/** The ids or names a picker's condition holds. A blank one names nothing, and the server takes none beside the others. */
const heldNames = (value: FilterValue | undefined): string[] =>
  (Array.isArray(value) ? value.map(String) : typeof value === 'string' ? [value] : []).filter((v) => v.trim() !== '');

// Searchable multi-select that renders names + stores UUIDs as condition.value.
// Always stores an array, so the operator is `in` or `notIn`. The scalar forms
// (`equals` / `notEquals`) are collapsed to in([one]) / notIn([one]) when the
// selection is edited, which is equivalent in the filter engine. Negation is
// preserved on every edit: resetting it to `in` would silently turn an
// exclusion into an inclusion. Any other stored operator (a text match from a
// link) is shown as it is; its value need not be ids, so a pick starts over.
interface NamedMultiSelectProps {
  field: FilterFieldDefinition;
  label: string;
  options: NamedRef[];
  condition: FilterCondition;
  onChange: (c: FilterCondition) => void;
  testId: string;
}
function NamedMultiSelect({ field, label, options, condition, onChange, testId }: NamedMultiSelectProps) {
  const { t } = useTranslation('devices');
  const [q, setQ] = useState('');
  const selected = heldNames(condition.value);
  const filtered = useMemo(() => {
    const lc = q.toLowerCase().trim();
    return lc ? options.filter(o => o.name.toLowerCase().includes(lc)) : options;
  }, [q, options]);
  const negated = condition.operator === 'notIn' || condition.operator === 'notEquals';
  const holdsIds = negated || condition.operator === 'in' || condition.operator === 'equals';
  const setSelection = (next: string[], nextNegated: boolean = negated) => {
    onChange({ ...condition, operator: nextNegated ? 'notIn' : 'in', value: next });
  };
  const toggle = (id: string) => {
    if (selected.includes(id)) setSelection(selected.filter(x => x !== id));
    else setSelection(holdsIds ? [...selected, id] : [id]);
  };
  // Only offer the any-of / none-of choice when the field supports both.
  const canNegate = field.operators.includes('in') && field.operators.includes('notIn');
  const offered: FilterOperator[] = canNegate ? ['in', 'notIn'] : ['in'];
  const shown: FilterOperator = holdsIds ? (negated ? 'notIn' : 'in') : condition.operator;
  const byId = useMemo(() => new Map(options.map(o => [o.id, o.name])), [options]);
  return (
    <div className="flex flex-col gap-2" data-testid={testId}>
      {(canNegate || !offered.includes(shown)) && (
        <>
          <label className="text-xs font-medium text-muted-foreground">{t('filterValueEditor.operator')}</label>
          <select
            data-testid="filter-operator-select"
            value={shown}
            onChange={e => setSelection(holdsIds ? selected : [], e.target.value === 'notIn')}
            className="rounded border bg-background px-2 py-1 text-sm"
          >
            {(offered.includes(shown) ? offered : [shown, ...offered]).map(o => (
              <option key={o} value={o}>{operatorLabel(o)}</option>
            ))}
          </select>
        </>
      )}
      <label className="text-xs font-medium text-muted-foreground">{label}</label>
      <div className="flex items-center gap-1 rounded border bg-background px-2 py-1">
        <Search className="h-3 w-3 text-muted-foreground" />
        <input
          type="text"
          value={q}
          onChange={e => setQ(e.target.value)}
          placeholder={t('filterValueEditor.searchNamed', { label: label.toLowerCase() })}
          className="flex-1 bg-transparent text-xs outline-hidden"
          data-testid={`${testId}-search`}
        />
      </div>
      {selected.length > 0 && (
        <div className="flex flex-wrap gap-1" data-testid={`${testId}-selected`}>
          {selected.map(id => (
            <span key={id} className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 chart-legend-xs">
              {byId.get(id) ?? id.slice(0, 8)}
              <button
                type="button"
                onClick={() => toggle(id)}
                aria-label={t('filterValueEditor.removeNamed', { name: byId.get(id) ?? id })}
                data-testid={`${testId}-remove-${id}`}
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      )}
      <ul className="max-h-44 overflow-y-auto rounded border">
        {filtered.length === 0 && (
          <li className="px-2 py-1 text-xs text-muted-foreground">{t('filterValueEditor.noMatches')}</li>
        )}
        {filtered.map(o => (
          <li key={o.id}>
            <button
              type="button"
              data-testid={`${testId}-option-${o.id}`}
              onClick={() => toggle(o.id)}
              className={`flex w-full items-center gap-2 px-2 py-1 text-left text-xs hover:bg-muted ${selected.includes(o.id) ? 'bg-muted/50' : ''}`}
            >
              <input type="checkbox" readOnly checked={selected.includes(o.id)} className="pointer-events-none" />
              {o.name}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

// Software multi-select per spec 4.2.
// Value shape stored on the condition: an array of software names (string[])
// when the user picks from the multi-select. The All/Any toggle maps to the
// FilterOperator: All → `hasAll`, Any → `hasAny` (parallel to enum semantics).
// For backwards compatibility the software fields' default operator is
// `contains` (single string). When the user enters multi-mode the operator
// flips to hasAll/hasAny.
interface SoftwareMultiSelectProps {
  field: FilterFieldDefinition;
  condition: FilterCondition;
  onChange: (c: FilterCondition) => void;
  options?: string[];
  failed?: boolean;
  optionCounts?: Record<string, number>;
  onSearch?: (q: string) => void;
}
/** `GET /software-inventory/names` answers with this many names at most. */
const SOFTWARE_OPTIONS_LIMIT = 50;

function SoftwareMultiSelect({ field, condition, onChange, options, failed, optionCounts, onSearch }: SoftwareMultiSelectProps) {
  const { t } = useTranslation('devices');
  const [q, setQ] = useState('');
  const selected = heldNames(condition.value);
  // One name with `equals`, and a new row with no name yet, read as "any of"; a text match reads as itself.
  const isAny =
    ['hasAny', 'in', 'equals'].includes(condition.operator) ||
    (selected.length === 0 && field.operators.includes(condition.operator));
  const combinator: 'all' | 'any' | null = condition.operator === 'hasAll' ? 'all' : isAny ? 'any' : null;
  // "All" only where the field takes it, or where it is what the condition holds.
  const showAll = field.operators.includes('hasAll') || combinator === 'all';
  // A text match holds no program names, and an exclusion must not turn into its opposite: a pick starts over.
  const names = combinator === null ? [] : selected;
  const setCombinator = (next: 'all' | 'any') => {
    onChange({ ...condition, operator: next === 'all' ? 'hasAll' : 'hasAny', value: names });
  };
  const toggle = (name: string) => {
    const nextSel = selected.includes(name) ? names.filter(x => x !== name) : [...names, name];
    const op: FilterOperator = condition.operator === 'hasAll' ? 'hasAll' : 'hasAny';
    onChange({ ...condition, operator: op, value: nextSel });
  };
  const filtered = useMemo(() => {
    const lc = q.toLowerCase().trim();
    if (!options) return [] as string[];
    return lc ? options.filter(o => o.toLowerCase().includes(lc)).slice(0, SOFTWARE_OPTIONS_LIMIT) : options.slice(0, SOFTWARE_OPTIONS_LIMIT);
  }, [q, options]);
  const noBackend = !options;
  const limitId = useId();
  // Full, as the server sends no more than this either: there may be others.
  const isLimited = (options?.length ?? 0) >= SOFTWARE_OPTIONS_LIMIT;
  return (
    <div className="flex flex-col gap-2" data-testid="filter-software-picker">
      <div className="flex items-center gap-2">
        <label className="text-xs font-medium text-muted-foreground">{field.label}</label>
        {combinator === null && (
          <span className="text-xs" data-testid="filter-software-operator">{operatorLabel(condition.operator)}</span>
        )}
        <div className="ml-auto inline-flex overflow-hidden rounded border text-[10px]">
          {showAll && (
            <button
              type="button"
              aria-pressed={combinator === 'all'}
              data-testid="filter-software-all"
              onClick={() => setCombinator('all')}
              className={`px-2 py-0.5 ${combinator === 'all' ? 'bg-primary text-primary-foreground' : 'hover:bg-muted'}`}
            >{t('common:labels.all')}</button>
          )}
          <button
            type="button"
            aria-pressed={combinator === 'any'}
            data-testid="filter-software-any"
            onClick={() => setCombinator('any')}
            className={`px-2 py-0.5 ${combinator === 'any' ? 'bg-primary text-primary-foreground' : 'hover:bg-muted'}`}
          >{t('filterValueEditor.any')}</button>
        </div>
      </div>
      {selected.length > 0 && (
        <div className="flex flex-wrap gap-1" data-testid="filter-software-selected">
          {selected.map(n => (
            <span key={n} className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 chart-legend-xs">
              {n}
              <button
                type="button"
                onClick={() => toggle(n)}
                aria-label={t('filterValueEditor.removeSoftware', { name: n })}
                data-testid={`filter-software-remove-${n}`}
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      )}
      {noBackend ? (
        // TODO: replace with /software-inventory dropdown once parent wires it.
        <input
          type="text"
          data-testid="filter-software-csv"
          value={selected.join(', ')}
          onChange={e => {
            const parts = e.target.value.split(',').map(s => s.trim()).filter(Boolean);
            const op: FilterOperator = condition.operator === 'hasAll' ? 'hasAll' : 'hasAny';
            onChange({ ...condition, operator: op, value: parts });
          }}
          placeholder={t('filterValueEditor.csvPlaceholder')}
          className="rounded border bg-background px-2 py-1 text-sm"
        />
      ) : (
        <>
          <div className="flex items-center gap-1 rounded border bg-background px-2 py-1">
            <Search className="h-3 w-3 text-muted-foreground" />
            <input
              type="text"
              value={q}
              onChange={e => { setQ(e.target.value); onSearch?.(e.target.value); }}
              placeholder={t('filterValueEditor.searchSoftware')}
              data-testid="filter-software-search"
              aria-describedby={isLimited ? limitId : undefined}
              className="flex-1 bg-transparent text-xs outline-hidden"
            />
          </div>
          {failed ? (
            <p role="alert" className="text-xs text-destructive">{t('filterValueEditor.softwareFailed')}</p>
          ) : (
            <ul className="max-h-40 overflow-y-auto rounded border">
              {filtered.length === 0 && (
                <li className="px-2 py-1 text-xs text-muted-foreground">{t('filterValueEditor.noMatches')}</li>
              )}
              {filtered.map(name => {
                const count = optionCounts?.[name];
                return (
                  <li key={name}>
                    <button
                      type="button"
                      data-testid={`filter-software-option-${name}`}
                      onClick={() => toggle(name)}
                      className={`flex w-full items-center gap-2 px-2 py-1 text-left text-xs hover:bg-muted ${selected.includes(name) ? 'bg-muted/50' : ''}`}
                    >
                      <input type="checkbox" readOnly checked={selected.includes(name)} className="pointer-events-none" />
                      <span className="flex-1 truncate">{name}</span>
                      {typeof count === 'number' && (
                        <span className="ml-2 text-[10px] text-muted-foreground">({count})</span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {isLimited && (
            <p id={limitId} className="text-xs text-muted-foreground">
              {t('filterValueEditor.softwareLimit', { limit: SOFTWARE_OPTIONS_LIMIT })}
            </p>
          )}
        </>
      )}
    </div>
  );
}

export function summarizeCondition(field: FilterFieldDefinition, c: FilterCondition, lookups?: {
  orgs?: NamedRef[]; sites?: NamedRef[]; groups?: NamedRef[];
}): string {
  const op = operatorLabel(c.operator, c.field);
  if (NO_VALUE_OPERATORS.includes(c.operator)) return `${field.label} ${op}`;
  // A value reads as its label (#14387): the field's own labels (a page's
  // fields carry the column's: "Method is BitLocker", not "bitlocker"), the
  // labels the app uses for the catalog's fixed values ("Status is Online",
  // "OS Type is macOS"), and Yes / No for a yes/no value held in any form.
  const valueLabel = (val: unknown) => filterValueLabel(field, val);
  let v: string;
  const lookupTable = !lookups ? undefined
    : field.key === 'orgId' ? lookups.orgs
    : field.key === 'siteId' ? lookups.sites
    : field.key === 'groupId' ? lookups.groups : undefined;
  if (Array.isArray(c.value)) {
    // Resolve names for org/site/group chips.
    let display = c.value as string[];
    if (lookupTable) {
      const byId = new Map(lookupTable.map(o => [o.id, o.name]));
      display = display.map(id => byId.get(id) ?? id.slice(0, 8));
    }
    display = display.map(val => valueLabel(val));
    v = display.length <= 2 ? display.join(', ') : `${display.length} values`;
  } else if (typeof c.value === 'object' && c.value && 'name' in c.value && 'version' in c.value) {
    v = `${c.value.name} ${c.value.version}`.trim();
  } else if (typeof c.value === 'object' && c.value && 'from' in c.value && 'to' in c.value) {
    const day = (d: unknown) =>
      d instanceof Date ? (Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10)) : String(d ?? '').slice(0, 10);
    v = `${day(c.value.from)} – ${day(c.value.to)}`;
  } else if (typeof c.value === 'object' && c.value && 'amount' in c.value) {
    const rd = c.value as { amount: number; unit: string };
    v = `${rd.amount} ${rd.unit}`;
  } else {
    const raw = String(c.value ?? '');
    // Scalar equals/notEquals on org/site/group carry a bare id — resolve it
    // to a name too (#9262); unknown ids keep the raw value.
    const named = lookupTable?.find(o => o.id === raw)?.name;
    // A date-time reads as the local time the value input shows.
    v = named ?? (field.type === 'datetime' ? formatHeldDateTime(c.value) : valueLabel(c.value));
  }
  // "Software installed: any of 7-Zip" reads as a sentence; "Software installed has any of 7-Zip" did not.
  if (field.key.startsWith('software.') && (c.operator === 'hasAny' || c.operator === 'hasAll')) {
    return `${field.label}: ${c.operator === 'hasAny' ? 'any of' : 'all of'} ${v}`;
  }
  return `${field.label} ${op} ${v}`;
}
