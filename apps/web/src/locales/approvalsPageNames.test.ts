import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const LOCALES = ['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR'] as const;

/**
 * Two pages have "approvals" in their name: Action approvals (/approvals) and
 * the Approvals tab of AI governance. A text that sends a person to one of them
 * calls it what the navigation calls it.
 */
const NAMES_ACTION_APPROVALS: Record<string, string[]> = {
  ai: [
    'aiApprovalDialog.pendingApproverDescription',
    'aiApprovalDialog.mfaRequired',
    'aiApprovalDialog.policyRefused',
    'aiApprovalDialog.openInApprovals',
    'aiPlanReviewCard.policyRefused',
    'aiRunCard.approvals.review',
    'aiThinking.openApprovals',
  ],
  aiOperator: ['operatorTaskDetail.nextAction.approveInInbox'],
  alerts: ['alertVerdict.suggestionPending'],
  approvals: ['errors.reauthElsewhere'],
  flows: ['runDetail.openApprovals'],
  scripts: [
    'scriptAiMessages.approval.policyRefused',
    'scriptAiMessages.approval.openInApprovals',
    'scriptProposalDetail.reviewInApprovals',
  ],
  settings: [
    'aiAgentsPage.modeChoice.shadowApprovalNotice',
    'aiAgentsPage.runs.detail.trace.viewApproval',
    'aiAgentsPage.runs.detail.intents.viewAll',
    'aiAgentsPage.graduation.approvalsLink',
    'aiAgentsPage.summary.approvers_one',
    'aiAgentsPage.summary.approvers_other',
    'aiAgentsPage.summary.approversCount_one',
    'aiAgentsPage.summary.approversCount_other',
    'partnerAiApprovals.notForUnattendedNote',
  ],
};
const NAMES_AI_GOVERNANCE = ['credential.reveal', 'credential.revealNeedsFeedAccess'];

function text(locale: string, namespace: string, key: string): string {
  const file = JSON.parse(readFileSync(resolve(__dirname, locale, `${namespace}.json`), 'utf8')) as unknown;
  const value = key.split('.').reduce<unknown>((at, part) => (at as Record<string, unknown> | undefined)?.[part], file);
  expect(value, `${locale}/${namespace}.json ${key}`).toBeTypeOf('string');
  return value as string;
}

describe.each(LOCALES)('%s: a text that opens a page calls it by its name', (locale) => {
  const actionApprovals = text(locale, 'common', 'nav.approvals');
  const keys = Object.entries(NAMES_ACTION_APPROVALS).flatMap(([namespace, list]) => list.map((key) => [namespace, key] as const));

  it.each(keys)('%s:%s names Action approvals', (namespace, key) => {
    expect(text(locale, namespace, key)).toContain(actionApprovals);
  });

  it.each(NAMES_AI_GOVERNANCE)('aiOperator:%s names AI governance and its Approvals tab', (key) => {
    const page = text(locale, 'common', 'nav.aiRisk');
    const tab = text(locale, 'security', 'aiRiskAiRiskDashboard.approvals');
    expect(text(locale, 'aiOperator', key)).toContain(`${page}, ${tab}`);
  });
});
