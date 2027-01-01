import { useRef, type JSX, type ReactNode } from 'react';
import { ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { parseFindingKey, type FindingDetail, type FindingKey, type FindingRow, type FindingState } from '@breeze/shared';
import '@/lib/i18n';
import { useOrgScope } from '@/hooks/useOrgScope';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import { usePermissions } from '@/lib/permissions';
import { StatusPill } from '../../billing/shared/StatusPill';
import type { StatusPillRole } from '../../billing/shared/statusPillRoles';
import { CHIP_TONE, SEVERITY_CHIP } from '../../shared/chipTones';
import { Drawer } from '../../shared/Drawer';
import { EmptyState } from '../../shared/EmptyState';
import { EntityLink } from '../../shared/EntityLink';
import { DeviceCell } from '../../shared/list/DeviceCell';
import { RowActions } from '../../shared/list/RowActions';
import { ReadRegion, useRead } from '../../shared/states';
import { ThreatDetailParts } from '../ThreatDetail';
import { useFindingActions } from './findingActions';
import { findingCategoryLabel, findingFailureLabel, findingSeverityLabel, findingSourceLabel, findingStateLabel, findingStatusLabel } from './findingLabels';
import { useIncidentAction } from './incidentAction';
import { offeredActions } from './offeredActions';
import { readFinding } from './readFinding';

export interface FindingDrawerProps {
  /** The finding that is open; null for none. */
  findingKey: FindingKey | null;
  /** The organization its list is fixed to. Absent: the one that the header stands on. */
  orgId?: string;
  /** The device its list is fixed to: a finding of another one is not shown. */
  deviceId?: string;
  onClose(): void;
  /** An action was sent from the drawer: the list is read again. */
  onChanged(): void;
}

const TEST_ID = 'finding-drawer';
const STATE_ROLE: Record<FindingState, StatusPillRole> = { open: 'danger', in_progress: 'info', contained: 'warning', closed: 'neutral' };
const LINK = 'text-sm font-medium text-primary hover:underline';

/** All that is known about one finding, beside the list. */
export function FindingDrawer({ findingKey, orgId, deviceId, onClose, onChanged }: FindingDrawerProps): JSX.Element | null {
  const { t } = useTranslation(['threatDrawer', 'threatFilters']);
  const scope = useOrgScope();
  const { can } = usePermissions();
  /** Every finding read here: an action that was sent is still known after another one was opened. */
  const known = useRef(new Map<string, FindingRow>());

  // Not before the organization is known, which the request names.
  const waits = orgId === undefined && scope.status === 'loading';
  const readKey = findingKey === null || waits ? null : JSON.stringify([findingKey, orgId ?? scope.orgId, deviceId]);
  const read = useRead<FindingDetail | 'gone'>(
    readKey,
    async (_key, signal) => {
      // The key comes from the address, where anybody can write anything.
      const parsed = findingKey && parseFindingKey(findingKey);
      if (!parsed) return 'gone';
      const finding = await readFinding(parsed.kind, parsed.id, { orgId, signal, noRoute: t('threatFilters:read.noRoute') });
      // A link can name any finding that the viewer may see.
      if (finding === 'gone' || (deviceId !== undefined && finding.device?.id !== deviceId)) return 'gone';
      known.current.set(finding.key, finding);
      return finding;
    },
    { keepOnFailure: (finding) => finding !== 'gone' },
  );

  const goneText = deviceId !== undefined ? t('goneOnDevice') : orgId === undefined && scope.scope === 'org' ? t('goneInOrganization') : t('goneDescription');
  const changed = () => {
    read.reload();
    onChanged();
  };
  const options = { rowOf: (key: string) => known.current.get(key), onChanged: changed };
  const sent = useFindingActions(options);
  const incident = useIncidentAction(options);

  const finding = read.data === 'gone' ? null : read.data;
  const pending = finding && sent.pendingOf(finding.key);

  return (
    <>
      <Drawer
        open={findingKey !== null}
        onClose={onClose}
        title={<span className="wrap-anywhere">{finding?.title ?? t('finding')}</span>}
        width="max-w-xl"
        dataTestId={TEST_ID}
        // A question about the finding opens above it.
        yieldEscapeToModalsAbove
      >
        <div className="min-h-0 flex-1 overflow-y-auto p-5 text-sm">
          <ReadRegion read={read} label={t('finding')} errorTitle={t('loadFailed')} layout="block" testId={TEST_ID}>
            {(data) =>
              data === 'gone' ? (
                <EmptyState variant="plain" title={t('goneTitle')} description={goneText} testId={`${TEST_ID}-gone`} />
              ) : (
                <FindingBody
                  finding={data}
                  allOrgs={scope.scope === 'all'}
                  incidentId={incident.incidentOf(data)?.id ?? null}
                  // The failure of the try before the one under way.
                  hideFailure={pending !== null && pending === data.lastActionFailure?.action}
                  pending={pending && (
                    <p role="status" className="rounded-md border bg-muted/40 px-3 py-2 text-muted-foreground" data-testid={`${TEST_ID}-pending`}>
                      {t(/* i18n-dynamic */ `sent.${pending}`)}
                    </p>
                  )}
                  menu={(
                    <RowActions
                      row={data}
                      rowId={data.key}
                      rowLabel={data.title}
                      // One action at a time: the next one waits for what became of this.
                      actions={pending ? incident.actions : [...sent.actions, ...incident.actions]}
                      permits={(permission) => can(...(permission.split(':') as Parameters<typeof can>))}
                      testId={TEST_ID}
                    />
                  )}
                />
              )}
          </ReadRegion>
        </div>
      </Drawer>
      {sent.dialog}
      {incident.dialog}
    </>
  );
}

interface FindingBodyProps {
  finding: FindingDetail;
  allOrgs: boolean;
  incidentId: string | null;
  hideFailure: boolean;
  pending: ReactNode;
  menu: ReactNode;
}

function FindingBody({ finding, allOrgs, incidentId, hideFailure, pending, menu }: FindingBodyProps) {
  const { t } = useTranslation(['threatDrawer', 'threatFilters', 'security']);
  const { device, severity, state, status, lastActionError, lastActionFailure } = finding;
  const source = findingSourceLabel(finding.source);
  const stateText = findingStateLabel(state, t);
  const statusText = findingStatusLabel(status, t);

  const incident = incidentId ? (
    <a href={`/incidents/${encodeURIComponent(incidentId)}`} className={LINK} data-testid={`${TEST_ID}-incident`}>{t('openIncident')}</a>
  ) : finding.hasIncident ? t('hasIncident') : null;

  const facts: Array<{ id: string; label: string; value: ReactNode }> = [
    { id: 'source', label: t('threatFilters:fields.source'), value: source },
    { id: 'status', label: t('threatFilters:fields.status'), value: statusText === stateText ? null : statusText },
    {
      id: 'device',
      label: t('threatFilters:fields.device'),
      value: device && (
        <DeviceCell
          device={{ id: device.id, name: deviceDisplayLabel(device.displayName, device.hostname), hostname: device.hostname, orgId: finding.orgId, orgName: finding.orgName }}
        />
      ),
    },
    // Beside a device its cell says it.
    { id: 'org', label: t('threatFilters:fields.organization'), value: !device && allOrgs ? <EntityLink kind="org" id={finding.orgId} name={finding.orgName} /> : null },
    { id: 'incident', label: t('incident'), value: incident },
    { id: 'found', label: t('threatFilters:fields.found'), value: formatDateTime(finding.foundAt) },
    { id: 'closed', label: t('closed'), value: finding.closedAt && formatDateTime(finding.closedAt) },
    { id: 'category', label: t('threatFilters:fields.category'), value: finding.category && findingCategoryLabel(finding.category, t) },
    { id: 'path', label: t('path'), value: finding.filePath },
    { id: 'process', label: t('process'), value: finding.processName },
  ];
  const texts = [
    { id: 'description', label: t('description'), text: finding.description },
    { id: 'recommendation', label: t('recommendation'), text: finding.recommendation },
    { id: 'techniques', label: t('techniques'), text: finding.mitre.join(', ') },
  ];

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill role={STATE_ROLE[state]} label={stateText} testId={`${TEST_ID}-state`} />
          <span className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${severity === 'unknown' ? CHIP_TONE.neutral : SEVERITY_CHIP[severity]}`}>
            <span className="sr-only">{t('threatFilters:fields.severity')}: </span>{findingSeverityLabel(severity, t)}
          </span>
        </div>
        {menu}
      </div>
      {pending}
      <WhereToWork finding={finding} source={source} />
      {(lastActionError || lastActionFailure) && !hideFailure && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2" data-testid={`${TEST_ID}-last-failure`}>
          <p className="font-medium text-destructive-ink">{lastActionFailure ? findingFailureLabel(lastActionFailure, t) : t('lastActionFailed')}</p>
          {lastActionError && <p className="wrap-anywhere">{lastActionError}</p>}
        </div>
      )}
      <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
        {facts.filter(({ value }) => value).map(({ id, label, value }) => (
          <div key={id} className={id === 'path' ? 'min-w-0 sm:col-span-2' : 'min-w-0'}>
            <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
            <dd className="wrap-anywhere">{value}</dd>
          </div>
        ))}
      </dl>
      {texts.filter(({ text }) => text).map(({ id, label, text }) => (
        <section key={id}>
          <h3 className="text-xs font-medium text-muted-foreground">{label}</h3>
          <p className="whitespace-pre-wrap wrap-anywhere">{text}</p>
        </section>
      ))}
      {finding.kind === 'breeze' && (
        <div className="border-t pt-5">
          <ThreatDetailParts
            threatId={finding.id}
            // Its timeline follows the stored word.
            version={status}
            label={t('moreDetails')}
            errorTitle={t('moreDetailsFailed')}
            detectedOn={(threat, name) => t('detectedOn', { threat, device: name })}
            testId={`${TEST_ID}-breeze`}
          />
        </div>
      )}
    </div>
  );
}

/** The link to the vendor, and the reason for having to go there when Breeze offers nothing to do. */
function WhereToWork({ finding, source }: { finding: FindingDetail; source: string }) {
  const { t } = useTranslation('threatDrawer');
  const canAct = (actions: FindingRow['actions']) => actions.some(({ name }) => name !== 'create_incident');
  let reason: string | null = null;
  if (finding.kind !== 'breeze' && !canAct(finding.actions)) reason = t('cannotAct', { source });
  // Its product can do something, but this build leaves it out.
  else if (canAct(finding.actions) && !canAct(offeredActions(finding))) reason = t('actionsOff', { source });
  // The server sends https only; anything else must not become a link.
  const link = finding.vendorLink?.startsWith('https://') ? finding.vendorLink : null;
  if (!reason && !link) return null;
  return (
    <div className="space-y-1">
      {reason && <p className="text-muted-foreground" data-testid={`${TEST_ID}-no-actions`}>{reason}</p>}
      {link && (
        <a href={link} target="_blank" rel="noopener noreferrer" className={`${LINK} inline-flex items-center gap-1`} data-testid={`${TEST_ID}-vendor`}>
          {t('openVendor', { source })}
          <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
        </a>
      )}
    </div>
  );
}
