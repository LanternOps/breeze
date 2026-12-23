// The shared filter bar with what the Alerts page brings to it: the alert's own
// fields, those of the device it is about, and the device groups.
import { useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { DeviceOption, FilterCondition, FilterConditionGroup, FilterFieldDefinition } from '@breeze/shared';
import { useOrgStore } from '../../stores/orgStore';
import { usePermissions } from '../../lib/permissions';
import { DeviceGroupFormDialog } from '../devices/DeviceGroupFormDialog';
import { DeviceGroupMenu } from '../devices/DeviceGroupMenu';
import { FilterPreviewFooter } from '../devices/FilterPreviewFooter';
import { FilterValueEditor, summarizeCondition } from '../devices/FilterValueEditor';
import { groupReference } from '../devices/deviceGroupMenuData';
import { deviceCatalogFields, useDeviceFilterFields } from '../devices/useDeviceFilterFields';
import { useDeviceGroupMenuState } from '../devices/useDeviceGroupMenuState';
import { useSoftwareNameOptions } from '../devices/useSoftwareNameOptions';
import { fieldBaseKey } from '../filters/fieldBaseKey';
import { FilterBar } from '../shared/filter/FilterBar';
import { conditionText } from '../shared/filter/conditionText';
import type { FilterBarProps, FilterBarState, FilterSupports } from '../shared/filter/types';
import { AlertDevicePicker } from './AlertDevicePicker';
import { alertDeviceFields, alertFilterFields, alertQuickFilters } from './alertFilterCatalog';
import { alertConditionsOf, bareDeviceCondition, DEVICE_PREFIX, devicePartOf, withDevicePart } from './alertFilterQuery';

export interface AlertFilterBarProps {
  state: FilterBarState;
  /** The page's own rule for what the list can be asked for. */
  supports: FilterSupports;
  /** False: no device field and no Groups, and nothing is read for them. */
  canReadDevices: boolean;
  /** Whether device fields and Groups have anything to say: there are devices, or the filter names one. */
  offersDevices: boolean;
  /** False while the rows are not those of the filter, or the filter is held. */
  rowsCurrent: boolean;
  /** Devices known by name, for a chip that names one. */
  devices: readonly DeviceOption[];
  orgId?: string;
  site?: { id: string; name: string };
}

type DeviceParts = Pick<FilterBarProps, 'groups' | 'conditionEditor' | 'describe'> & { deviceFields: FilterFieldDefinition[]; hidden?: boolean };

const NAMED_FIELDS = ['orgId', 'siteId', 'groupId'];
const PICKED_FIELDS = [...NAMED_FIELDS, 'software.installed', 'software.notInstalled'];
const isDeviceField = (field: FilterFieldDefinition) => field.key.startsWith(DEVICE_PREFIX);

export function AlertFilterBar(props: AlertFilterBarProps) {
  return props.canReadDevices ? <WithDevices {...props} /> : <WithoutDevices {...props} />;
}

/** Device conditions of a link are still named on their chips; none is offered. */
function WithoutDevices(props: AlertFilterBarProps) {
  const { t } = useTranslation('devices');
  const deviceFields = useMemo(() => deviceCatalogFields(t), [t]);
  return <Bar {...props} device={{ deviceFields, hidden: true }} />;
}

function WithDevices(props: AlertFilterBarProps) {
  const { state, offersDevices, rowsCurrent, devices, orgId, site } = props;
  const { filter, setFilter } = state;
  const { t } = useTranslation('alerts');
  const deviceFields = useDeviceFilterFields();
  const part = useMemo(() => devicePartOf(filter), [filter]);
  const [groupsReloadKey, setGroupsReloadKey] = useState(0);
  const menuState = useDeviceGroupMenuState({
    value: part,
    onApply: (next, opts) => setFilter(withDevicePart(filter, next), opts),
    unreadable: state.unreadable,
    reloadKey: groupsReloadKey,
    usesDefaultGroup: false,
  });
  const orgs = useOrgStore((s) => s.organizations);
  const sites = useOrgStore((s) => s.sites);
  const { softwareOptions, onSoftwareSearch } = useSoftwareNameOptions();
  const canCreateGroup = usePermissions().can('devices', 'write');
  // Of one filter: a dialog open when the list goes on to another is gone.
  const [saving, setSaving] = useState<FilterConditionGroup | null>(null);
  if (saving !== null && saving !== part) setSaving(null);
  const latestFilter = useRef(filter);
  latestFilter.current = filter;

  const describe = useCallback<NonNullable<FilterBarProps['describe']>>(
    (field, condition) => {
      if (field.key === 'deviceId') {
        const device = devices.find((d) => d.id === condition.value);
        return device && t('alertFilters.deviceIs', { name: device.displayName || device.hostname });
      }
      const base = { ...field, key: fieldBaseKey(field) };
      return isDeviceField(field) && PICKED_FIELDS.includes(base.key)
        ? summarizeCondition(base, condition, { orgs, sites, groups: menuState.groups })
        : undefined;
    },
    [t, devices, orgs, sites, menuState.groups],
  );
  const conditionEditor = useCallback<NonNullable<FilterBarProps['conditionEditor']>>(
    (field, condition, onChange) => {
      if (field.key === 'deviceId') {
        return (
          <AlertDevicePicker
            value={String(condition.value ?? '')}
            onChange={(value) => onChange({ ...condition, value })}
            orgId={orgId}
            siteId={site?.id}
          />
        );
      }
      const base = { ...field, key: fieldBaseKey(field) };
      if (!isDeviceField(field) || !PICKED_FIELDS.includes(base.key)) return undefined;
      return (
        <FilterValueEditor
          field={base}
          condition={condition}
          onChange={onChange}
          orgs={orgs ?? []}
          sites={sites ?? []}
          groups={menuState.groups}
          softwareOptions={softwareOptions}
          onSoftwareSearch={onSoftwareSearch}
        />
      );
    },
    [orgId, site?.id, orgs, sites, menuState.groups, softwareOptions, onSoftwareSearch],
  );

  // What the list is narrowed by that is no rule about devices.
  const notSaved = (): string[] => {
    const fields = alertFilterFields(t);
    const text = (condition: FilterCondition) => {
      const field = fields.find((f) => f.key === condition.field);
      return field ? (describe(field, condition) ?? conditionText(field, condition)) : condition.field;
    };
    return [
      ...alertConditionsOf(filter).map(text),
      ...(state.search.trim() ? [t('alertFilters.searchIs', { text: state.search.trim() })] : []),
      ...(site ? [t('common:shared.siteScope.label', { name: site.name })] : []),
    ];
  };

  return (
    <>
      <Bar
        {...props}
        device={{
          deviceFields,
          hidden: !offersDevices,
          describe,
          conditionEditor,
          groups: offersDevices
            ? {
                menu: (menu) => (
                  <DeviceGroupMenu
                    {...menu}
                    value={part}
                    onApply={(next, opts) => menu.onApply(withDevicePart(filter, next), opts)}
                    saveAsGroupText={{ label: t('alertFilters.saveAsGroup'), title: t('alertFilters.saveAsGroupTitle') }}
                    state={menuState}
                  />
                ),
                onSaveAsGroup: canCreateGroup && part !== null ? () => setSaving(part) : undefined,
                ruleBlockedReason: rowsCurrent ? undefined : t('devices:deviceGroupMenu.waitForList'),
              }
            : undefined,
        }}
      />
      {saving && (
        <DeviceGroupFormDialog
          open
          mode="create"
          initialFilter={saving}
          notSaved={notSaved()}
          sites={sites}
          onClose={() => setSaving(null)}
          onSaved={(group) => {
            setSaving(null);
            setGroupsReloadKey((key) => key + 1);
            // The same devices by reference: the rest of the filter stays. The
            // answer can come after the list went on to another filter.
            if (latestFilter.current === filter) setFilter(withDevicePart(filter, groupReference(group.id)));
          }}
        />
      )}
    </>
  );
}

function Bar({ state, supports, device }: AlertFilterBarProps & { device: DeviceParts }) {
  const { t } = useTranslation('alerts');
  const fields = useMemo(() => alertFilterFields(t), [t]);
  const quickFilters = useMemo(() => alertQuickFilters(t), [t]);
  const { deviceFields: catalog, hidden, ...deviceParts } = device;
  const deviceFields = useMemo(() => alertDeviceFields(t, catalog), [t, catalog]);
  const hiddenFields = useMemo(() => (hidden ? ['deviceId', ...deviceFields.map((f) => f.key)] : undefined), [hidden, deviceFields]);
  const defaultStatus = t('alertFilters.defaultStatus');
  const choosesStatus = alertConditionsOf(state.filter).some((c) => c.field === 'status');
  return (
    <div className="space-y-1.5">
      <FilterBar
        state={state}
        fields={fields}
        deviceFields={deviceFields}
        hiddenFields={hiddenFields}
        quickFilters={quickFilters}
        supports={supports}
        search={{ scope: t('alertFilters.search') }}
        {...deviceParts}
        valueFooter={(field, condition) => {
          if (field.key === 'status') return defaultStatus;
          if (hidden || !isDeviceField(field)) return null;
          return <FilterPreviewFooter group={{ operator: 'AND', conditions: [bareDeviceCondition(condition)] }} />;
        }}
        testId="alert-filter"
      />
      {!state.unreadable && !choosesStatus && (
        <p className="px-2 text-xs text-muted-foreground" data-testid="alert-filter-default-status">{defaultStatus}</p>
      )}
    </div>
  );
}
