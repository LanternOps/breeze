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
import { useDeviceFilterFields } from '../devices/useDeviceFilterFields';
import { useDeviceGroupMenuState } from '../devices/useDeviceGroupMenuState';
import { useSoftwareNameOptions } from '../devices/useSoftwareNameOptions';
import { fieldBaseKey } from '../filters/fieldBaseKey';
import { FilterBar } from '../shared/filter/FilterBar';
import { conditionText } from '../shared/filter/conditionText';
import type { FilterBarProps, FilterBarState, FilterSupports } from '../shared/filter/types';
import { DeviceConditionPicker } from '../shared/DeviceConditionPicker';
import { alertDeviceFields, alertFilterFields, alertQuickFilters } from './alertFilterCatalog';
import { alertConditionsOf, bareDeviceCondition, DEVICE_PREFIX, devicePartOf, namesCustomField, withDevicePart } from './alertFilterQuery';
import { useAlertSites } from './useAlertSites';

export interface AlertFilterBarProps {
  state: FilterBarState;
  /** The page's own rule for what the list can be asked for. */
  supports: FilterSupports;
  /** False while that is not known, or not so: no device field and no Groups, and nothing is read for them. */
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

const NAMED_FIELDS = ['orgId', 'siteId', 'groupId'];
const PICKED_FIELDS = [...NAMED_FIELDS, 'software.installed', 'software.notInstalled'];
const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** A choice from the sites without what was typed before they were there: it names none, and the list would be refused. */
const withoutTypedText = (condition: FilterCondition): FilterCondition =>
  Array.isArray(condition.value) ? { ...condition, value: (condition.value as unknown[]).map(String).filter((v) => ID.test(v)) } : condition;
const isDeviceField = (field: FilterFieldDefinition) => field.key.startsWith(DEVICE_PREFIX);

/**
 * One component whatever the reader may see of devices: the permissions arrive
 * after the page, and what is being typed or edited then stays. Without
 * `devices.read` the device conditions of a link are still named on their chips.
 */
export function AlertFilterBar({ state, supports, canReadDevices, offersDevices, rowsCurrent, devices, orgId, site }: AlertFilterBarProps) {
  const { filter, setFilter } = state;
  const { t } = useTranslation('alerts');
  // Their names are read when a menu lists them, or a chip shows one.
  const [fieldsWanted, setFieldsWanted] = useState(false);
  const catalog = useDeviceFilterFields({ customFields: canReadDevices && (fieldsWanted || (filter !== null && namesCustomField(filter))) });
  const hidden = !canReadDevices || !offersDevices;
  const part = useMemo(() => devicePartOf(filter), [filter]);
  const [groupsReloadKey, setGroupsReloadKey] = useState(0);
  const menuState = useDeviceGroupMenuState({
    value: part,
    onApply: (next, opts) => setFilter(withDevicePart(filter, next), opts),
    unreadable: state.unreadable,
    reloadKey: groupsReloadKey,
    usesDefaultGroup: false,
    enabled: canReadDevices,
  });
  const orgs = useOrgStore((s) => s.organizations);
  const orgsRead = useOrgStore((s) => s.organizationsLoaded);
  const orgsFailed = useOrgStore((s) => Boolean(s.organizationsFailure));
  /** Only a list that was read can say that it does not hold the organization. */
  const orgLabel = useCallback((id: string) => orgs?.find((org) => org.id === id)?.name
    ?? (orgsRead ? id : orgsFailed ? t('alertFilters.orgsFailed') : t('common:states.loading')), [t, orgs, orgsRead, orgsFailed]);
  const { sites, orgNameOf, failed: sitesFailed, retry: retrySites } = useAlertSites(canReadDevices);
  const groups = menuState.status === 'ready' ? menuState.groups : undefined;
  const { softwareOptions, softwareFailed, onSoftwareSearch } = useSoftwareNameOptions();
  const canCreateGroup = usePermissions().can('devices', 'write');
  // Of one filter: a dialog open when the list goes on to another is gone.
  const [saving, setSaving] = useState<FilterConditionGroup | null>(null);
  if (saving !== null && saving !== part) setSaving(null);
  const latestFilter = useRef(filter);
  latestFilter.current = filter;

  const describe = useCallback<NonNullable<FilterBarProps['describe']>>(
    (field, condition) => {
      if (field.key === 'orgId') {
        const id = String(condition.value);
        return summarizeCondition(field, condition, { orgs: [{ id, name: orgLabel(id) }] });
      }
      if (field.key === 'deviceId') {
        const device = devices.find((d) => d.id === condition.value);
        if (!device) return undefined;
        const name = device.displayName || device.hostname;
        const org = orgNameOf(device.siteId);
        return t('alertFilters.deviceIs', { name: org ? `${name} (${org})` : name });
      }
      const base = { ...field, key: fieldBaseKey(field) };
      return canReadDevices && isDeviceField(field) && PICKED_FIELDS.includes(base.key)
        ? summarizeCondition(base, condition, { orgs, sites, groups })
        : undefined;
    },
    [t, canReadDevices, devices, orgNameOf, orgLabel, orgs, sites, groups],
  );
  const conditionEditor = useCallback<NonNullable<FilterBarProps['conditionEditor']>>(
    (field, condition, onChange) => {
      if (field.key === 'orgId') {
        // The endpoint takes one, so this is a choice of one, not the multi-select of the device's organization.
        const byName = [...(orgs ?? [])].sort((a, b) => a.name.localeCompare(b.name));
        const choice = { ...field, key: 'alertOrg', type: 'enum' as const, enumValues: byName.map((org) => org.id), enumLabels: Object.fromEntries(byName.map((org) => [org.id, org.name])) };
        return <FilterValueEditor field={choice} condition={condition} onChange={onChange} orgs={[]} />;
      }
      if (!canReadDevices) return undefined;
      const sitesNotice = sitesFailed && (
        <div role="alert" data-testid="alert-sites-failed" className="flex items-center justify-between gap-2 text-xs">
          <span>{t('alertFilters.sitesFailed')}</span>
          <button type="button" onClick={retrySites} className="rounded-md border px-2 py-1 font-medium hover:bg-muted">
            {t('common:actions.retry')}
          </button>
        </div>
      );
      if (field.key === 'deviceId') {
        return (
          <>
            <DeviceConditionPicker
              value={String(condition.value ?? '')}
              onChange={(value) => onChange({ ...condition, value })}
              orgId={orgId}
              siteId={site?.id}
              orgNameOf={orgNameOf}
            />
            {/* The organization beside a device is that of its site. */}
            {!orgId && sitesNotice}
          </>
        );
      }
      const base = { ...field, key: fieldBaseKey(field) };
      if (!isDeviceField(field) || !PICKED_FIELDS.includes(base.key)) return undefined;
      const editor = (
        <FilterValueEditor
          field={base}
          condition={condition}
          onChange={(next) => onChange(base.key === 'siteId' && sites ? withoutTypedText(next) : next)}
          orgs={orgs ?? []}
          // Undefined until read: the value is then typed, not looked for in an empty list.
          sites={sites}
          groups={groups}
          softwareOptions={softwareOptions}
          softwareFailed={softwareFailed}
          onSoftwareSearch={onSoftwareSearch}
        />
      );
      return (
        <>
          {editor}
          {base.key === 'siteId' && sitesNotice}
        </>
      );
    },
    [t, canReadDevices, orgId, site?.id, orgNameOf, orgs, sites, sitesFailed, retrySites, groups, softwareOptions, softwareFailed, onSoftwareSearch],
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

  const fields = useMemo(() => alertFilterFields(t), [t]);
  const quickFilters = useMemo(() => alertQuickFilters(t), [t]);
  const deviceFields = useMemo(() => alertDeviceFields(t, catalog), [t, catalog]);
  // Among the alerts of one organization there is none to choose.
  const hiddenFields = useMemo(
    () => [...(orgId ? ['orgId'] : []), ...(hidden ? ['deviceId', ...deviceFields.map((f) => f.key)] : [])],
    [orgId, hidden, deviceFields],
  );
  const defaultStatus = t('alertFilters.defaultStatus');
  const choosesStatus = alertConditionsOf(filter).some((c) => c.field === 'status');

  return (
    <>
      <div className="space-y-1.5">
        <FilterBar
          state={state}
          fields={fields}
          deviceFields={deviceFields}
          hiddenFields={hiddenFields}
          quickFilters={quickFilters}
          supports={supports}
          search={{ scope: t('alertFilters.search') }}
          describe={describe}
          conditionEditor={conditionEditor}
          onFieldsOpen={() => setFieldsWanted(true)}
          groups={hidden ? undefined : {
            menu: (menu) => (
              <DeviceGroupMenu
                {...menu}
                value={part}
                onApply={(next, opts) => menu.onApply(withDevicePart(filter, next), opts)}
                saveAsGroupText={{ label: t('alertFilters.saveAsGroup'), title: t('alertFilters.saveAsGroupTitle') }}
                notSaved={notSaved()}
                state={menuState}
              />
            ),
            onSaveAsGroup: canCreateGroup && part !== null ? () => setSaving(part) : undefined,
            ruleBlockedReason: rowsCurrent ? undefined : t('devices:deviceGroupMenu.waitForList'),
          }}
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
      {saving && (
        <DeviceGroupFormDialog
          open
          mode="create"
          initialFilter={saving}
          notSaved={notSaved()}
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
