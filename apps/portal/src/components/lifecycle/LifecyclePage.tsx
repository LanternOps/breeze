import React, { useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { portalApi, type HardwareLifecyclePortalLatestDto } from '@/lib/api';
import {
  HARDWARE_LIFECYCLE_DEFAULT_REPLACE_AGE_YEARS,
  HARDWARE_LIFECYCLE_DEFAULT_SERVER_REPLACE_AGE_YEARS,
  type HardwareLifecycleDeviceRow,
  type HardwareLifecycleSummary,
} from '@breeze/shared';
import { generateFailureMessage } from '../portal/ReportRunList';
import { readerLeaves } from '../portal/readerLeaves';
import { BTN_PRIMARY, BTN_SECONDARY, EmptyState, ErrorNotice, LoadFailed, PageHeader } from '../portal/ui';
import { LifecycleStatusBar } from './LifecycleStatusBar';
import { LifecycleSchedule } from './LifecycleSchedule';
import { LifecyclePlanTable } from './LifecyclePlanTable';
import { LifecycleRecommendations } from './LifecycleRecommendations';
import { LifecycleClosing } from './LifecycleClosing';

type LifecycleRun = { id: string; generatedAt: string };

/** PageHeader at page level; an h2 with the same lede/action slots when
 *  embedded under another page's H1. */
function LifecycleHeader({
  embedded,
  lede,
  action,
}: {
  embedded: boolean;
  lede?: string;
  action?: React.ReactNode;
}) {
  if (!embedded) return <PageHeader title="Hardware lifecycle" lede={lede} action={action} />;
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div>
        <h2 className="font-display text-xl font-semibold tracking-tight text-foreground">Hardware lifecycle</h2>
        {lede && <p className="mt-1 text-sm text-muted-foreground">{lede}</p>}
      </div>
      {action}
    </div>
  );
}

export function LifecyclePage({
  initialRun,
  initialSummary,
  initialContact = null,
  initialFailed = false,
  // Defaults true (matching LifecyclePlanTable's own default) so an omitted
  // prop keeps the pre-#5880 link behavior for any caller that hasn't
  // threaded the flag through yet.
  enableSelfService: initialSelfService = true,
  embedded = false,
}: {
  initialRun: LifecycleRun | null;
  initialSummary: HardwareLifecycleSummary | null;
  initialContact?: HardwareLifecyclePortalLatestDto['contact'];
  /** Loading the plan failed, so whether there is one is not known. Only the
   *  API's PORTAL_REPORT_NOT_GENERATED means that there is none. */
  initialFailed?: boolean;
  enableSelfService?: boolean;
  /** Rendered as a tab panel under DevicesPage's H1: the page header
   *  steps down to a section heading so the page keeps one title. */
  embedded?: boolean;
}) {
  const [run, setRun] = useState<LifecycleRun | null>(initialRun);
  const [summary, setSummary] = useState<HardwareLifecycleSummary | null>(initialSummary);
  const [contact, setContact] = useState(initialContact);
  const [enableSelfService, setEnableSelfService] = useState(initialSelfService);
  const [failed, setFailed] = useState(initialFailed);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const region = useRef<HTMLDivElement>(null);

  const rows: HardwareLifecycleDeviceRow[] = summary?.rows ?? [];
  const hasEverGeneratedARun = run !== null || rows.length > 0;

  /** Reads the newest plan; `failed` unless the answer is a plan or "there is none".
   *  Ends the waiting, except when the reader is leaving the page. */
  async function loadLatest(): Promise<boolean> {
    const latest = await portalApi.getHardwareLifecycleLatest();
    if (readerLeaves(latest)) return false;
    setBusy(false);
    if (latest.data) {
      const payload = latest.data;
      setRun(payload.run);
      setSummary(payload.summary);
      setContact(payload.contact ?? null);
      setEnableSelfService((current) => payload.enableSelfService ?? current);
    }
    const loaded = Boolean(latest.data) || latest.code === 'PORTAL_REPORT_NOT_GENERATED';
    setFailed(!loaded);
    return loaded;
  }

  async function retry() {
    setBusy(true);
    setMessage(null);
    // The button that had the focus is gone; keep the reader's place.
    if (await loadLatest()) region.current?.focus({ preventScroll: true });
  }

  async function refresh() {
    setBusy(true);
    setMessage(null);
    setFailed(false);
    const generated = await portalApi.generateReport('hardware_lifecycle');
    if (!generated.data && readerLeaves(generated)) return;
    // Making it can also fail behind a 201, with the run marked as failed.
    if (!generated.data || generated.data.status === 'failed') {
      setMessage(
        generateFailureMessage("We couldn't update your hardware lifecycle plan just now.", generated),
      );
      setBusy(false);
      return;
    }

    await loadLatest();
  }

  const loadFailed = failed && (
    <LoadFailed
      what="your hardware lifecycle plan"
      data-testid="lifecycle-load-error"
      className={hasEverGeneratedARun ? 'mb-6' : undefined}
      busy={busy}
      onRetry={() => void retry()}
    />
  );

  const refreshButton = (
    <button
      type="button"
      data-testid="lifecycle-refresh"
      onClick={refresh}
      disabled={busy}
      className={hasEverGeneratedARun ? BTN_SECONDARY : BTN_PRIMARY}
    >
      <RefreshCw className={busy ? 'h-4 w-4 animate-spin' : 'h-4 w-4'} aria-hidden="true" />
      {/* With no plan yet the click creates the first one, so say so (#9868). */}
      {hasEverGeneratedARun
        ? busy ? 'Refreshing…' : 'Refresh'
        : busy ? 'Generating…' : 'Generate plan'}
    </button>
  );

  const regionProps = { ref: region, tabIndex: -1, className: 'outline-none' };

  if (!hasEverGeneratedARun) {
    return (
      <div {...regionProps}>
        <LifecycleHeader
          embedded={embedded}
          lede="A replacement plan for the machines we manage for you."
        />
        {message && <ErrorNotice>{message}</ErrorNotice>}
        {loadFailed || (
          <EmptyState title="No hardware lifecycle plan yet">
            <p className="mb-4">We have not generated your hardware lifecycle plan yet.</p>
            {refreshButton}
          </EmptyState>
        )}
      </div>
    );
  }

  const servers = rows.filter((r) => r.deviceKind === 'server');
  const workstations = rows.filter((r) => r.deviceKind !== 'server');
  const replaceAgeYears = summary?.replaceAgeYears ?? HARDWARE_LIFECYCLE_DEFAULT_REPLACE_AGE_YEARS;
  const serverReplaceAgeYears = summary?.serverReplaceAgeYears ?? HARDWARE_LIFECYCLE_DEFAULT_SERVER_REPLACE_AGE_YEARS;
  const workstationsHeading = servers.length > 0 ? 'Workstations and laptops' : 'Device replacement plan';

  return (
    <div {...regionProps}>
      <LifecycleHeader
        embedded={embedded}
        lede={run ? `As of ${run.generatedAt}` : undefined}
        action={refreshButton}
      />
      {message && <ErrorNotice>{message}</ErrorNotice>}
      {loadFailed}

      <LifecycleStatusBar rows={rows} />
      <LifecycleSchedule rows={rows} />

      <LifecyclePlanTable
        sectionId="workstations"
        title={workstationsHeading}
        ruleSentence={`We plan to replace a computer ${replaceAgeYears} years after purchase, or when its warranty ends if it is still covered past that point.`}
        rows={workstations}
        enableSelfService={enableSelfService}
      />
      {servers.length > 0 && (
        <LifecyclePlanTable
          sectionId="servers"
          title="Servers"
          ruleSentence={`We plan to replace a server ${serverReplaceAgeYears} years after purchase, or when its warranty ends if it is still covered past that point. Server replacements are scheduled outside your business hours.`}
          rows={servers}
          enableSelfService={enableSelfService}
        />
      )}

      <LifecycleRecommendations summary={{ recommendations: summary?.recommendations, other: summary?.other }} />
      <LifecycleClosing contactEmail={contact?.email} contactName={contact?.name} />
    </div>
  );
}
