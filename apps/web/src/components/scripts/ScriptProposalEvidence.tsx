import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ScriptProposalDetailDto, ScriptProposalExecutionDto, ScriptVerificationClaim } from '@breeze/shared';
import { useRunContextLabel, type RunContextValue } from '@/components/common/RunContext';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { deviceScriptsHash } from '@/lib/deviceScriptsLink';
import { formatNumber } from '@/lib/i18n/format';
import { cn } from '@/lib/utils';
import { formatOsLabel } from '../devices/formatOsLabel';
import { EntityLink } from '../shared/EntityLink';
import { MissingValue } from '../shared/states/MissingValue';
import { executionRowStatusConfig } from './executionStatus';

const SEVERITY_KEYS = {
  info: 'ai:scriptProposal.severityInfo',
  warning: 'ai:scriptProposal.severityWarning',
  blocking: 'ai:scriptProposal.severityBlocking',
} as const;

const OUTCOME_KEYS = {
  pending: 'ai:scriptProposal.verificationPending',
  verified: 'ai:scriptProposal.verified',
  verification_failed: 'ai:scriptProposal.verificationFailed',
  unknown: 'ai:scriptProposal.verificationUnknown',
} as const;

const CARD = 'rounded-lg border bg-card p-6 shadow-xs';
const CHIP = 'inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium';

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="whitespace-pre-wrap break-words">{children}</dd>
    </div>
  );
}

/** How the result will be checked. A kind that the page does not know is shown as the server sent it. */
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

/** The status by its name; one the page does not know is shown as the server sent it. */
function RunStatus({ status }: { status: string }) {
  const { t } = useTranslation('scripts');
  if (!Object.hasOwn(executionRowStatusConfig, status)) return <span>{status}</span>;
  const { label, color } = executionRowStatusConfig[status as keyof typeof executionRowStatusConfig];
  return <span className={cn(CHIP, color)}>{t(/* i18n-dynamic */ `executionHistory.${label}`)}</span>;
}

function Runs({ runs }: { runs: ScriptProposalExecutionDto[] }) {
  const { t } = useTranslation(['scripts', 'common']);
  const time = (at: string | null) => (at ? formatDateTime(at) : <MissingValue reason="notReported" />);
  return (
    <div className="mt-3 overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b text-left text-xs font-medium text-muted-foreground">
            <th className="py-2 pr-4">{t('common:labels.device')}</th>
            <th className="py-2 pr-4">{t('common:labels.status')}</th>
            <th className="py-2 pr-4 text-right">{t('executionDetails.fields.exitCode')}</th>
            <th className="py-2 pr-4">{t('executionDetails.fields.startedAt')}</th>
            <th className="py-2">{t('executionDetails.fields.completedAt')}</th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {runs.map((run) => (
            <tr key={run.id}>
              <td className="py-2 pr-4">
                <EntityLink
                  kind="device"
                  id={run.deviceId}
                  name={run.deviceHostname || t('scriptProposalDetail.deviceUnnamed')}
                  hash={deviceScriptsHash(run.id)}
                />
              </td>
              <td className="py-2 pr-4"><RunStatus status={run.status} /></td>
              <td className="py-2 pr-4 text-right">{run.exitCode ?? <MissingValue reason="notReported" />}</td>
              <td className="py-2 pr-4">{time(run.startedAt)}</td>
              <td className="py-2">{time(run.completedAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * What a person reads before deciding on a proposal: what the script does, the
 * script, where it would run and where it ran. Its text comes from a model or a
 * device, so all of it is drawn as plain text. Read only: Approvals decides.
 */
export function ScriptProposalEvidence({ detail }: { detail: ScriptProposalDetailDto }) {
  const { t } = useTranslation(['scripts', 'ai', 'common', 'devices', 'settings']);
  const runContextLabel = useRunContextLabel();
  const { proposal, review, devices, executions, verification } = detail;

  return (
    <>
      <section className={CARD} data-testid="script-proposal-effect">
        <h2 className="text-lg font-semibold">{t('ai:scriptProposal.expectedEffect')}</h2>
        <p className="mt-2 whitespace-pre-wrap break-words text-sm">{proposal.expectedEffect}</p>
        <dl className="mt-4 grid gap-4 text-sm sm:grid-cols-2">
          <div data-testid="script-proposal-verification">
            <Field label={t('ai:scriptProposal.verificationClaim')}><Claim claim={proposal.verification} /></Field>
          </div>
          {proposal.rollbackNote && <Field label={t('ai:scriptProposal.rollback')}>{proposal.rollbackNote}</Field>}
          <Field label={t('common:runContext.label')}>{runContextLabel(proposal.runAs as RunContextValue)}</Field>
          <Field label={t('scriptForm.fields.timeoutSeconds')}>{formatNumber(proposal.timeoutSeconds)}</Field>
          {proposal.touchClasses.length > 0 && (
            <Field label={t('ai:scriptProposal.touches')}>{proposal.touchClasses
              .map((name) => t(/* i18n-dynamic */ `settings:scriptAuthoringPage.class.${name}`, { defaultValue: name })).join(', ')}</Field>
          )}
          {(review?.blastRadius.length ?? 0) > 0 && (
            <Field label={t('ai:scriptProposal.blastRadius')}>{review!.blastRadius.join(', ')}</Field>
          )}
        </dl>
        {proposal.basicHits.length > 0 && (
          <div className="mt-4 text-sm" data-testid="script-proposal-scan-hits">
            <h3 className="font-medium text-destructive">{t('scriptProposalDetail.scanHits')}</h3>
            <ul className="mt-1 list-disc pl-5">
              {proposal.basicHits.map((hit) => <li key={hit} className="break-words">{hit}</li>)}
            </ul>
          </div>
        )}
        {proposal.strictHits.length > 0 && (
          <div className="mt-4 text-sm" data-testid="script-proposal-dangerous-patterns">
            <h3 className="font-medium text-destructive">{t('scriptProposalDetail.dangerousPatterns')}</h3>
            <ul className="mt-1 list-disc pl-5">
              {proposal.strictHits.map((hit) => <li key={hit} className="break-words">{hit}</li>)}
            </ul>
          </div>
        )}
        {(review?.findings.length ?? 0) > 0 && (
          <div className="mt-4 text-sm" data-testid="script-proposal-findings">
            <h3 className="font-medium">{t('ai:scriptProposal.findings')}</h3>
            <ul className="mt-1 space-y-1">
              {review!.findings.map((finding, i) => (
                <li key={i} className="break-words">
                  <span className="font-medium">{t(/* i18n-dynamic */ SEVERITY_KEYS[finding.severity] ?? SEVERITY_KEYS.info)}</span>{' '}
                  {finding.text}
                  {finding.lineRef !== undefined && ` ${t('scriptProposalDetail.findingLine', { line: finding.lineRef })}`}
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      <section className={CARD}>
        <div className="flex items-baseline justify-between gap-4">
          <h2 className="text-lg font-semibold">{t('automationForm.fields.script')}</h2>
          <span className="text-xs text-muted-foreground">{t(/* i18n-dynamic */ `scriptExecutionsPage.languages.${proposal.language}`, { defaultValue: proposal.language })}</span>
        </div>
        <pre
          // Focusable, so that a script longer than the box can be scrolled with the keyboard.
          tabIndex={0}
          role="region"
          aria-label={t('automationForm.fields.script')}
          className="mt-3 max-h-[32rem] overflow-auto rounded-md border bg-background p-3 font-mono text-xs"
          data-testid="script-proposal-content"
        >
          {proposal.content}
        </pre>
      </section>

      <section className={CARD} data-testid="script-proposal-devices">
        <h2 className="text-lg font-semibold">{t('ai:scriptProposal.devices')}</h2>
        {devices.length > 0 ? (
          <>
            <ul className="mt-2 space-y-1 text-sm">
              {devices.map((device) => (
                <li key={device.id} className="flex flex-wrap items-center gap-x-3">
                  <EntityLink kind="device" id={device.id} name={device.hostname || t('scriptProposalDetail.deviceUnnamed')} />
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
        ) : (
          <p className="mt-2 text-sm text-muted-foreground">{t('scriptProposalDetail.noDevices')}</p>
        )}
      </section>

      <section className={CARD} data-testid="script-proposal-runs">
        <h2 className="text-lg font-semibold">{t('scriptProposalDetail.runs')}</h2>
        {executions.length > 0 ? (
          <>
            <p className="mt-2 text-sm font-medium">{t(/* i18n-dynamic */ OUTCOME_KEYS[verification.outcome] ?? OUTCOME_KEYS.unknown)}</p>
            {verification.detail && <p className="text-sm text-muted-foreground">{verification.detail}</p>}
            <Runs runs={executions} />
          </>
        ) : (
          <p className="mt-2 text-sm text-muted-foreground">{t('scriptProposalDetail.noRuns')}</p>
        )}
      </section>
    </>
  );
}
