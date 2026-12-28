import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { IncidentDeviceLink } from '../incidents/IncidentDeviceLink';
import { useDeviceNames } from '../incidents/useDeviceNames';
import { EntityLink } from '../shared/EntityLink';
import { isDenied, useFlowLookup } from './flowLookups';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The raw data below the links holds the rest of a longer list. */
const MAX_LINKS = 20;

type DeviceGroup = 'all' | 'succeeded' | 'failed' | 'skipped' | 'sent';

const isId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const ids = (value: unknown): string[] => (Array.isArray(value) ? [...new Set(value.filter(isId))] : []);
const fields = (value: unknown): Record<string, unknown> =>
  (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Record<string, unknown>;

/** The devices by what the step says happened on each; without that, the ones it was given. */
function deviceGroups(input: Record<string, unknown>, output: Record<string, unknown>): Array<[DeviceGroup, string[]]> {
  const succeeded = ids(output.succeededDeviceIds);
  const failed = ids(output.failedDeviceIds);
  const skipped = ids(output.skippedOfflineDeviceIds);
  const settled = new Set([...succeeded, ...failed, ...skipped]);
  const sent = ids(output.dispatchedDeviceIds).filter((id) => !settled.has(id));
  const byOutcome: Array<[DeviceGroup, string[]]> = [['succeeded', succeeded], ['failed', failed], ['skipped', skipped], ['sent', sent]];
  const known = byOutcome.filter(([, list]) => list.length > 0);
  if (known.length > 0) return known;
  const given = [...new Set([...(isId(input.deviceId) ? [input.deviceId] : []), ...ids(input.deviceIds)])];
  return given.length > 0 ? [['all', given]] : [];
}

function warnUnlessDenied(reason: unknown) {
  if (!isDenied(reason)) console.warn('[FlowRunStepRecords] showing the id; could not load script names', reason);
}

function Line({ label, testId, children }: { label: string; testId: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2" data-testid={testId}>
      <dt className="font-medium">{label}</dt>
      <dd className="flex min-w-0 flex-wrap items-baseline gap-x-3">{children}</dd>
    </div>
  );
}

/** The script and the devices that a step worked with, as links; its raw input and output hold only ids. */
export function FlowRunStepRecords({ rowId, orgId, input, output }: { rowId: string; orgId: string; input: unknown; output: unknown }) {
  const { t } = useTranslation('flows');
  const given = fields(input);
  const scriptId = isId(given.scriptId) ? given.scriptId : null;
  const groups = deviceGroups(given, fields(output));
  const scripts = useFlowLookup('scripts', scriptId !== null, warnUnlessDenied, orgId);
  const deviceName = useDeviceNames(groups.flatMap(([, list]) => list.slice(0, MAX_LINKS)), orgId);
  if (scriptId === null && groups.length === 0) return null;
  const scriptName = scripts.rows.find((script) => script.id === scriptId)?.name;
  return (
    <dl className="space-y-1 text-xs" data-testid={`flow-run-step-records-${rowId}`}>
      {scriptId !== null && (
        <Line label={t('runDetail.step.records.script')} testId="flow-run-step-script">
          {scriptName !== undefined
            ? <EntityLink kind="script" id={scriptId} name={scriptName} />
            : <span title={scriptId}>{scripts.loaded ? t('step.fleet.scriptUnknown') : scripts.failed ? scriptId : t('runDetail.step.loading')}</span>}
        </Line>
      )}
      {groups.map(([group, list]) => (
        <Line key={group} label={t(/* i18n-dynamic */ `runDetail.step.records.devices.${group}`)} testId={`flow-run-step-devices-${group}`}>
          {list.slice(0, MAX_LINKS).map((id) => <IncidentDeviceLink key={id} deviceId={id} name={deviceName(id)} />)}
          {list.length > MAX_LINKS && <span className="text-muted-foreground">{t('runDetail.step.records.more', { number: list.length - MAX_LINKS })}</span>}
        </Line>
      ))}
    </dl>
  );
}
