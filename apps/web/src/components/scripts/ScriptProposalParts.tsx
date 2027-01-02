/** The facts of a script proposal, as its page and its approval card both show them. Read only. */
import { createContext, useContext, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ScriptProposalDetailDto, ScriptVerificationClaim } from '@breeze/shared';
import { useRunContextLabel, type RunContextValue } from '@/components/common/RunContext';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { cn } from '@/lib/utils';
import { formatOsLabel } from '../devices/formatOsLabel';
import { ENTITY_LINK_CLASS, EntityLink, entityHref, type EntityKind } from '../shared/EntityLink';
import { MissingValue } from '../shared/states/MissingValue';
import { scriptPatternName } from './scriptPatternText';
import { formatDuration } from './scriptRun';

type Detail = ScriptProposalDetailDto;
type Proposal = Detail['proposal'];

const LinksInNewTab = createContext(false);
/** Around the facts of the card: what a person typed there stays when they open a link. */
export const ProposalLinksInNewTab = ({ children }: { children: ReactNode }) => <LinksInNewTab.Provider value>{children}</LinksInNewTab.Provider>;

function ProposalLink({ kind, id, name }: { kind: EntityKind; id: string; name: string }) {
  const { t } = useTranslation('ai');
  if (!useContext(LinksInNewTab)) return <EntityLink kind={kind} id={id} name={name} />;
  return (
    <a href={entityHref(kind, id)} target="_blank" rel="noopener" className={`${ENTITY_LINK_CLASS} text-primary`}>
      <span className="min-w-0 truncate">{name}</span>
      <span className="sr-only"> {t('ai:scriptProposal.opensInNewTab')}</span>
    </a>
  );
}

const STATUS_KEYS: Record<string, string> = {
  proposed: 'scriptProposalDetail.status.proposed',
  scan_rejected: 'scriptProposalDetail.status.scan_rejected',
  review_failed: 'scriptProposalDetail.status.review_failed',
  reviewed: 'scriptProposalDetail.status.reviewed',
  approved: 'scriptProposalDetail.status.approved',
  rejected: 'scriptProposalDetail.status.rejected',
  changes_requested: 'scriptProposalDetail.status.changes_requested',
  expired: 'scriptProposalDetail.status.expired',
  superseded: 'scriptProposalDetail.status.superseded',
  executed: 'scriptProposalDetail.status.executed',
  verified: 'scriptProposalDetail.status.verified',
  verification_failed: 'scriptProposalDetail.status.verification_failed',
  promoted: 'scriptProposalDetail.status.promoted',
};

/** The name of a status. One that the web does not know yet is shown as the server sent it. */
export function useProposalStatusLabel(): (status: string) => string {
  const { t } = useTranslation('scripts');
  return (status) => (Object.hasOwn(STATUS_KEYS, status) ? t(/* i18n-dynamic */ STATUS_KEYS[status]!) : status);
}

// Not decided yet: from here on `expiresAt` ends the proposal.
const UNDECIDED_STATUSES = new Set(['proposed', 'reviewed', 'approved', 'review_failed']);

/** Until when a person can decide, or nothing once it is decided. */
export function ProposalExpiry({ proposal, className }: { proposal: Proposal; className?: string }) {
  const { t } = useTranslation('ai');
  const statusLabel = useProposalStatusLabel();
  if (!UNDECIDED_STATUSES.has(proposal.status)) return null;
  const secondsLeft = (new Date(proposal.expiresAt).getTime() - Date.now()) / 1000;
  return (
    <span className={className ?? 'text-sm text-muted-foreground'} data-testid="script-proposal-expiry">
      {secondsLeft > 0 ? t('ai:scriptProposal.expiresIn', { duration: formatDuration(secondsLeft) }) : statusLabel('expired')}
      {` · ${formatDateTime(proposal.expiresAt)}`}
    </span>
  );
}

const RISK_CLASS: Record<string, string> = {
  low: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200',
  medium: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200',
  high: 'bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-200',
  critical: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200',
};

// A value of the review that the web does not know: shown as it was sent, never left out, since a person decides by it.
const UNKNOWN_CLASS = 'text-amber-700 dark:text-amber-300';

/** A review that failed has no risk and no summary to go by. A tier that nobody gave is null. */
export function readProposalReview(detail: Detail) {
  const failure =
    detail.reviewFailure ?? (detail.proposal.status === 'review_failed' && !detail.review ? { reason: null, humanApproved: false } : null);
  const review = failure ? null : detail.review;
  const riskTier = failure ? null : (review?.riskTier ?? detail.proposal.riskTier);
  return { failure, review, riskTier: riskTier || null };
}

export function ProposalRisk({ tier }: { tier: string }) {
  const { t } = useTranslation(['approvals', 'scripts']);
  const known = Object.hasOwn(RISK_CLASS, tier);
  return (
    <span data-testid={`script-proposal-risk-${tier}`} className={`inline-flex rounded-full px-2 py-0.5 text-xs font-semibold ${known ? RISK_CLASS[tier] : RISK_CLASS.medium}`}>
      {known ? t(/* i18n-dynamic */ `approvals:risk.${tier}`) : `${t('scripts:scriptProposalDetail.riskTierLabel')}: ${tier}`}
    </span>
  );
}

const VERDICT_KEYS: Record<string, string> = {
  approve: 'ai:scriptProposal.reviewVerdictApprove',
  changes: 'ai:scriptProposal.reviewVerdictChanges',
  reject: 'ai:scriptProposal.reviewVerdictReject',
};

/** The reviewer's recommendation in words (#10399), or nothing when the review has none. */
export function ProposalVerdict({ verdict }: { verdict: string | null | undefined }) {
  const { t } = useTranslation('ai');
  if (!verdict) return null;
  const known = Object.hasOwn(VERDICT_KEYS, verdict);
  return (
    <p className={cn('text-sm font-medium', !known && UNKNOWN_CLASS)} data-testid="script-proposal-review-verdict" data-verdict={verdict}>
      {known ? t(/* i18n-dynamic */ VERDICT_KEYS[verdict]!) : t('ai:scriptProposal.reviewVerdictOther', { verdict })}
    </p>
  );
}

/** Without it the missing findings would read as "nothing was found". */
export function ProposalNoReview() {
  const { t } = useTranslation('scripts');
  return <p className="text-sm font-medium">{t('scriptProposalDetail.noReview')}</p>;
}

export function ProposalField({ label, testId, children }: { label: string; testId?: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="whitespace-pre-wrap break-words" data-testid={testId}>{children}</dd>
    </div>
  );
}

/** How the result will be checked. A kind that the web does not know is shown as the server sent it. */
function Claim({ claim }: { claim: unknown }) {
  const { t } = useTranslation('scripts');
  const known = claim as ScriptVerificationClaim | null;
  switch (known?.kind) {
    case undefined: return <MissingValue reason="none" />;
    case 'exit_code': return <>{t('scriptProposalDetail.claim.exitCode', { code: known.equals ?? 0 })}</>;
    case 'service_running': return <>{t('scriptProposalDetail.claim.serviceRunning', { name: known.name })}</>;
    case 'process_absent': return <>{t('scriptProposalDetail.claim.processAbsent', { name: known.name })}</>;
    case 'file_exists': return <>{t('scriptProposalDetail.claim.fileExists', { path: known.path })}</>;
    case 'output_matches': return <>{t('scriptProposalDetail.claim.outputMatches', { pattern: known.regex })}</>;
    default: return <>{String((claim as { kind: unknown }).kind)}</>;
  }
}

const Words = ({ items, testId }: { items: readonly { id: string; text: string }[]; testId?: (id: string) => string }) => (
  <>
    {items.map(({ id, text }, i) => (
      <span key={id}>{i > 0 && ', '}<span data-testid={testId?.(id)}>{text}</span></span>
    ))}
  </>
);

/** How the script runs, is checked and is undone, and what it touches: the entries of a `<dl>`. */
export function ProposalRunFacts({ detail: { proposal, review } }: { detail: Detail }) {
  const { t } = useTranslation(['scripts', 'ai', 'common', 'settings']);
  const runContextLabel = useRunContextLabel();
  return (
    <>
      <ProposalField label={t('ai:scriptProposal.verificationClaim')} testId="script-proposal-verification"><Claim claim={proposal.verification} /></ProposalField>
      {proposal.rollbackNote && <ProposalField label={t('ai:scriptProposal.rollback')} testId="script-proposal-rollback">{proposal.rollbackNote}</ProposalField>}
      <ProposalField label={t('common:runContext.label')} testId="script-proposal-run-as">{runContextLabel(proposal.runAs as RunContextValue)}</ProposalField>
      <ProposalField label={t('scriptForm.fields.timeoutSeconds')} testId="script-proposal-timeout">{formatNumber(proposal.timeoutSeconds)}</ProposalField>
      {proposal.touchClasses.length > 0 && (
        <ProposalField label={t('ai:scriptProposal.touches')}>
          <Words
            items={proposal.touchClasses.map((id) => ({ id, text: t(/* i18n-dynamic */ `settings:scriptAuthoringPage.class.${id}`, { defaultValue: id }) }))}
            testId={(id) => `script-proposal-touch-${id}`}
          />
        </ProposalField>
      )}
      {/* Labelled advisory: nothing enforces it, it is the reviewer's judgment. */}
      {(review?.blastRadius.length ?? 0) > 0 && (
        <ProposalField label={t('ai:scriptProposal.blastRadius')} testId="script-proposal-blast-radius">{review!.blastRadius.join(', ')}</ProposalField>
      )}
    </>
  );
}

/** Why the security scan rejected the script. */
export function ProposalScanHits({ proposal }: { proposal: Proposal }) {
  const { t } = useTranslation('scripts');
  if (proposal.basicHits.length === 0) return null;
  return (
    <div className="mt-4 text-sm" data-testid="script-proposal-scan-hits">
      <h3 className="font-medium text-destructive">{t('scriptProposalDetail.scanHits')}</h3>
      <ul className="mt-1 list-disc pl-5">
        {proposal.basicHits.map((hit) => <li key={hit} className="break-words">{scriptPatternName(t, hit)}</li>)}
      </ul>
    </div>
  );
}

/** What it takes to acknowledge the dangerous patterns, for a person who cannot. */
export function ProposalAcknowledgeRequirement({ viewer }: { viewer: Detail['viewer'] }) {
  const { t } = useTranslation('ai');
  if (viewer.canAcknowledge) return null;
  return <p data-testid="script-proposal-ack-requirement" className="text-xs text-amber-700 dark:text-amber-300">{t('ai:scriptProposal.acknowledgeRequirement')}</p>;
}

/** On a proposal that is decided there is nothing left to acknowledge. */
export const canStillDecide = (proposal: Proposal): boolean => UNDECIDED_STATUSES.has(proposal.status);

const SEVERITY_KEYS: Record<string, string> = {
  info: 'ai:scriptProposal.severityInfo',
  warning: 'ai:scriptProposal.severityWarning',
  blocking: 'ai:scriptProposal.severityBlocking',
};

/** How grave a finding is. One without a severity is a warning. */
function Severity({ severity }: { severity: string | undefined }) {
  const { t } = useTranslation('ai');
  const known = severity !== undefined && Object.hasOwn(SEVERITY_KEYS, severity);
  return (
    <span className={cn('font-medium', !known && UNKNOWN_CLASS)}>
      {known ? t(/* i18n-dynamic */ SEVERITY_KEYS[severity]!) : severity || t('ai:scriptProposal.severityWarning')}
    </span>
  );
}

export function ProposalFindings({ review }: { review: Detail['review'] }) {
  const { t } = useTranslation(['scripts', 'ai']);
  if (!review || review.findings.length === 0) return null;
  return (
    <div className="mt-4 text-sm" data-testid="script-proposal-findings">
      <h3 className="font-medium">{t('ai:scriptProposal.findings')}</h3>
      <ul className="mt-1 space-y-1">
        {review.findings.map((finding, i) => (
          <li key={i} className="break-words" data-testid={`script-proposal-finding-${i}`} data-severity={finding.severity}>
            <Severity severity={finding.severity} />{' '}
            {finding.text}
            {typeof finding.lineRef === 'number' && ` ${t('scriptProposalDetail.findingLine', { line: finding.lineRef })}`}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ProposalLanguage({ language }: { language: string }) {
  const { t } = useTranslation('scripts');
  return <span className="text-xs text-muted-foreground">{t(/* i18n-dynamic */ `scriptExecutionsPage.languages.${language}`, { defaultValue: language })}</span>;
}

/** Where the script would run, as far as this person can see. */
export function ProposalDevices({ devices }: { devices: Detail['devices'] }) {
  const { t } = useTranslation(['scripts', 'devices']);
  if (devices.length === 0) return <p className="mt-2 text-sm text-muted-foreground">{t('scriptProposalDetail.noDevices')}</p>;
  return (
    <>
      <ul className="mt-2 space-y-1 text-sm">
        {devices.map((device) => (
          <li key={device.id} className="flex flex-wrap items-center gap-x-3" data-testid={`script-proposal-device-${device.id}`}>
            <ProposalLink kind="device" id={device.id} name={device.hostname || t('scriptProposalDetail.deviceUnnamed')} />
            <span className="text-muted-foreground">
              {device.osType && `${formatOsLabel(device.osType, null)} · `}
              {t(/* i18n-dynamic */ `devices:deviceList.statuses.full.${device.status}`, { defaultValue: device.status })}
            </span>
          </li>
        ))}
      </ul>
      {/* The answer holds the devices this person can see and no total, so the page cannot count the rest. */}
      <p className="mt-2 text-sm text-muted-foreground">{t('scriptProposalDetail.visibleDevicesOnly')}</p>
    </>
  );
}

const OUTCOME_KEYS: Record<string, string> = {
  pending: 'ai:scriptProposal.verificationPending',
  verified: 'ai:scriptProposal.verified',
  verification_failed: 'ai:scriptProposal.verificationFailed',
  unknown: 'ai:scriptProposal.verificationUnknown',
};

/** Statuses a proposal only reaches once it has been dispatched to a device. */
const RAN_STATUSES = new Set(['executed', 'verified', 'verification_failed', 'promoted']);

/** What is said before a run, by status. Any other one (rejected, expired, ...) can no longer run. */
const NOT_RUN_KEYS: Record<string, string> = {
  proposed: 'ai:scriptProposal.notRunAwaitingReview',
  reviewed: 'ai:scriptProposal.notRunReviewed',
  approved: 'ai:scriptProposal.notRunApproved',
};

/**
 * Whether the script ran and what the check said (#10399). The server reports `pending` for every
 * proposal that has not verified, also for one that never ran: that reads as "not run yet".
 */
export function ProposalRunState({ detail: { proposal, executions, verification } }: { detail: Detail }) {
  const { t } = useTranslation('ai');
  // The answer for a saved script is `pending` whether it was verified, or saved without a run: that says neither.
  const notSaid = verification.outcome === 'pending' && proposal.status === 'promoted';
  if (notSaid && !verification.detail) return null;
  const notRun = verification.outcome === 'pending' && executions.length === 0 && !RAN_STATUSES.has(proposal.status);
  const key = notRun ? NOT_RUN_KEYS[proposal.status] ?? 'ai:scriptProposal.notRun' : OUTCOME_KEYS[verification.outcome] ?? OUTCOME_KEYS.unknown!;
  return (
    <div className="mt-2 text-sm">
      {!notSaid && <p className="font-medium" data-testid="script-proposal-verification-state" data-outcome={notRun ? 'not_run' : verification.outcome}>{t(/* i18n-dynamic */ key)}</p>}
      {verification.detail && <p className="text-muted-foreground">{verification.detail}</p>}
    </div>
  );
}

/** The script that was saved from the proposal. */
export function ProposalSavedScript({ scriptId }: { scriptId: string }) {
  const { t } = useTranslation('scripts');
  return <ProposalLink kind="script" id={scriptId} name={t('scriptProposalDetail.openSavedScript')} />;
}
