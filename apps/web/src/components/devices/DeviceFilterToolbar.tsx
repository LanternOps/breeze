/**
 * The device lists' filter bar: the shared `FilterBar` with what only devices
 * have. The device catalog, the page's own fields and the custom fields; the
 * standard one-click filters; pickers that name organizations, sites, groups and
 * software; device groups; and the count of matching devices.
 */
import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { FilterConditionGroup } from '@breeze/shared';
import '../../lib/i18n';
import { usePermissions } from '../../lib/permissions';
import { fieldBaseKey } from '../filters/fieldBaseKey';
import { FilterBar } from '../shared/filter/FilterBar';
import type { FilterBarProps, FilterSupports, PresetChip, QuickFilter, SetListFilter } from '../shared/filter/types';
import { useSyncCustomFilterFields } from './customFilterFieldsSync';
import type { DeviceClassFilter } from './deviceClassFilter';
import { DeviceGroupFormDialog } from './DeviceGroupFormDialog';
import { DeviceGroupMenu, type PageRule } from './DeviceGroupMenu';
import { groupReference, referencedGroupId } from './deviceGroupMenuData';
import type { ListFilters } from './deviceListFilters';
import { FilterPreviewFooter } from './FilterPreviewFooter';
import { FilterValueEditor, summarizeCondition, type NamedRef } from './FilterValueEditor';
import { combinePresetFilter } from '../../lib/deviceList/deviceListClient';
import { EVERY_ORGANIZATION } from '../../lib/deviceList/optionsOrg';
import { useListOptionsOrgId } from './listOptionsOrg';
import { activeListStateNotSaved, notSavedLabel, readDifferentlyByGroup } from './listStateNotSaved';
import { useFilterFieldLookup } from './pageFilterFields';
import { QUICK_ADD_CHIPS } from './QuickAddChips';
import { useDeviceFilterFields } from './useDeviceFilterFields';
import { useDeviceGroupMenuState } from './useDeviceGroupMenuState';

export type { PageRule, QuickFilter };

type Group = NamedRef & { type: 'static' | 'dynamic'; deviceCount: number };

export interface DeviceFilterToolbarProps {
  value: FilterConditionGroup | null;
  onChange: SetListFilter;
  /** The list's search, which waits after the last key itself. */
  listFilters: ListFilters;
  onListFiltersChange: (next: ListFilters) => void;
  orgs?: NamedRef[];
  sites?: NamedRef[];
  groups?: Group[];
  softwareOptions?: string[];
  softwareFailed?: boolean;
  onSoftwareSearch?: (q: string) => void;
  /** The class the list shows. A group holds agent devices only, so a list without them is not saved as one. */
  deviceClass?: DeviceClassFilter;
  /** Fields the list pins or cannot use (an org-pinned list: orgId). */
  hiddenFields?: readonly string[];
  /** The link's filter cannot be read: `value` is null, but the default group must not replace it. */
  unreadable?: boolean;
  /** That filter's link value. */
  unreadableFilter?: string;
  /** The list's scope: what was started in the bar on one organization's list is dropped on the next's. */
  listKey?: string;
  /** The page's own one-click filters, in place of the standard set. */
  quickFilters?: readonly QuickFilter[];
  /** What the list accepts; the same function the list is given. */
  supports?: FilterSupports;
  presetChip?: PresetChip;
  /** What the page narrows the list by beside `value`: part of the rule a group is saved with, or why there is none. */
  pageRule?: PageRule | null;
  /** False while the list holds or loads: its rows are not the filter's, so the filter is not saved as a group yet. */
  rowsCurrent?: boolean;
}

/** Fields whose value is picked by name, not typed. */
const NAMED_FIELDS = ['orgId', 'siteId', 'groupId'];
const SOFTWARE_FIELDS = ['software.installed', 'software.notInstalled'];

const PART_IDS: Record<string, string> = {
  quick: 'quick-add-chips',
  'quick-left': 'quick-chips-scroll-left',
  'quick-right': 'quick-chips-scroll-right',
  add: 'filter-more-button',
  'fields-search': 'filter-add-search',
  'create-group': 'filter-add-new-group',
  advanced: 'filter-advanced-toggle',
  active: 'active-filter-chips',
  clear: 'filter-clear-all',
};

/** The test ids the device lists' suites and the browser tests know. */
function partId(part: string): string | undefined {
  if (Object.hasOwn(PART_IDS, part)) return PART_IDS[part];
  const [, chip, chipPart] = /^chip-(.+?)(?:-(remove|apply|editor))?$/.exec(part) ?? [];
  if (chip !== undefined) {
    if (chipPart === 'apply') return 'filter-chip-apply';
    return chipPart ? `filter-chip-${chipPart}-${chip}` : `filter-chip-${chip}`;
  }
  if (part.startsWith('quick-')) return `quick-add-${part.slice('quick-'.length)}`;
  if (part.startsWith('field-')) return `filter-add-field-${part.slice('field-'.length)}`;
  return undefined;
}

type GroupDialogState = { initialFilter: FilterConditionGroup | null; notSaved: string[] };

export function DeviceFilterToolbar({
  value,
  onChange,
  listFilters,
  onListFiltersChange,
  orgs,
  sites,
  groups: pageGroups,
  softwareOptions,
  softwareFailed,
  onSoftwareSearch,
  deviceClass,
  hiddenFields,
  quickFilters,
  unreadable = false,
  unreadableFilter,
  listKey,
  supports,
  presetChip,
  pageRule = null,
  rowsCurrent = true,
}: DeviceFilterToolbarProps) {
  const { t } = useTranslation('devices');
  // `getFieldDef` readers outside the bar name custom fields from this.
  useSyncCustomFilterFields();
  const fields = useDeviceFilterFields();
  const usesPageFields = useFilterFieldLookup().usesPageFields(value);
  // Creating a group needs devices.write, as the group routes check.
  const canCreateGroup = usePermissions().can('devices', 'write');
  // A list pinned to an organization other than the switcher's creates the
  // group there (#14310); any other list leaves the owner to the dialog.
  const listOrgId = useListOptionsOrgId();

  // Save as group and New group (#13184 W3b): the shared group dialog, opened
  // in place with the list's filter. Mounted only while open, so each opening
  // starts from the list as it is then.
  const [groupDialog, setGroupDialog] = useState<GroupDialogState | null>(null);
  const [groupsReloadKey, setGroupsReloadKey] = useState(0);
  // A group created here is missing from the page's list until it reloads;
  // the chips name it from here meanwhile (#13568).
  const [createdGroups, setCreatedGroups] = useState<NamedRef[]>([]);
  const groups = useMemo(
    () => [...(pageGroups ?? []), ...createdGroups.filter((g) => !pageGroups?.some((p) => p.id === g.id))],
    [pageGroups, createdGroups],
  );
  const groupMenuState = useDeviceGroupMenuState({ value, onApply: onChange, unreadable, reloadKey: groupsReloadKey });

  // The filter as a rule of a new group, or why it cannot be one. A list that
  // shows a group by reference starts New group empty: its filter as a rule would
  // be "in that group", a copy of the group that drifts from it.
  // A group can start work on its devices, so it is never wider than the list:
  // the page's own filter is part of the rule, and what a rule cannot hold
  // blocks saving, with the first reason that applies (#15696).
  const notARule = usesPageFields
    ? t('deviceGroupMenu.saveAsGroupPageFields')
    : pageRule && pageRule.filter === null
      ? t('deviceGroupMenu.saveAsGroupPageFilter', { name: pageRule.label })
      : listFilters.search.trim() !== ''
        ? t('deviceGroupMenu.saveAsGroupSearch')
        : deviceClass === 'network' || deviceClass === 'manual'
          ? t('deviceGroupMenu.saveAsGroupClass', { name: t(/* i18n-dynamic */ `deviceClassSegment.segments.${deviceClass}`) })
          : undefined;
  const rule = notARule === undefined && referencedGroupId(value) === null ? combinePresetFilter(pageRule?.filter, value) ?? null : null;
  const waitForList = rowsCurrent && !unreadable ? undefined : t('deviceGroupMenu.waitForList');
  const openGroupDialog = () =>
    setGroupDialog({
      initialFilter: rule,
      notSaved: [...readDifferentlyByGroup(rule), ...activeListStateNotSaved({ listFilters, hash: window.location.hash })].map((key) => notSavedLabel(t, key)),
    });
  // The list switches to the new group by reference, the same set every
  // feature that targets the group sees.
  const handleGroupSaved = (group: { id: string; name: string }) => {
    setGroupDialog(null);
    setCreatedGroups((prev) => [...prev, group]);
    setGroupsReloadKey((key) => key + 1);
    onChange(groupReference(group.id));
  };

  const standardFilters = useMemo(
    () => QUICK_ADD_CHIPS.map((chip) => ({ id: chip.id, condition: chip.condition, label: t(/* i18n-dynamic */ chip.translationKey) })),
    [t],
  );

  const conditionEditor = useCallback<NonNullable<FilterBarProps['conditionEditor']>>(
    (field, condition, onEdit) => {
      // The editor goes by the base key; the condition keeps its own.
      const base = { ...field, key: fieldBaseKey(field) };
      if (![...NAMED_FIELDS, ...SOFTWARE_FIELDS].includes(base.key)) return undefined;
      return (
        <FilterValueEditor
          field={base}
          condition={condition}
          onChange={onEdit}
          orgs={orgs ?? []}
          sites={sites ?? []}
          groups={groups}
          softwareOptions={softwareOptions}
          softwareFailed={softwareFailed}
          onSoftwareSearch={onSoftwareSearch}
        />
      );
    },
    [orgs, sites, groups, softwareOptions, softwareFailed, onSoftwareSearch],
  );
  const describe = useCallback<NonNullable<FilterBarProps['describe']>>(
    (field, condition) => {
      const base = { ...field, key: fieldBaseKey(field) };
      return NAMED_FIELDS.includes(base.key) || SOFTWARE_FIELDS.includes(base.key)
        ? summarizeCondition(base, condition, { orgs, sites, groups })
        : undefined;
    },
    [orgs, sites, groups],
  );

  return (
    <>
      <FilterBar
        state={{
          filter: value,
          setFilter: onChange,
          search: listFilters.search,
          setSearch: (search) => onListFiltersChange({ ...listFilters, search }),
          // The device class is the list's own choice beside the bar; it stays.
          clearFilters: () => {
            onListFiltersChange({ ...listFilters, search: '' });
            onChange(null);
          },
          unreadable,
          unreadableFilter,
          listKey,
        }}
        fields={fields}
        quickFilters={quickFilters ?? standardFilters}
        hiddenFields={hiddenFields}
        supports={supports}
        search={{ scope: t('deviceFilterToolbar.searchDevices'), wait: false }}
        groups={{
          menu: (menu) => (
            <DeviceGroupMenu
              {...menu}
              pageRule={pageRule}
              notSaved={readDifferentlyByGroup(menu.value).map((key) => notSavedLabel(t, key))}
              state={groupMenuState}
            />
          ),
          onSaveAsGroup: canCreateGroup ? openGroupDialog : undefined,
          ruleBlockedReason: notARule ?? waitForList,
          create: canCreateGroup
            ? { label: t('filterAddDropdown.newGroup'), onSelect: openGroupDialog, unavailable: rule ? waitForList : undefined }
            : undefined,
        }}
        presetChip={presetChip}
        conditionEditor={conditionEditor}
        describe={describe}
        valueFooter={(_field, condition) => <FilterPreviewFooter group={{ operator: 'AND', conditions: [condition] }} />}
        filterFooter={(filter) => <FilterPreviewFooter group={filter} />}
        testId="device-filter"
        testIds={partId}
      />
      {groupDialog && (
        <DeviceGroupFormDialog
          open
          mode="create"
          initialFilter={groupDialog.initialFilter}
          notSaved={groupDialog.notSaved}
          ownerOrgId={listOrgId === null || listOrgId === EVERY_ORGANIZATION ? undefined : listOrgId}
          onClose={() => setGroupDialog(null)}
          onSaved={handleGroupSaved}
        />
      )}
    </>
  );
}
