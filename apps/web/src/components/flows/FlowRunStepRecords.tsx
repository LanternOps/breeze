import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { IncidentDeviceLink } from '../incidents/IncidentDeviceLink';
import { scriptExecutionsHref } from '@/lib/deviceScriptsLink';
import { useDeviceNames } from '../incidents/useDeviceNames';
import { EntityLink } from '../shared/EntityLink';
import { isDenied, useFlowLookup } from './flowLookups';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The raw data below the links holds the rest of a longer list. */
const MAX_LINKS = 20;

type DeviceGroup = 'all' | 'sent' | 'leftOut' | 'sentOrLeftOut' | 'failed' | 'skipped';
/** One row for each device that a script step came to; `itemIndex` is the place of the device in the sorted set. */
export type DeviceRow = { itemIndex: number | null; status: string };

const isId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const ids = (value: unknown): string[] => (Array.isArray(value) ? [...new Set(value.filter(isId))] : []);
const fields = (value: unknown): Record<string, unknown> =>
  (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Record<string, unknown>;

/** The outcome in the row of one device. `skipped` is a maintenance window, the server's only use of it. */
const OUTCOME_GROUP: Record<string, DeviceGroup | undefined> = {
  dispatched: 'sent', queued: 'sent', skipped: 'leftOut', skipped_offline: 'skipped', failed: 'failed',
};

/**
 * `succeededDeviceIds` also holds the devices that a maintenance window left out; only their own rows say
 * so. A row names its device by its place in the set, which `dispatchedDeviceIds` shows only when the step
 * came to every device. When it did not, the two are not told apart.
 */
function splitLeftOut(output: Record<string, unknown>, sent: string[], offline: string[], deviceRows: readonly DeviceRow[]): Array<[DeviceGroup, string[]]> {
  const skippedAt = deviceRows.flatMap((row) => (row.status === 'skipped' && row.itemIndex !== null ? [row.itemIndex] : []));
  const expected = skippedAt.length - offline.length;
  if (expected <= 0) return [['sent', sent]];
  const reached = ids(output.dispatchedDeviceIds);
  const cameToAll = new Set([...reached, ...ids(output.failedDeviceIds)]).size === output.count;
  const leftOut = cameToAll ? sent.filter((id) => skippedAt.includes(reached.indexOf(id))) : [];
  if (leftOut.length !== expected) return [['sentOrLeftOut', sent]];
  return [['sent', sent.filter((id) => !leftOut.includes(id))], ['leftOut', leftOut]];
}

/**
 * The devices of a step. One that sent a script says for each whether it was sent, not how the script
 * ended: `succeededDeviceIds` also holds a device that is offline and has not run it yet, and
 * `failedDeviceIds` holds the skipped ones too. A step that finds devices fills the same fields.
 */
function deviceGroups(tool: string, input: Record<string, unknown>, output: Record<string, unknown>, deviceRows: readonly DeviceRow[]): Array<[DeviceGroup, string[]]> {
  const ofDevice = tool === 'run_script_on_targets' ? OUTCOME_GROUP[String(output.outcome)] : undefined;
  if (ofDevice && isId(input.deviceId)) return [[ofDevice, [input.deviceId]]];
  const sent = ids(output.succeededDeviceIds);
  const skipped = ids(output.skippedOfflineDeviceIds);
  const failed = ids(output.failedDeviceIds).filter((id) => !skipped.includes(id));
  const byOutcome: Array<[DeviceGroup, string[]]> = tool === 'run_script_on_targets'
    ? [...splitLeftOut(output, sent, skipped, deviceRows), ['failed', failed], ['skipped', skipped]]
    : tool === 'resolve_targets' ? [['all', sent]] : [];
  const known = byOutcome.filter(([, list]) => list.length > 0);
  if (known.length > 0) return known;
  // The step gave its answer, and it holds no device: not the ones it was asked about.
  if (byOutcome.length > 0 && Array.isArray(output.succeededDeviceIds)) return [['all', []]];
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
export function FlowRunStepRecords({ rowId, tool, orgId, input, output, deviceRows }: {
  rowId: string; tool: string; orgId: string; input: unknown; output: unknown;
  /** The rows of the single devices of this step; empty for a step that has none. */
  deviceRows: readonly DeviceRow[];
}) {
  const { t } = useTranslation('flows');
  const given = fields(input);
  const scriptId = isId(given.scriptId) ? given.scriptId : null;
  const groups = deviceGroups(tool, given, fields(output), deviceRows);
  const scripts = useFlowLookup('scripts', scriptId !== null, warnUnlessDenied, orgId);
  const deviceName = useDeviceNames(groups.flatMap(([, list]) => list.slice(0, MAX_LINKS)), orgId);
  if (scriptId === null && groups.length === 0) return null;
  const scriptName = scripts.rows.find((script) => script.id === scriptId)?.name;
  // The server notes only that the script was sent; a link for the time of this run does not exist.
  const sentScript = tool === 'run_script_on_targets' && scriptId !== null
    && groups.some(([group, list]) => (group === 'sent' || group === 'sentOrLeftOut') && list.length > 0);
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
          {list.length === 0 && t('runDetail.step.records.none')}
          {list.slice(0, MAX_LINKS).map((id) => <IncidentDeviceLink key={id} deviceId={id} name={deviceName(id)} />)}
          {list.length > MAX_LINKS && <span className="text-muted-foreground">{t('runDetail.step.records.more', { number: list.length - MAX_LINKS })}</span>}
        </Line>
      ))}
      {sentScript && (
        <Line label={t('runDetail.step.records.result.label')} testId="flow-run-step-script-result">
          <span className="min-w-0">{t('runDetail.step.records.result.withScript')}</span>
          {scriptName !== undefined && (
            <a href={scriptExecutionsHref(scriptId)} className="text-primary-ink underline underline-offset-2">
              {t('runDetail.step.records.result.open')}
            </a>
          )}
        </Line>
      )}
    </dl>
  );
}
