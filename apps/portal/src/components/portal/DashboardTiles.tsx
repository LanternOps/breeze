import type { DashboardDto, SecurityScoreBand, TileStatus } from '@breeze/shared';
import type { ReactNode } from 'react';
import { withBase } from '@/lib/basePath';
import type { BrandingConfig, PortalAgreementSummary } from '@/lib/api';
import { AgreementsAwaitingSignature } from './AgreementsAwaitingSignature';
import { cn, formatDateTime, formatRelativeTime } from '@/lib/utils';
import { ErrorNotice, PageHeader, StatusMark } from './ui';

/**
 * The dashboard is a page of the Guest Ledger, not a wall of cards: the firm
 * states the account's condition in one sentence, says what is waiting on the
 * customer, and then rules the standing figures line by line. Nothing here is
 * boxed — hairlines carry the structure (apps/portal/DESIGN.md).
 */

const LABEL = 'text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground';
const FIGURE = 'text-figures font-display text-lg font-semibold text-foreground';
const QUIET = 'text-sm text-muted-foreground';
const LINK =
  'font-semibold text-primary-on-tint underline underline-offset-4 transition-colors duration-150 hover:text-foreground';

/** A row's label as a link; the focus ring is drawn around the whole row. */
const ROW_LINK =
  'text-primary-on-tint underline underline-offset-4 after:absolute after:inset-0 after:rounded-md focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-ring';

/**
 * What the register says when a figure is not there. The customer reads plain
 * language and one muted mark — never a grey apology sentence, and never an
 * invented zero.
 */
const UNAVAILABLE: Record<Exclude<TileStatus, 'ok'>, string> = {
  no_data: 'Not yet available',
  not_configured: 'Not set up',
  stale: 'May be out of date',
};

const BAND_LABEL: Record<SecurityScoreBand, string> = {
  strong: 'Strong',
  good: 'Good',
  fair: 'Fair',
  at_risk: 'At risk',
};

/**
 * `formatRelativeTime` returns display-cased phrases ("Yesterday",
 * "Last Tuesday"); a blanket lowercase would ruin the weekday, so only the
 * capitalised leading words are lowered for mid-sentence use.
 */
function midSentenceWhen(value: string): string {
  const phrase = formatRelativeTime(value);
  if (phrase === 'Just now') return 'just now';
  if (phrase === 'Yesterday') return 'yesterday';
  return phrase.startsWith('Last ') ? `last ${phrase.slice(5)}` : phrase;
}

/**
 * One quotable sentence for the top of the page, assembled only from tiles the
 * API reports as `ok` — a stale or missing figure never gets stated as fact.
 */
function accountHeadline(dashboard: DashboardDto): string {
  const clauses: string[] = [];

  const devices = dashboard.devicesProtected;
  if (
    devices.status === 'ok' &&
    devices.protected != null &&
    devices.total != null &&
    devices.total > 0 &&
    devices.unknown !== devices.total
  ) {
    clauses.push(
      devices.protected === devices.total
        ? `All ${devices.total} ${devices.total === 1 ? 'device has' : 'devices have'} endpoint protection`
        : `${devices.protected} of ${devices.total} devices have endpoint protection`,
    );
  }

  const backup = dashboard.backup;
  if (backup && backup.status === 'ok' && backup.completedAt) {
    clauses.push(`backups verified ${midSentenceWhen(backup.completedAt)}`);
  }

  // Nothing to say about devices or backups: the security score is the next
  // thing the customer recognises as their own.
  const security = dashboard.securityScore;
  if (clauses.length === 0 && security.status === 'ok' && security.score != null) {
    clauses.push(
      security.band
        ? `Your security score is ${security.score} — ${BAND_LABEL[security.band].toLowerCase()}`
        : `Your security score is ${security.score}`,
    );
  }

  if (clauses.length === 0) return "We're still gathering data for this account.";
  // Clauses are written for mid-sentence use ("backups verified …"); when the
  // devices clause is skipped the backup one leads, so capitalise the start.
  const sentence = clauses.join(', ');
  return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.`;
}

/**
 * A tile the API calls `ok` but sends without a figure has nothing to show;
 * the register says "not yet available" rather than ruling a blank line.
 */
function effectiveStatus(status: TileStatus, hasValue: boolean): TileStatus {
  return status === 'ok' && !hasValue ? 'no_data' : status;
}

/**
 * One ruled line of the register: label on the left, figure on the right.
 * With a `href` the whole line opens the page that holds the figure. The label
 * is the link (so that is what a screen reader names) and its `after:` layer
 * stretches over the row.
 */
function LedgerRow({
  testId,
  label,
  status,
  hasValue,
  href,
  children,
}: {
  testId: string;
  label: string;
  status: TileStatus;
  hasValue: boolean;
  /** Only a page that is switched on and lists what the figure counts. */
  href?: string | false;
  children?: ReactNode;
}) {
  const shown = effectiveStatus(status, hasValue);
  // A row without a figure has nothing to open.
  const opens = hasValue && href;
  return (
    <div
      data-testid={testId}
      className={cn(
        'flex flex-col gap-1.5 py-3.5 sm:flex-row sm:items-baseline sm:justify-between sm:gap-6',
        opens && 'relative transition-colors duration-150 hover:bg-accent/55',
      )}
    >
      <dt className={LABEL}>
        {opens ? (
          <a className={ROW_LINK} href={opens}>
            {label}
          </a>
        ) : (
          label
        )}
      </dt>
      <dd className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1 sm:justify-end sm:text-right">
        {children}
        {shown !== 'ok' && <StatusMark tone="neutral">{UNAVAILABLE[shown]}</StatusMark>}
      </dd>
    </div>
  );
}

function countPhrase(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/** The one line on this page the customer can act on, so it leads. */
function AwaitingYou({
  awaitingYou,
  agreementsToSign,
}: {
  awaitingYou: DashboardDto['awaitingYou'];
  /** Agreements the signed-in user can sign now (#10202), read by the page, not the dashboard DTO. */
  agreementsToSign: number;
}) {
  const { status, proposals, invoices } = awaitingYou;

  const links: ReactNode[] = [];
  if (proposals != null && proposals > 0) {
    links.push(
      <a key="proposals" className={LINK} href={withBase('/quotes')}>
        {countPhrase(proposals, 'proposal', 'proposals')}
      </a>,
    );
  }
  if (invoices != null && invoices > 0) {
    links.push(
      <a key="invoices" className={LINK} href={withBase('/invoices')}>
        {countPhrase(invoices, 'invoice', 'invoices')}
      </a>,
    );
  }

  if (agreementsToSign > 0) {
    links.push(
      <a key="agreements" className={LINK} href={withBase('/agreements')}>
        {countPhrase(agreementsToSign, 'agreement', 'agreements')}
      </a>,
    );
  }

  const bothKnown = proposals != null && invoices != null;
  const singular = links.length === 1 && (proposals === 1 || invoices === 1 || agreementsToSign === 1);

  let statement: ReactNode;
  if (links.length > 0) {
    // "A", "A and B", "A, B and C".
    statement = (
      <>
        {links.map((link, i) => (
          <span key={i}>
            {i > 0 && (i === links.length - 1 ? ' and ' : ', ')}
            {link}
          </span>
        ))}
        {singular ? ' is waiting for you.' : ' are waiting for you.'}
      </>
    );
  } else if (bothKnown) {
    statement = 'Nothing is waiting on you.';
  } else {
    statement = "We're still gathering what's waiting on you.";
  }

  return (
    <section
      data-testid="portal-dashboard-tile-awaiting-you"
      className="border-y border-border/70 py-5"
    >
      {/* The one actionable line on the page sits one step above body size —
          the documented ramp, not an arbitrary between-size. */}
      <p className="text-base leading-relaxed text-foreground">{statement}</p>
      {status !== 'ok' && (
        <StatusMark tone="neutral" className="mt-2">
          {UNAVAILABLE[status]}
        </StatusMark>
      )}
    </section>
  );
}

/** Ink per band. Fair is the firm's own workload, not a warning to the
 *  customer, so it reads in plain ink; amber stays reserved (DESIGN.md). */
const BAND_INK: Record<SecurityScoreBand, string> = {
  strong: 'text-success',
  good: 'text-success',
  fair: 'text-foreground',
  at_risk: 'text-destructive',
};

/**
 * The score as a ruled 0–100 bar: a bare "56" tells the customer a number;
 * the rule shows where it sits. SVG geometry, not a style attribute —
 * production CSP refuses inline styles (lib/csp.ts).
 */
function ScoreRule({ score, band }: { score: number; band: SecurityScoreBand | null }) {
  const clamped = Math.max(0, Math.min(100, Math.round(score)));
  return (
    <svg
      viewBox="0 0 100 4"
      preserveAspectRatio="none"
      role="img"
      aria-label={`Score ${clamped} of 100`}
      data-testid="portal-score-rule"
      className={cn('h-1 w-28 shrink-0', band ? BAND_INK[band] : 'text-foreground')}
    >
      <rect x="0" y="0" width="100" height="4" rx="2" className="fill-muted" />
      <rect
        data-testid="portal-score-rule-fill"
        x="0"
        y="0"
        width={clamped}
        height="4"
        rx="2"
        fill="currentColor"
      />
    </svg>
  );
}

function SecurityValue({ tile }: { tile: DashboardDto['securityScore'] }) {
  if (tile.score == null) return null;

  const supporting: string[] = [];
  if (tile.band) supporting.push(BAND_LABEL[tile.band]);
  if (tile.delta30d != null) {
    supporting.push(
      tile.delta30d === 0
        ? 'no change in 30 days'
        : `${tile.delta30d > 0 ? 'up' : 'down'} ${Math.abs(tile.delta30d)} in 30 days`,
    );
  }

  return (
    <>
      <ScoreRule score={tile.score} band={tile.band} />
      <span className={FIGURE}>{tile.score}</span>
      {supporting.length > 0 && <span className={QUIET}>{supporting.join(', ')}</span>}
    </>
  );
}

function DevicesValue({ tile }: { tile: DashboardDto['devicesProtected'] }) {
  const { protected: safe, unknown, total } = tile;
  if (safe == null || unknown == null || total == null) return null;

  // A fleet nobody has heard from is not an unprotected fleet: say what we
  // actually know rather than printing "0 of 10 protected".
  if (unknown === total) {
    return <span className={QUIET}>Not yet known for all {total} devices</span>;
  }

  return (
    <>
      <span className={FIGURE}>
        {safe} of {total}
      </span>
      {unknown > 0 && <span className={QUIET}>{unknown} not yet known</span>}
    </>
  );
}

function BackupValue({ tile, timezone }: { tile: NonNullable<DashboardDto['backup']>; timezone: string }) {
  if (tile.completedAt == null) return null;
  // A date is a figure column (tabular), but not a serif moment: Literata is
  // reserved for titles and money.
  return (
    <span className="text-figures text-sm text-foreground">
      {`${formatDateTime(tile.completedAt, timezone)} (${timezone})`}
    </span>
  );
}

function ServiceValue({ tile }: { tile: NonNullable<DashboardDto['service']> }) {
  const { deliveredOnTime, deliveredLate, missed, nextDue } = tile;
  if (deliveredOnTime == null || deliveredLate == null || missed == null) return null;
  const total = deliveredOnTime + deliveredLate + missed;
  return (
    <>
      {total > 0 && (
        <span className={FIGURE}>{`${deliveredOnTime} of ${total} on time`}</span>
      )}
      {nextDue && <span className={QUIET}>{`Next: ${nextDue.name}`}</span>}
    </>
  );
}

export function DashboardTiles({
  dashboard,
  agreements = [],
  branding,
}: {
  dashboard: DashboardDto;
  /** The portal agreements read; signable ones feed the awaiting-you line and the card under the heading. */
  agreements?: PortalAgreementSummary[];
  /** The org's page switches, read the way the menu reads them (lib/navItems.ts). Unknown links nothing. */
  branding?: Pick<BrandingConfig, 'enableSecurity' | 'enableTickets'>;
}) {
  const {
    securityScore,
    devicesProtected,
    patchesApplied,
    backup,
    support,
    actionItems,
    awaitingYou,
    service,
  } = dashboard;

  const securityPage = branding?.enableSecurity === true && withBase('/security');
  const supportPage = branding !== undefined && branding.enableTickets !== false && withBase('/tickets');

  return (
    <div>
      <PageHeader title="Dashboard" lede={accountHeadline(dashboard)} />

      <AgreementsAwaitingSignature agreements={agreements} timezone={dashboard.timezone} />

      <AwaitingYou awaitingYou={awaitingYou} agreementsToSign={agreements.filter((a) => a.canSign).length} />

      <dl className="divide-y divide-border/70">
        <LedgerRow
          testId="portal-dashboard-tile-devices"
          label="Endpoint protection"
          status={devicesProtected.status}
          hasValue={devicesProtected.protected != null && devicesProtected.unknown != null && devicesProtected.total != null}
          href={securityPage}
        >
          <DevicesValue tile={devicesProtected} />
        </LedgerRow>

        <LedgerRow
          testId="portal-dashboard-tile-security"
          label="Security score"
          status={securityScore.status}
          hasValue={securityScore.score != null}
          href={securityPage}
        >
          <SecurityValue tile={securityScore} />
        </LedgerRow>

        {/* No link: no portal page lists the action items, nor the patches
            below. A row that opens a page without them explains nothing. */}
        <LedgerRow
          testId="portal-dashboard-tile-action-items"
          label="Action items"
          status={actionItems.status}
          hasValue={actionItems.count != null}
        >
          {actionItems.count != null && <span className={FIGURE}>{actionItems.count}</span>}
        </LedgerRow>

        <LedgerRow
          testId="portal-dashboard-tile-patches"
          label="Patches applied this month"
          status={patchesApplied.status}
          hasValue={patchesApplied.applied != null}
        >
          {patchesApplied.applied != null && (
            <span className={FIGURE}>{patchesApplied.applied}</span>
          )}
        </LedgerRow>

        {/* The API sends this tile, and the service one, only when its page is on. */}
        {backup && (
          <LedgerRow
            testId="portal-dashboard-tile-backup"
            label="Last backup verified"
            status={backup.status}
            hasValue={backup.completedAt != null}
            href={withBase('/backups')}
          >
            <BackupValue tile={backup} timezone={dashboard.timezone} />
          </LedgerRow>
        )}

        {/* Capability -> protection -> work delivered -> requests. Absent
            entirely when the org has not enabled the Service surface. */}
        {service && (
          <LedgerRow
            testId="portal-dashboard-tile-service"
            label="Service delivered (90 days)"
            status={service.status}
            hasValue={service.deliveredOnTime != null || service.nextDue != null}
            href={withBase('/service')}
          >
            <ServiceValue tile={service} />
          </LedgerRow>
        )}

        <LedgerRow
          testId="portal-dashboard-tile-support"
          label="Support"
          status={support.status}
          hasValue={support.openTickets != null}
          href={supportPage}
        >
          {support.openTickets != null && (
            <>
              <span className={FIGURE}>{support.openTickets}</span>
              <span className={QUIET}>
                {support.openTickets === 1 ? 'open request' : 'open requests'}
              </span>
            </>
          )}
        </LedgerRow>
      </dl>

      {/* The register dates itself at the foot, the way a ledger page does. */}
      <p className="text-figures border-t border-border/70 pt-4 text-xs text-muted-foreground">
        {`As of ${formatDateTime(dashboard.asOf, dashboard.timezone)} (${dashboard.timezone}).`}
      </p>
    </div>
  );
}

/**
 * The failure state a customer actually sees. The raw API error used to land
 * here as body text ("Internal Server Error"); the concierge names the problem
 * and the way out instead.
 */
export function DashboardUnavailable({ supportEmail }: { supportEmail?: string | null }) {
  return (
    <div>
      <PageHeader title="Dashboard" />
      <ErrorNotice>
        <span data-testid="portal-dashboard-error">We couldn&apos;t load your dashboard just now. Your IT team can help.</span>
        {supportEmail && (
          <a
            className="ml-1 font-semibold underline underline-offset-4"
            href={`mailto:${supportEmail}`}
          >
            {supportEmail}
          </a>
        )}
      </ErrorNotice>
    </div>
  );
}
