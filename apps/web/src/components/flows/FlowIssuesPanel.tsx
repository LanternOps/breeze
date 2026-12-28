import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { FlowIssue } from '@breeze/shared';
import { cn } from '@/lib/utils';
import HashLink from '@/components/shared/HashLink';
import { dropShadowedIssues, useDescribeFlowIssue } from './flowIssueMessage';

/**
 * Validation issues for a flow, errors first, each linked to its step anchor.
 * `hideNone` leaves out "No validation issues." while another message on the
 * page refuses the flow (the filter target's, #14387), so the two never read
 * as a contradiction; with no issues either, the panel is not drawn at all.
 */
export function FlowIssuesPanel({ issues, hideNone = false }: { issues: FlowIssue[]; hideNone?: boolean }) {
  const { t } = useTranslation('flows');
  const describeFlowIssue = useDescribeFlowIssue();
  const shown = dropShadowedIssues(issues);
  const ordered = [
    ...shown.filter((i) => i.severity === 'error'),
    ...shown.filter((i) => i.severity !== 'error'),
  ];

  // Nothing to list and nothing to say: no heading standing alone.
  if (ordered.length === 0 && hideNone) return null;

  return (
    <section className="space-y-2" data-testid="flow-issues">
      <h2 className="text-sm font-semibold">{t('issues.title')}</h2>
      {ordered.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="flow-issues-none">{t('issues.none')}</p>
      ) : (
        <ul className="space-y-1">
          {ordered.map((issue, index) => {
            const { text, detail } = describeFlowIssue(issue);
            return (
            <li
              key={`${issue.code}-${issue.stepId ?? ''}-${issue.pointer ?? ''}-${index}`}
              data-testid={`flow-issue-${issue.code}`}
              className={cn(
                'rounded-md border px-3 py-2 text-sm',
                issue.severity === 'error'
                  ? 'border-destructive/40 bg-destructive/5'
                  : 'border-amber-500/40 bg-amber-500/5',
              )}
            >
              <span className="mr-2 text-xs font-semibold uppercase">
                {issue.severity === 'error' ? t('issues.error') : t('issues.warning')}
              </span>
              <span>{text}</span>
              {detail && <span className="ml-2 text-xs text-muted-foreground" data-testid="issue-detail">{detail}</span>}
              {issue.pointer && (
                <code className="ml-2 font-mono text-xs text-muted-foreground" data-testid="issue-pointer">{issue.pointer}</code>
              )}
              {issue.stepId && (
                <HashLink className="ml-2 font-mono text-xs text-primary hover:underline" hash={`step-${issue.stepId}`}>
                  {issue.stepId}
                </HashLink>
              )}
            </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
