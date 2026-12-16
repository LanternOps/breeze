// FilterSentenceBuilder — spec 4.3. Renders a FilterConditionGroup as a
// nested tree of [field ▾] [operator ▾] [value] rows with per-group AND/OR
// pill and +Condition / +Group buttons inside each group.
//
// State is the same FilterConditionGroup as chip mode. Switching modes is
// lossless when every condition is top-level + chip-renderable; the parent
// FilterChipBar decides which mode to render based on `isChipRenderable`.
//
// onChange propagates to the parent on every edit (immediate-apply, matching
// chip mode's UX). The footer Apply/Reset/Save buttons exist for
// discoverability — Apply is a no-op confirmation, Reset clears the builder,
// Save calls onSaveRequested with the current group.
import { Plus, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type {
  FilterCondition,
  FilterConditionGroup,
  FilterFieldDefinition,
  FilterOperator,
  FilterValue
} from '@breeze/shared';
import { operatorLabel } from './filterFields';
import { useFilterFieldLookup } from './pageFilterFields';
import { FilterValueEditor, type NamedRef } from './FilterValueEditor';
import { FilterPreviewFooter } from './FilterPreviewFooter';

export interface FilterSentenceBuilderProps {
  value: FilterConditionGroup;
  onChange: (next: FilterConditionGroup) => void;
  orgs?: NamedRef[];
  sites?: NamedRef[];
  groups?: NamedRef[];
  softwareOptions?: string[];
  softwareOptionCounts?: Record<string, number>;
  // #1459 — debounced server-side software-name search, threaded to the picker.
  onSoftwareSearch?: (q: string) => void;
  // When set, Save button is rendered. Parent owns the save dialog flow.
  onSaveRequested?: (group: FilterConditionGroup) => void;
  /** Field keys the field select leaves out (the pinned organization tab hides `orgId`). */
  hiddenFields?: readonly string[];
}

function defaultConditionForField(field: FilterFieldDefinition): FilterCondition {
  const op = field.operators[0];
  let value: FilterValue = '';
  if (field.key === 'software.version') value = { name: '', version: '' };
  else if (op === 'in' || op === 'notIn' || op === 'hasAny' || op === 'hasAll') value = [];
  else if (op === 'withinLast' || op === 'notWithinLast') value = { amount: 7, unit: 'days' };
  else if (field.type === 'number') value = 0;
  else if (field.category === 'patches' && field.type === 'boolean') value = true;
  else if (field.type === 'enum' && field.enumValues?.length) value = field.enumValues[0];
  return { field: field.key, operator: op, value };
}

// A condition is chip-renderable iff it lives at the top AND-level — anything
// nested OR / nested group is advanced-only. Used by FilterChipBar to decide
// whether the chip → advanced toggle is reversible.
export function isChipRenderable(group: FilterConditionGroup | null): boolean {
  if (!group) return true;
  if (group.operator !== 'AND') return false;
  for (const c of group.conditions) {
    if ('conditions' in c) return false; // nested group
  }
  return true;
}

const EMPTY_GROUP: FilterConditionGroup = { operator: 'AND', conditions: [] };

export function FilterSentenceBuilder({
  value, onChange, orgs, sites, groups, softwareOptions, softwareOptionCounts, onSoftwareSearch, onSaveRequested, hiddenFields
}: FilterSentenceBuilderProps) {
  const { t } = useTranslation('devices');
  const hasConditions = value.conditions.length > 0;
  return (
    <div
      data-testid="filter-sentence-builder"
      className="rounded-md border bg-card p-3"
    >
      <GroupEditor
        group={value}
        onChange={onChange}
        orgs={orgs}
        sites={sites}
        groups={groups}
        softwareOptions={softwareOptions}
        softwareOptionCounts={softwareOptionCounts}
        onSoftwareSearch={onSoftwareSearch}
        hiddenFields={hiddenFields}
        depth={0}
      />
      <div className="mt-3 flex items-center justify-between gap-2 border-t pt-2">
        <FilterPreviewFooter group={value} />
        <div className="flex items-center gap-2">
          <button
            type="button"
            data-testid="sentence-reset"
            onClick={() => onChange(EMPTY_GROUP)}
            disabled={!hasConditions}
            className="rounded border px-3 py-1 text-xs hover:bg-muted disabled:opacity-40"
          >
            {t('filterSentenceBuilder.reset')}
          </button>
          {onSaveRequested && (
            <button
              type="button"
              data-testid="sentence-save"
              onClick={() => onSaveRequested(value)}
              disabled={!hasConditions}
              className="rounded border px-3 py-1 text-xs hover:bg-muted disabled:opacity-40"
            >
              {t('common:actions.save')}
            </button>
          )}
          <button
            type="button"
            data-testid="sentence-apply"
            onClick={() => onChange({ ...value })}
            className="rounded bg-primary px-3 py-1 text-xs font-medium text-primary-foreground hover:opacity-90"
          >
            {t('common:actions.apply')}
          </button>
        </div>
      </div>
    </div>
  );
}

interface GroupEditorProps {
  group: FilterConditionGroup;
  onChange: (next: FilterConditionGroup) => void;
  orgs?: NamedRef[];
  sites?: NamedRef[];
  groups?: NamedRef[];
  softwareOptions?: string[];
  softwareOptionCounts?: Record<string, number>;
  onSoftwareSearch?: (q: string) => void;
  hiddenFields?: readonly string[];
  depth: number;
}
function GroupEditor({ group, onChange, orgs, sites, groups, softwareOptions, softwareOptionCounts, onSoftwareSearch, hiddenFields, depth }: GroupEditorProps) {
  const { t } = useTranslation('devices');
  const fieldLookup = useFilterFieldLookup();
  const toggleOp = () => onChange({ ...group, operator: group.operator === 'AND' ? 'OR' : 'AND' });
  const addCondition = () => {
    const fields = fieldLookup.all();
    const def = fields.find((f) => !hiddenFields?.includes(f.key)) ?? fields[0]; // pick a stable default; user changes it via dropdown
    onChange({ ...group, conditions: [...group.conditions, defaultConditionForField(def)] });
  };
  const addGroup = () => {
    onChange({
      ...group,
      conditions: [...group.conditions, { operator: 'AND', conditions: [] }]
    });
  };
  const updateAt = (i: number, next: FilterCondition | FilterConditionGroup) => {
    const list = group.conditions.slice();
    list[i] = next;
    onChange({ ...group, conditions: list });
  };
  const removeAt = (i: number) => {
    const list = group.conditions.slice();
    list.splice(i, 1);
    onChange({ ...group, conditions: list });
  };
  return (
    <div
      data-testid={`sentence-group-depth-${depth}`}
      className={`flex flex-col gap-2 ${depth > 0 ? 'rounded border-l-2 border-primary/40 pl-3' : ''}`}
    >
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={toggleOp}
          data-testid={`sentence-group-op-${depth}`}
          className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-semibold hover:bg-primary/20"
        >
          {group.operator}
        </button>
        <span className="text-xs text-muted-foreground">
          {group.operator === 'AND'
            ? t('filterSentenceBuilder.matchAllOf')
            : t('filterSentenceBuilder.matchAnyOf')}
        </span>
      </div>
      <div className="flex flex-col gap-2">
        {group.conditions.length === 0 && (
          <div className="text-xs text-muted-foreground">{t('filterSentenceBuilder.noConditions')}</div>
        )}
        {group.conditions.map((item, i) => {
          if ('conditions' in item) {
            return (
              <div key={i} className="relative">
                <GroupEditor
                  group={item}
                  onChange={(g) => updateAt(i, g)}
                  orgs={orgs}
                  sites={sites}
                  groups={groups}
                  softwareOptions={softwareOptions}
                  softwareOptionCounts={softwareOptionCounts}
                  onSoftwareSearch={onSoftwareSearch}
                  hiddenFields={hiddenFields}
                  depth={depth + 1}
                />
                <button
                  type="button"
                  onClick={() => removeAt(i)}
                  aria-label={t('filterSentenceBuilder.removeGroup')}
                  data-testid={`sentence-remove-${depth}-${i}`}
                  className="absolute right-0 top-0 text-muted-foreground hover:text-destructive"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          }
          return (
            <ConditionRow
              key={i}
              condition={item}
              onChange={(c) => updateAt(i, c)}
              onRemove={() => removeAt(i)}
              orgs={orgs}
              sites={sites}
              groups={groups}
              softwareOptions={softwareOptions}
              softwareOptionCounts={softwareOptionCounts}
              onSoftwareSearch={onSoftwareSearch}
              hiddenFields={hiddenFields}
              rowId={`${depth}-${i}`}
            />
          );
        })}
      </div>
      <div className="flex gap-2">
        <button
          type="button"
          onClick={addCondition}
          data-testid={`sentence-add-condition-${depth}`}
          className="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs hover:bg-muted"
        >
          <Plus className="h-3 w-3" /> {t('filterSentenceBuilder.addCondition')}
        </button>
        <button
          type="button"
          onClick={addGroup}
          data-testid={`sentence-add-group-${depth}`}
          className="inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs hover:bg-muted"
        >
          <Plus className="h-3 w-3" /> {t('filterSentenceBuilder.addGroup')}
        </button>
      </div>
    </div>
  );
}

interface ConditionRowProps {
  condition: FilterCondition;
  onChange: (c: FilterCondition) => void;
  onRemove: () => void;
  orgs?: NamedRef[];
  sites?: NamedRef[];
  groups?: NamedRef[];
  softwareOptions?: string[];
  softwareOptionCounts?: Record<string, number>;
  onSoftwareSearch?: (q: string) => void;
  hiddenFields?: readonly string[];
  rowId: string;
}
function ConditionRow({ condition, onChange, onRemove, orgs, sites, groups, softwareOptions, softwareOptionCounts, onSoftwareSearch, hiddenFields, rowId }: ConditionRowProps) {
  const { t } = useTranslation('devices');
  const fieldLookup = useFilterFieldLookup();
  const everyField = fieldLookup.all();
  const field = fieldLookup.get(condition.field) ?? everyField[0];
  // A hidden field stays listed only while a row already uses it, so the select keeps a valid value.
  const allFields = everyField.filter((f) => f.key === condition.field || !hiddenFields?.includes(f.key));
  const setField = (key: string) => {
    const def = fieldLookup.get(key);
    if (!def) return;
    onChange(defaultConditionForField(def));
  };
  return (
    <div
      data-testid={`sentence-row-${rowId}`}
      className="flex flex-wrap items-start gap-2 rounded border bg-background p-2"
    >
      <select
        data-testid={`sentence-field-${rowId}`}
        value={condition.field}
        onChange={e => setField(e.target.value)}
        className="rounded border bg-background px-1 py-0.5 text-xs"
      >
        {allFields.map(f => (
          <option key={f.key} value={f.key}>{t(/* i18n-dynamic */ `filterSentenceBuilder.fields.${f.key}`, { defaultValue: f.label })}</option>
        ))}
      </select>
      {/* operator label preview — actual operator picker lives inside the value editor */}
      <span className="text-xs text-muted-foreground">{operatorLabel(condition.operator as FilterOperator)}</span>
      <div className="min-w-[180px] flex-1">
        <FilterValueEditor
          field={field}
          condition={condition}
          onChange={onChange}
          orgs={orgs}
          sites={sites}
          groups={groups}
          softwareOptions={softwareOptions}
          softwareOptionCounts={softwareOptionCounts}
          onSoftwareSearch={onSoftwareSearch}
        />
      </div>
      <button
        type="button"
        onClick={onRemove}
        aria-label={t('filterSentenceBuilder.removeCondition')}
        data-testid={`sentence-remove-${rowId}`}
        className="text-muted-foreground hover:text-destructive"
      >
        <Trash2 className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
