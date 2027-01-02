import { useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { formatNumber } from '@/lib/i18n/format';
import { usePermissions } from '@/lib/permissions';
import { EntityLink } from '../shared/EntityLink';
import { ObjectList, type ListColumn, type ObjectAction } from '../shared/list';
import { Switch } from '../shared/Switch';
import { RemoveSlaConfigDialog } from './RemoveSlaConfigDialog';
import { NAMED_TARGETS, useSlaTargetNames } from './useSlaTargetNames';
import type { SLAConfig } from './slaTypes';
import '../../lib/i18n';

const COLUMN_IDS = ['name', 'rpo', 'rto', 'targets', 'active'];

/** Stands for the names while a sentence around them is translated. */
const NAMES = '%names%';

/** Both halves of a scope, one line each: a config can cover devices and groups at once. */
function targetLines(t: TFunction, config: SLAConfig, names: ReturnType<typeof useSlaTargetNames>, mayOpenDevice: boolean) {
  const line = (
    kind: 'devices' | 'groups',
    ids: string[],
    known: ReadonlyMap<string, string>,
  ): { key: string; text: string; content: ReactNode } | null => {
    if (ids.length === 0) return null;
    const shown = ids.slice(0, NAMED_TARGETS).flatMap((id) => (known.has(id) ? [{ id, name: known.get(id)! }] : []));
    if (shown.length === 0) {
      const text = kind === 'devices' ? t('sLADashboard.targetDevices', { count: ids.length }) : t('sLADashboard.targetGroups', { count: ids.length });
      return { key: kind, text, content: text };
    }
    const rest = ids.length - shown.length;
    const inner = rest > 0 ? t('sLADashboard.namesAndMore', { names: NAMES, count: rest }) : NAMES;
    const sentence = kind === 'devices' ? t('sLADashboard.devicesNamed', { names: inner }) : t('sLADashboard.groupsNamed', { names: inner });
    const [before, after] = sentence.split(NAMES);
    return {
      key: kind,
      text: sentence.replace(NAMES, () => shown.map(({ name }) => name).join(', ')),
      content: (
        <>
          {before}
          {shown.map(({ id, name }, i) => (
            <span key={id}>
              {i > 0 && ', '}
              {kind === 'devices' && mayOpenDevice ? <EntityLink kind="device" id={id} name={name} tone="muted" /> : name}
            </span>
          ))}
          {after}
        </>
      ),
    };
  };
  return [
    line('devices', config.targetDevices ?? [], names.devices),
    line('groups', config.targetGroups ?? [], names.groups),
  ].filter((entry) => entry !== null);
}

/** The SLA configurations of the organization. */
export default function SlaConfigList({ configs, canWrite, togglingId, onToggle, onEdit, onRemoved }: {
  configs: SLAConfig[];
  canWrite: boolean;
  /** The configuration whose switch is being saved. */
  togglingId: string | null;
  onToggle: (config: SLAConfig) => void;
  onEdit: (config: SLAConfig) => void;
  /** A removal ended, or may have: the page is to be read again. */
  onRemoved: (removed: boolean) => void;
}) {
  const { t } = useTranslation(['backup', 'common']);
  const mayOpenDevice = usePermissions().can('devices', 'read');
  const names = useSlaTargetNames(configs);
  const [removing, setRemoving] = useState<SLAConfig | null>(null);
  const columns = useMemo((): ListColumn<SLAConfig>[] => {
    const minutes = (value: number) => `${formatNumber(value)} ${t('sLADashboard.min')}`;
    const stateText = (config: SLAConfig) => (config.isActive ? t('common:states.active') : t('common:states.inactive'));
    return [
      { id: 'name', label: t('sLADashboard.name'), sortKey: 'name', locked: true, card: 'title', exportValue: (config) => config.name, cell: (config) => <span className="font-medium">{config.name}</span> },
      { id: 'rpo', label: t('sLADashboard.rpoTarget'), sortKey: 'rpo', align: 'right', exportValue: (config) => config.rpoTargetMinutes, cell: (config) => minutes(config.rpoTargetMinutes) },
      { id: 'rto', label: t('sLADashboard.rtoTarget'), sortKey: 'rto', align: 'right', exportValue: (config) => config.rtoTargetMinutes, cell: (config) => minutes(config.rtoTargetMinutes) },
      {
        id: 'targets', label: t('sLAConfigDialog.targetScope'), sortKey: 'targets',
        exportValue: (config) => targetLines(t, config, names, mayOpenDevice).map(({ text }) => text).join('; ') || t('sLADashboard.noTargets'),
        cell: (config) => {
          const lines = targetLines(t, config, names, mayOpenDevice);
          return (
            <div data-testid="sla-config-targets" className="text-muted-foreground">
              {lines.length > 0
                ? lines.map(({ key, content }) => <p key={key} className="break-words">{content}</p>)
                : <span className="text-warning-ink">{t('sLADashboard.noTargets')}</span>}
            </div>
          );
        },
      },
      {
        id: 'active', label: t('sLADashboard.active'), sortKey: 'active', exportValue: stateText,
        cell: (config) => (
          <div data-testid="sla-config-active">
            {canWrite ? (
              <Switch
                checked={config.isActive}
                disabled={togglingId !== null}
                ariaLabel={`${t('sLADashboard.active')}: ${config.name}`}
                onToggle={() => onToggle(config)}
              />
            ) : stateText(config)}
          </div>
        ),
      },
    ];
  }, [t, names, mayOpenDevice, canWrite, togglingId, onToggle]);
  const actions = useMemo((): ObjectAction<SLAConfig, unknown>[] => (canWrite ? [{
    id: 'edit', label: t('sLADashboard.edit'), surfaces: ['row'], primary: true,
    accessibleName: (config) => `${t('sLADashboard.edit')}: ${config.name}`,
    appliesTo: () => true,
    run: async (targets) => {
      const config = targets.mode === 'ids' ? configs.find(({ id }) => id === targets.ids[0]) : undefined;
      if (config) onEdit(config);
    },
  }, {
    id: 'remove', label: t('common:actions.remove'), surfaces: ['row'], confirm: 'destructive',
    appliesTo: () => true,
    run: async (targets) => {
      setRemoving(targets.mode === 'ids' ? configs.find(({ id }) => id === targets.ids[0]) ?? null : null);
    },
  }] : []), [t, canWrite, configs, onEdit]);
  return (
    <>
    <ObjectList<SLAConfig, unknown>
      listId="backup-sla-configs"
      hashPrefix="slas"
      label={t('sLADashboard.slaConfigurations')}
      object={t('sLADashboard.configsObject')}
      columns={columns}
      defaultColumns={COLUMN_IDS}
      source={{ kind: 'static', rows: configs, whole: true }}
      getRowId={(config) => config.id}
      getRowLabel={(config) => config.name}
      rowSelection={false}
      actions={actions}
      testId="sla-configs"
    />
    {removing && (
      <RemoveSlaConfigDialog
        config={removing}
        targets={targetLines(t, removing, names, false).map(({ text }) => text)}
        onClose={() => setRemoving(null)}
        onEnded={onRemoved}
      />
    )}
    </>
  );
}
