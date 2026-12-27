/**
 * AI-run helpdesk loop W01 (#4176, #12384) — the helpdesk band of
 * `/ai-agents/impact`: how AI reply drafts ended, by agent and reply type, and
 * how many approvals ticket-linked runs asked people for.
 *
 * Fetches its own data (like the measured band) so a slow read never blocks
 * the bands above it. Renders the DTO as the API sends it: no field-picking
 * parser, so a field the API adds is never silently dropped here.
 *
 * "Sent unchanged" is unedited / (unedited + edited + discarded). A row with
 * no decided draft shows a dash, never 0%.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { formatNumber, formatPercent } from '@/lib/i18n/format';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { EntityLink } from '../shared/EntityLink';
import type {
  AiAgentApprovalMeasureRow,
  AiAgentDraftOutcomeRow,
  AiAgentImpactHelpdeskDto,
} from '@breeze/shared';

export interface ImpactHelpdeskBandProps {
  window: number;
}

const DASH = '—';

type T = (key: string) => string;

const orDash = (value: number | null, format: (n: number) => string): string =>
  value === null ? DASH : format(value);

const HEAD = 'px-2 py-1.5 text-left text-xs font-medium text-muted-foreground';
const CELL = 'px-2 py-1.5 text-sm';
const NUM = `${CELL} tabular-nums`;

function agentLabel(row: { agentName: string | null }, t: T): string {
  return row.agentName ?? t('aiAgentsPage.impact.helpdesk.agentFallback');
}

/** The rows carry the id; the name is in the list of organizations the page already holds. */
function OrgCell({ orgId, t }: { orgId: string; t: T }) {
  const name = useOrgStore((s) => s.organizations.find((org) => org.id === orgId)?.name);
  return (
    <td className={CELL}>
      {name ? <EntityLink kind="org" id={orgId} name={name} tone="muted" /> : t('aiAgentsPage.impact.helpdesk.unknownOrganization')}
    </td>
  );
}

function DraftOutcomeTable({ rows, t }: { rows: AiAgentDraftOutcomeRow[]; t: T }) {
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-semibold">{t('aiAgentsPage.impact.helpdesk.draftsHeading')}</h3>
      <p className="text-xs text-muted-foreground">{t('aiAgentsPage.impact.helpdesk.acceptanceHint')}</p>
      <div className="overflow-x-auto rounded-md border">
        <table className="w-full">
          <thead>
            <tr className="border-b">
              <th className={HEAD}>{t('common:labels.organization')}</th>
              <th className={HEAD}>{t('aiAgentsPage.impact.helpdesk.agent')}</th>
              <th className={HEAD}>{t('aiAgentsPage.impact.helpdesk.replyClass')}</th>
              <th className={HEAD}>{t('aiAgentsPage.impact.helpdesk.acceptance')}</th>
              <th className={HEAD}>{t('aiAgentsPage.impact.helpdesk.sentEdited')}</th>
              <th className={HEAD}>{t('aiAgentsPage.impact.helpdesk.discarded')}</th>
              <th className={HEAD}>{t('aiAgentsPage.impact.helpdesk.superseded')}</th>
              <th className={HEAD}>{t('aiAgentsPage.impact.helpdesk.pending')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr
                key={`${row.orgId}|${row.agentId ?? ''}|${row.replyClass}`}
                data-testid="ai-impact-helpdesk-draft-row"
                className="border-b last:border-b-0"
              >
                <OrgCell orgId={row.orgId} t={t} />
                <td className={CELL}>{agentLabel(row, t)}</td>
                <td className={CELL}>{t(/* i18n-dynamic */ `tickets:ticketWorkbench.aiDraft.replyClass.${row.replyClass}`)}</td>
                <td className={NUM}>{orDash(row.acceptanceRate, (n) => formatPercent(n))}</td>
                <td className={NUM}>{formatNumber(row.sentEdited)}</td>
                <td className={NUM}>{formatNumber(row.discarded)}</td>
                <td className={NUM}>{formatNumber(row.superseded)}</td>
                <td className={NUM}>{formatNumber(row.pending)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ApprovalTable({ rows, t }: { rows: AiAgentApprovalMeasureRow[]; t: T }) {
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-semibold">{t('aiAgentsPage.impact.helpdesk.approvalsHeading')}</h3>
      <div className="overflow-x-auto rounded-md border">
        <table className="w-full">
          <thead>
            <tr className="border-b">
              <th className={HEAD}>{t('common:labels.organization')}</th>
              <th className={HEAD}>{t('aiAgentsPage.impact.helpdesk.agent')}</th>
              <th className={HEAD}>{t('aiAgentsPage.impact.helpdesk.cardsPerTicket')}</th>
              <th className={HEAD}>{t('aiAgentsPage.impact.helpdesk.minutesToDecision')}</th>
              <th className={HEAD}>{t('aiAgentsPage.impact.helpdesk.expiredUndecided')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr
                key={`${row.orgId}|${row.agentId}|${row.profile}`}
                data-testid="ai-impact-helpdesk-approval-row"
                className="border-b last:border-b-0"
              >
                <OrgCell orgId={row.orgId} t={t} />
                <td className={CELL}>
                  {agentLabel(row, t)}
                  <span className="ml-1 text-xs text-muted-foreground">{row.profile}</span>
                </td>
                <td className={NUM}>{orDash(row.cardsPerTicket, (n) => formatNumber(n))}</td>
                <td className={NUM}>{orDash(row.medianMinutesToDecision, (n) => formatNumber(n))}</td>
                <td className={NUM}>{formatNumber(row.expiredUndecided)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export default function ImpactHelpdeskBand({ window: windowDays }: ImpactHelpdeskBandProps) {
  const { t } = useTranslation('settings');
  const [dto, setDto] = useState<AiAgentImpactHelpdeskDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setFailed(false);

    void (async () => {
      try {
        const res = await fetchWithAuth(`/ai/agents/impact/helpdesk?window=${windowDays}`);
        if (cancelled) return;
        if (!res.ok) {
          setFailed(true);
          return;
        }
        const body = (await res.json()) as { data: AiAgentImpactHelpdeskDto };
        if (cancelled) return;
        setDto(body.data);
      } catch {
        // A failed read must be visible: an empty band would read as "no AI
        // drafts", which is exactly what it must never imply by accident.
        if (!cancelled) setFailed(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [windowDays]);

  if (loading) {
    return (
      <p data-testid="ai-impact-helpdesk-loading" className="text-sm text-muted-foreground">
        {t('aiAgentsPage.impact.helpdesk.loading')}
      </p>
    );
  }

  if (failed || !dto) {
    return (
      <p data-testid="ai-impact-helpdesk-error" className="text-sm text-destructive">
        {t('aiAgentsPage.impact.helpdesk.error')}
      </p>
    );
  }

  const empty = dto.draftOutcomes.length === 0 && dto.approvals.length === 0;

  return (
    <section data-testid="ai-impact-helpdesk-band" className="space-y-4 border-t pt-6">
      <h2 className="text-sm font-semibold">{t('aiAgentsPage.impact.helpdesk.title')}</h2>

      {dto.omitted === 'site_restricted' ? (
        <p data-testid="ai-impact-helpdesk-omitted" className="rounded-md border border-dashed px-4 py-3 text-sm text-muted-foreground">
          {t('aiAgentsPage.impact.helpdesk.omittedSiteRestricted')}
        </p>
      ) : empty ? (
        <p data-testid="ai-impact-helpdesk-empty" className="rounded-md border border-dashed px-4 py-3 text-sm text-muted-foreground">
          {t('aiAgentsPage.impact.helpdesk.empty')}
        </p>
      ) : (
        <>
          {dto.draftOutcomes.length > 0 && <DraftOutcomeTable rows={dto.draftOutcomes} t={t} />}
          {dto.approvals.length > 0 && <ApprovalTable rows={dto.approvals} t={t} />}
          {(dto.draftOutcomesTruncated || dto.approvalsTruncated) && (
            <p data-testid="ai-impact-helpdesk-truncated" className="text-xs text-muted-foreground">
              {t('aiAgentsPage.impact.helpdesk.truncated')}
            </p>
          )}
        </>
      )}
    </section>
  );
}
