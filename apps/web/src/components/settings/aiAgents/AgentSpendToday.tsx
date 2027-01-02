import { useTranslation } from 'react-i18next';
import { AI_AGENT_DAILY_BUDGET_SHARE_PERCENT } from '@breeze/shared';
import { formatCurrency } from '@/lib/i18n/format';
import { parseSpendToday } from './spendTodayParser';
import { OrgInText } from '../OrgName';
import { SortedList } from '../SortedList';

type Props = {
  agentId: string;
  /** `AiAgentDto.spendToday` as the list route sent it; parsed here. */
  spendToday: unknown;
  /** The page's selected org, or null on "All organizations". */
  selectedOrgId: string | null;
};

const money = (cents: number) => formatCurrency(cents / 100);

/**
 * #12950 — what this agent has spent today (UTC) in each org, split by the
 * run types that each have a share of its daily budget. Read-only: it
 * explains why a run was refused `agent_profile_daily_budget_exceeded` (or
 * the total), and changes nothing.
 */
export default function AgentSpendToday({ agentId, spendToday, selectedOrgId }: Props) {
  const { t } = useTranslation('settings');
  const entries = parseSpendToday(spendToday) ?? [];
  const shown = selectedOrgId ? entries.filter((entry) => entry.orgId === selectedOrgId) : entries;
  if (shown.length === 0) return null;
  const anyCapped = shown.some(({ byShare }) => byShare.verdict + byShare.alert_triage + byShare.assessment > 0);

  return (
    <div className="mt-1 text-xs text-muted-foreground" data-testid={`ai-agent-spend-today-${agentId}`}>
      <SortedList rows={shown} testId={`ai-agent-spend-today-${agentId}`} inAddress={false} minRows={10}
        valueOf={{ organization: (entry) => entry.orgName, spent: (entry) => entry.totalCents }}
        labels={{ organization: t('common:labels.organization'), spent: t('aiModels.usage.cost') }}>
      {(rows) => <ul className="space-y-0.5">
        {rows.map((entry) => {
          const capped = entry.byShare.verdict + entry.byShare.alert_triage + entry.byShare.assessment > 0;
          return (
            <li key={entry.orgId} data-testid={`ai-agent-spend-today-${agentId}-${entry.orgId}`}>
              <OrgInText id={entry.orgId} name={entry.orgName} tone="muted">
                {(org) => (capped
                ? t('aiAgentsPage.spendToday.split', {
                  org,
                  total: money(entry.totalCents),
                  verdict: money(entry.byShare.verdict),
                  alertTriage: money(entry.byShare.alert_triage),
                  assessment: money(entry.byShare.assessment),
                  other: money(entry.byShare.other),
                })
                : t('aiAgentsPage.spendToday.total', { org, total: money(entry.totalCents) }))}
              </OrgInText>
            </li>
          );
        })}
      </ul>}
      </SortedList>
      {anyCapped && (
        <p>{t('aiAgentsPage.spendToday.shareRule', { percent: AI_AGENT_DAILY_BUDGET_SHARE_PERCENT })}</p>
      )}
    </div>
  );
}
