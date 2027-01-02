// The shared filter bar with what the runs list brings to it: the run's own
// fields, with the names of its agents, organizations and devices.
import '@/lib/i18n';
import { useCallback, useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { useNameWithOrganization } from '../../hooks/useNameWithOrganization';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';
import { usePermissions } from '../../lib/permissions';
import { useOrgStore } from '../../stores/orgStore';
import { DeviceConditionPicker } from '../shared/DeviceConditionPicker';
import { conditionText } from '../shared/filter/conditionText';
import { FilterBar } from '../shared/filter/FilterBar';
import type { FilterBarProps, FilterBarState, FilterSupports, PresetChip } from '../shared/filter/types';
import { FilterSelect } from '../shared/FilterSelect';
import { runFilterFields, runQuickFilters } from './runFilterCatalog';
import { runFilterValue } from './runFilterQuery';

interface Named { id: string; name: string }
/** An agent with its owner: null is the partner, for every organization. */
interface NamedAgent extends Named { orgId?: string | null }

export interface RunFilterBarProps {
  state: FilterBarState;
  /** The page's own rule for what the list can be asked for. */
  supports: FilterSupports;
  agents: readonly NamedAgent[];
  /** False while the agents are not known, also when they could not be read. */
  agentsLoaded: boolean;
  /** The agent of the filter by the name its runs carry, when it is not among the agents. */
  agentName: string | undefined;
  presetChip?: PresetChip;
  end?: ReactNode;
}

const TEST_IDS: Record<string, string> = { clear: 'runs-list-clear-filters' };

export function RunFilterBar({ state, supports, agents: ownedAgents, agentsLoaded, agentName, presetChip, end }: RunFilterBarProps) {
  const { t } = useTranslation('settings');
  const allOrgs = useOrgStore((s) => s.allOrgs && !s.currentOrgId);
  const organizations = useOrgStore((s) => s.organizations);
  const orgsLoaded = useOrgStore((s) => s.organizationsLoaded);
  const mayReadDevices = usePermissions().can('devices', 'read');
  const orgId = runFilterValue(state.filter, 'orgId') || undefined;
  const deviceId = runFilterValue(state.filter, 'deviceId');
  const device = useDeviceOptions({ orgId, includeIds: deviceId ? [deviceId] : [], limit: 1, enabled: mayReadDevices && deviceId !== '' });

  // Several customers have an agent of the same name.
  const withOrganization = useNameWithOrganization();
  const agents = useMemo<Named[]>(() => ownedAgents.map(({ id, name, orgId: owner }) => ({ id, name: withOrganization(name, owner) })), [ownedAgents, withOrganization]);

  const fields = useMemo(() => runFilterFields(t), [t]);
  const quickFilters = useMemo(() => runQuickFilters(t), [t]);
  const orgs = useMemo(() => [...organizations].sort((a, b) => a.name.localeCompare(b.name)), [organizations]);
  // Among the runs of one organization there is none to choose; without devices.read the device list would be refused.
  const hiddenFields = useMemo(() => [...(allOrgs ? [] : ['orgId']), ...(mayReadDevices ? [] : ['deviceId'])], [allOrgs, mayReadDevices]);

  const nameOf = useCallback((field: string, id: string): string | undefined => {
    if (field === 'agentId') return agents.find((agent) => agent.id === id)?.name ?? agentName ?? (agentsLoaded ? t('aiAgentsRuns.filters.unlistedAgent') : t('aiAgentsPage.runs.noAgent'));
    if (field === 'orgId') return orgs.find((org) => org.id === id)?.name ?? (orgsLoaded ? t('aiAgentsPage.impact.helpdesk.unknownOrganization') : t('common:states.loading'));
    if (field !== 'deviceId') return undefined;
    const known = device.options.find((option) => option.id === id);
    if (known) return deviceDisplayLabel(known.displayName, known.hostname, id);
    return mayReadDevices && device.state === 'loading' ? t('common:states.loading') : t('aiAgentsRuns.filters.unknownDevice');
  }, [t, agents, agentsLoaded, agentName, orgs, orgsLoaded, device.options, device.state, mayReadDevices]);

  const describe = useCallback<NonNullable<FilterBarProps['describe']>>((field, condition) => {
    const id = String(condition.value);
    const name = nameOf(field.key, id);
    return name === undefined ? undefined : conditionText({ ...field, enumLabels: { [id]: name } }, condition);
  }, [nameOf]);

  const conditionEditor = useCallback<NonNullable<FilterBarProps['conditionEditor']>>((field, condition, onChange) => {
    const value = String(condition.value ?? '');
    const choose = (id: string) => onChange({ ...condition, operator: 'equals', value: id });
    if (field.key === 'deviceId') return <DeviceConditionPicker value={value} onChange={choose} orgId={orgId} />;
    const choices = field.key === 'agentId' ? agents : field.key === 'orgId' ? orgs : null;
    if (!choices) return undefined;
    return (
      <FilterSelect
        label={field.label}
        value={value}
        onChange={(event) => choose(event.target.value)}
        className="w-full"
        data-testid={field.key === 'agentId' ? 'runs-list-filter-agent' : 'runs-list-filter-org'}
      >
        {value === '' && <option value="" disabled>{t('common:filters.value.selectValue')}</option>}
        {/* What the filter holds is shown as it is, also when it is no choice. */}
        {value !== '' && !choices.some((choice) => choice.id === value) && <option value={value}>{nameOf(field.key, value)}</option>}
        {choices.map((choice) => <option key={choice.id} value={choice.id}>{choice.name}</option>)}
      </FilterSelect>
    );
  }, [agents, orgs, orgId, nameOf, t]);

  return (
    <FilterBar
      state={state}
      fields={fields}
      quickFilters={quickFilters}
      hiddenFields={hiddenFields}
      supports={supports}
      // The endpoint takes one flat list of conditions.
      advanced={false}
      presetChip={presetChip}
      describe={describe}
      conditionEditor={conditionEditor}
      end={end}
      testId="runs-filter"
      testIds={(part) => TEST_IDS[part]}
    />
  );
}
