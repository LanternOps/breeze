import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { useOrgScope } from '@/hooks/useOrgScope';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { rowsIn } from '../security/readListBody';
import { RowOrganization, useShowRowOrganization } from '../security/RowOrganization';
import { Drawer } from '../shared/Drawer';
import { EntityLink } from '../shared/EntityLink';
import HashLink from '../shared/HashLink';
import { MissingValue, ReadRegion, readBody, useRead } from '../shared/states';
import { RISK_COLORS, SCAN_STATUS_COLORS } from './constants';
import { findingsHash, shortScanId } from './sensitiveDataView';
import { useSensitiveDataLabels } from './useSensitiveDataLabels';

export interface Scan {
  id: string;
  orgId: string;
  deviceId: string;
  deviceName?: string;
  policyId: string | null;
  status: string;
  startedAt: string | null;
  completedAt: string | null;
  summary?: {
    findings?: { total?: number };
    /** Why the scan was not started, or was closed without an answer of the device: a code or a sentence. */
    dispatch?: { error?: string };
    /** How the command ended, when the device answered. */
    commandStatus?: string;
    /** What the device says of its own work. A scan that stopped early is still `completed`. */
    agentSummary?: { filesScanned?: number; filesSkipped?: number; timedOut?: boolean; partial?: boolean; errors?: Array<{ path?: string; error?: string }> } | null;
  } & Record<string, unknown>;
  createdAt: string | null;
}

interface FoundRow { id: string; filePath: string; dataType: string; risk: string; status: string }

/** The findings shown here; the findings tab has them all. */
const SHOWN = 10;

/** The unreadable places shown; one scan can report a great many. */
const PLACES = 5;

/** The codes that the server stores as the reason; any other reason is a sentence already. */
const REASONS = ['authorization_invalid', 'device_org_changed', 'requester_authority_revoked', 'requester_out_of_scope', 'queue_expired'];

/** One scan: how it went, why it failed, and what it found first. */
export default function ScanDrawer({ scanId, onClose }: { scanId: string; onClose: () => void }) {
  const { t } = useTranslation('security');
  const scope = useOrgScope();
  // Not before the organization in view is known: the answer is compared with it.
  const read = useRead(scope.status === 'loading' ? null : `/sensitive-data/scans/${scanId}`, async (url, signal) =>
    (await readBody<{ data: Scan }>(await fetchWithAuth(url, { signal }))).data);
  return (
    <Drawer
      open
      onClose={onClose}
      title={t('sensitiveDataScansTab.detail.title', { scan: shortScanId(scanId) })}
      width="max-w-2xl"
      dataTestId="sensitive-scan"
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        <ReadRegion
          read={read}
          label={t('sensitiveDataScansTab.detail.title', { scan: shortScanId(scanId) })}
          errorTitle={t('sensitiveDataScansTab.detail.loadFailed')}
          layout="block"
          testId="sensitive-scan-read"
        >
          {(scan) => (scope.orgId && scan.orgId !== scope.orgId
            ? <OtherOrganization orgId={scan.orgId} />
            : <ScanDetail scan={scan} onRefresh={read.reload} />)}
        </ReadRegion>
      </div>
    </Drawer>
  );
}

/** A link can open a scan of another organization than the one in view, whose findings would be asked for in the wrong one. */
function OtherOrganization({ orgId }: { orgId: string }) {
  const { t } = useTranslation('security');
  const name = useOrgStore((s) => s.organizations.find((org) => org.id === orgId)?.name);
  return (
    <p role="status" className="text-sm">
      {name ? t('sensitiveDataScansTab.detail.otherOrganization', { organization: name }) : t('sensitiveDataScansTab.detail.otherOrganizationUnnamed')}
    </p>
  );
}

/** The places that the device could not scan, each with what it was told there. */
function placesOf(scan: Scan) {
  const errors = scan.summary?.agentSummary?.errors;
  return Array.isArray(errors) ? errors.filter((one) => one?.path || one?.error) : [];
}

function UnreadPlaces({ scan }: { scan: Scan }) {
  const { t } = useTranslation('security');
  const places = placesOf(scan);
  if (places.length === 0) return null;
  return (
    <div className="mt-2 space-y-1">
      <p>{t('sensitiveDataScansTab.detail.unread')}</p>
      <ul className="list-disc space-y-1 pl-5 text-xs">
        {places.slice(0, PLACES).map(({ path, error }, index) => (
          <li key={index}>
            {path && <span className="break-all font-mono">{path}</span>}
            {error && <span className="block break-words">{error}</span>}
          </li>
        ))}
      </ul>
      {places.length > PLACES && (
        <p className="text-xs">{t('sensitiveDataScansTab.detail.moreUnread', { shown: formatNumber(PLACES), total: formatNumber(places.length) })}</p>
      )}
    </div>
  );
}

function ScanDetail({ scan, onRefresh }: { scan: Scan; onRefresh: () => void }) {
  const { t } = useTranslation('security');
  const { scanStatusLabel } = useSensitiveDataLabels();
  const showOrg = useShowRowOrganization();
  const matched = scan.summary?.findings?.total;
  const { timedOut, partial, filesScanned, filesSkipped } = scan.summary?.agentSummary ?? {};
  const incomplete = Boolean(timedOut || partial) || placesOf(scan).length > 0;
  // An all-clear needs files that were read, and none that were passed over.
  const outcome = filesScanned === 0 ? 'readNothing' : filesScanned && filesSkipped === 0 && !incomplete ? 'nothing' : 'nothingSoFar';
  const count = (files: number | undefined) => (typeof files === 'number' ? formatNumber(files) : <MissingValue reason="notReported" />);
  const when = (iso: string | null) => (iso ? formatDateTime(iso) : <MissingValue reason="none" />);
  const facts: Array<[string, ReactNode]> = [
    [t('sensitiveDataScansTab.table.status'), (
      <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${SCAN_STATUS_COLORS[scan.status] ?? ''}`}>
        {scanStatusLabel(scan.status)}
      </span>
    )],
    [t('sensitiveDataScansTab.table.device'), <EntityLink kind="device" id={scan.deviceId} name={scan.deviceName || scan.deviceId.slice(0, 8)} />],
    ...(showOrg ? [[t('common:labels.organization'), <RowOrganization orgId={scan.orgId} />] as [string, ReactNode]] : []),
    [t('sensitiveDataScansTab.table.started'), when(scan.startedAt)],
    [t('sensitiveDataScansTab.detail.finished'), when(scan.completedAt)],
    ...(scan.status === 'completed' ? [
      [t('sensitiveDataScansTab.detail.filesRead'), count(filesScanned)],
      [t('sensitiveDataScansTab.detail.filesSkipped'), count(filesSkipped)],
    ] as Array<[string, ReactNode]> : []),
  ];
  return (
    <div className="space-y-6">
      <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
        {facts.map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="mt-0.5 break-words">{value}</dd>
          </div>
        ))}
      </dl>
      {scan.status === 'failed' && <FailureReason scan={scan} />}
      {(scan.status === 'queued' || scan.status === 'running') && (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <p className="text-muted-foreground">{t('sensitiveDataScansTab.detail.unfinished')}</p>
          <button type="button" onClick={onRefresh} className="inline-flex h-9 items-center rounded-md border px-3 font-medium hover:bg-muted">
            {t('common:actions.refresh')}
          </button>
        </div>
      )}
      {scan.status === 'completed' && incomplete && (
        <section className="rounded-md border border-warning/40 bg-warning/10 px-4 py-3 text-sm">
          <p className="font-semibold text-warning-ink">{t('sensitiveDataScansTab.detail.incomplete')}</p>
          <UnreadPlaces scan={scan} />
        </section>
      )}
      {scan.status === 'completed' && <ScanFindings scanId={scan.id} matched={matched} outcome={outcome} />}
    </div>
  );
}

function FailureReason({ scan }: { scan: Scan }) {
  const { t } = useTranslation('security');
  const { dispatch, commandStatus } = scan.summary ?? {};
  const reason = dispatch?.error;
  const text = reason
    ? REASONS.includes(reason) ? t(/* i18n-dynamic */ `sensitiveDataScansTab.detail.reasons.${reason}`) : reason
    : commandStatus ? t(/* i18n-dynamic */ `sensitiveDataScansTab.detail.reasons.${placesOf(scan).length > 0 ? 'places' : 'device'}`) : t('sensitiveDataScansTab.detail.reasons.none');
  return (
    <section className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm">
      <h3 className="font-semibold text-destructive-ink">{t('sensitiveDataScansTab.detail.failedTitle')}</h3>
      <p className="mt-1 break-words">{text}</p>
      <UnreadPlaces scan={scan} />
    </section>
  );
}

/**
 * The findings whose record this scan made. A finding that was open already keeps the scan
 * that found it first, so there can be fewer than the scan matched: said below the list.
 */
function ScanFindings({ scanId, matched, outcome }: { scanId: string; matched: number | undefined; /** What finding nothing means. */ outcome: 'nothing' | 'nothingSoFar' | 'readNothing' }) {
  const { t } = useTranslation('security');
  const { riskLabel, findingStatusLabel, dataTypeLabel } = useSensitiveDataLabels();
  const read = useRead(`/sensitive-data/report?page=1&limit=${SHOWN}&scanId=${scanId}`, async (url, signal) => {
    const body = await readBody<{ data?: FoundRow[]; pagination?: { total?: number } }>(await fetchWithAuth(url, { signal }));
    const rows = rowsIn(body.data);
    return { rows, total: body.pagination?.total ?? rows.length };
  });
  return (
    <section className="space-y-3">
      <h3 className="text-base font-semibold">{t('sensitiveDataScansTab.detail.foundTitle')}</h3>
      <ReadRegion
        read={read}
        label={t('sensitiveDataScansTab.detail.foundTitle')}
        errorTitle={t('sensitiveDataFindingsTab.errors.fetchFindings')}
        layout="rows"
        testId="sensitive-scan-findings"
      >
        {({ rows, total }) => (
          <div className="space-y-3">
            {rows.length > 0 && (
              <ul className="divide-y rounded-md border">
                {rows.map((row) => (
                  <li key={row.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-xs">
                    <span className="min-w-0 basis-full break-all font-mono">{row.filePath}</span>
                    <span>{dataTypeLabel(row.dataType)}</span>
                    <span className={`inline-flex items-center rounded-full border px-2 py-0.5 font-medium ${RISK_COLORS[row.risk] ?? ''}`}>{riskLabel(row.risk)}</span>
                    <span className="text-muted-foreground">{findingStatusLabel(row.status)}</span>
                  </li>
                ))}
              </ul>
            )}
            {rows.length === 0 && (
              <p className="text-sm text-muted-foreground">{t(/* i18n-dynamic */ `sensitiveDataScansTab.detail.${matched ? 'nothingNew' : outcome}`)}</p>
            )}
            {matched !== undefined && matched > total && (
              <p className="text-sm text-muted-foreground">
                {t('sensitiveDataScansTab.detail.alreadyKnown', { matched: formatNumber(matched), listed: formatNumber(total) })}
              </p>
            )}
            {total > 0 && (
              <HashLink hash={findingsHash({ scan: scanId })} className="inline-block text-sm font-medium text-primary hover:underline">
                {t('sensitiveDataScansTab.detail.showAll', { count: total })}
              </HashLink>
            )}
          </div>
        )}
      </ReadRegion>
    </section>
  );
}
