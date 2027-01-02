import { useTranslation } from 'react-i18next';
import type { ScriptProposalDetailDto, ScriptProposalExecutionDto } from '@breeze/shared';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { deviceScriptsHash } from '@/lib/deviceScriptsLink';
import { cn } from '@/lib/utils';
import { EntityLink } from '../shared/EntityLink';
import { MissingValue } from '../shared/states/MissingValue';
import { executionRowStatusConfig } from './executionStatus';
import { scriptPatternName } from './scriptPatternText';
import {
  canStillDecide, ProposalAcknowledgeRequirement, ProposalDevices, ProposalFindings, ProposalLanguage, ProposalRunFacts, ProposalRunState, ProposalScanHits,
} from './ScriptProposalParts';

const CARD = 'rounded-lg border bg-card p-6 shadow-xs';
const CHIP = 'inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium';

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
  const { t } = useTranslation(['scripts', 'ai']);
  const { proposal, review, devices, executions } = detail;

  return (
    <>
      <section className={CARD} data-testid="script-proposal-effect">
        <h2 className="text-lg font-semibold">{t('ai:scriptProposal.expectedEffect')}</h2>
        <p className="mt-2 whitespace-pre-wrap break-words text-sm">{proposal.expectedEffect}</p>
        <dl className="mt-4 grid gap-4 text-sm sm:grid-cols-2"><ProposalRunFacts detail={detail} /></dl>
        <ProposalScanHits proposal={proposal} />
        {proposal.strictHits.length > 0 && (
          <div className="mt-4 text-sm" data-testid="script-proposal-dangerous-patterns">
            <h3 className="font-medium text-destructive">{t('scriptProposalDetail.dangerousPatterns')}</h3>
            <ul className="mt-1 list-disc pl-5">
              {proposal.strictHits.map((hit) => <li key={hit} className="break-words">{scriptPatternName(t, hit)}</li>)}
            </ul>
            {canStillDecide(proposal) && <ProposalAcknowledgeRequirement viewer={detail.viewer} />}
          </div>
        )}
        <ProposalFindings review={review} />
      </section>

      <section className={CARD}>
        <div className="flex items-baseline justify-between gap-4">
          <h2 className="text-lg font-semibold">{t('automationForm.fields.script')}</h2>
          <ProposalLanguage language={proposal.language} />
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
        <ProposalDevices devices={devices} />
      </section>

      <section className={CARD} data-testid="script-proposal-runs">
        <h2 className="text-lg font-semibold">{t('scriptProposalDetail.runs')}</h2>
        <ProposalRunState detail={detail} />
        {executions.length > 0 ? <Runs runs={executions} /> : <p className="mt-2 text-sm text-muted-foreground">{t('scriptProposalDetail.noRuns')}</p>}
      </section>
    </>
  );
}
