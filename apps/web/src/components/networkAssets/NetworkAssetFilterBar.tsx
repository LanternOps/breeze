// The shared filter bar with what the asset lists of Discovery and Monitoring
// bring to it: the asset's own fields, with the choices of the summary.
import '@/lib/i18n';
import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { FilterCondition, FilterFieldDefinition } from '@breeze/shared';
import type { ProfileNamesState } from '../discovery/profileNames';
import { ValueInput } from '../filters/ValueInput';
import { conditionText } from '../shared/filter/conditionText';
import { FilterBar } from '../shared/filter/FilterBar';
import type { FilterBarProps, FilterBarState, FilterSupports } from '../shared/filter/types';
import {
  networkAssetFields,
  networkAssetQuickFilters,
  withHeldChoices,
  type NetworkAssetFilterChoices,
} from './networkAssetFilters';

const TEST_ID = 'network-assets-filter';

export interface NetworkAssetFilterBarProps {
  state: FilterBarState;
  /** The list's own rule for what it can apply; the same one its source carries. */
  supports: FilterSupports;
  choices: NetworkAssetFilterChoices;
  /** Whether the choices were read. "Unknown" is said only of a site or a profile that is not in choices that were. */
  namesState?: ProfileNamesState;
}

/** The scanned ranges to choose from, and a box for any other range. The filter then holds a list. */
function NetworkEditor({ field, condition, supports, onChange }: {
  field: FilterFieldDefinition;
  condition: FilterCondition;
  supports: FilterSupports;
  onChange(next: FilterCondition): void;
}) {
  const { t } = useTranslation(['common', 'discovery']);
  /** `added`: the box put its range into the list. It did not when that range was chosen already. */
  const [box, setBox] = useState({ text: '', added: false });
  const values = [condition.value as unknown].flat().map(String).filter((v) => v !== '');
  // The list is the truth. A range that something else took out of it (a quick filter, a removed row) leaves the box too.
  const typed = values.includes(box.text.trim()) ? box.text.trim() : null;
  const text = typed === null ? '' : box.text;
  const chosen = typed !== null && box.added ? values.filter((v) => v !== typed) : values;
  const put = (list: string[]) => onChange({ ...condition, operator: 'in', value: list });
  const invalid = typed !== null && !supports({ operator: 'AND', conditions: [{ ...condition, operator: 'in', value: [typed] }] }).ok;

  return (
    <>
      <ValueInput
        field={{ ...field, enumLabels: { ...Object.fromEntries(values.map((v) => [v, v])), ...field.enumLabels } }}
        operator="in"
        value={chosen}
        onChange={(next) => {
          const list = next as string[];
          // Ticking the range in the box makes it a choice like the others.
          if (typed !== null && list.includes(typed)) setBox({ text: '', added: false });
          put(typed !== null && box.added && !list.includes(typed) ? [...list, typed] : list);
        }}
      />
      {/* The list follows each key, so what is typed counts without a step of its own. */}
      <input
        type="text"
        value={text}
        onChange={(event) => {
          const next = event.target.value.trim();
          const added = next !== '' && !chosen.includes(next);
          setBox({ text: event.target.value, added });
          put(added ? [...chosen, next] : chosen);
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return;
          event.preventDefault();
          setBox({ text: '', added: false });
        }}
        placeholder={t('discovery:networkBaselinesPanel.fields.subnetCidr')}
        aria-label={t('discovery:networkBaselinesPanel.fields.subnetCidr')}
        aria-invalid={invalid}
        data-testid={`${TEST_ID}-range`}
        className="w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
      />
    </>
  );
}

export default function NetworkAssetFilterBar({ state, supports, choices, namesState }: NetworkAssetFilterBarProps) {
  const { t } = useTranslation(['networkAssets', 'common', 'discovery', 'monitoring']);
  const { filter } = state;
  const fields = useMemo(
    () => withHeldChoices(t, networkAssetFields(t, { ...choices, organizations: choices.organizations ?? [], profiles: choices.profiles ?? [] }), filter, namesState),
    [t, choices, filter, namesState],
  );
  // A field the organizations rule out is not offered, nor one with nothing to choose; a link that names it still reads as what it is.
  const hiddenFields = useMemo(
    () => fields
      .filter(({ key, enumValues }) => (key === 'organization' && !choices.organizations) || (key === 'profile' && !choices.profiles) || enumValues?.length === 0)
      .map(({ key }) => key),
    [fields, choices],
  );
  const quickFilters = useMemo(() => networkAssetQuickFilters(t), [t]);

  // The number beside a profile helps to choose one; it is no part of its name.
  const named = useMemo(() => {
    const plain = choices.profiles?.map(({ id, name }) => ({ id, name })) ?? [];
    return withHeldChoices(t, networkAssetFields(t, { ...choices, profiles: plain }), filter, namesState).find((f) => f.key === 'profile')!;
  }, [t, choices, filter, namesState]);
  const describe = useCallback<NonNullable<FilterBarProps['describe']>>(
    (field, condition) => (field.key === 'profile' ? conditionText(named, condition) : undefined),
    [named],
  );
  const conditionEditor = useCallback<NonNullable<FilterBarProps['conditionEditor']>>(
    (field, condition, onChange) =>
      // The bar's own choices: while a range is typed the condition is refused, and the field it hands over has none left.
      field.key === 'network'
        ? <NetworkEditor field={fields.find((f) => f.key === 'network')!} condition={condition} supports={supports} onChange={onChange} />
        : undefined,
    [fields, supports],
  );

  return (
    <FilterBar
      state={state}
      fields={fields}
      hiddenFields={hiddenFields}
      quickFilters={quickFilters}
      supports={supports}
      // The list waits after the last key itself. 200: what the API searches by.
      search={{ scope: t('networkAssets:filters.searchPlaceholder'), wait: false, maxLength: 200 }}
      describe={describe}
      conditionEditor={conditionEditor}
      testId={TEST_ID}
    />
  );
}
