import { describe, expect, it } from 'vitest';
import security from './de-DE/security.json';

/** Words that a translation took as commands or in another sense: to repeat something, tools that filter, the admission of a vehicle. */
describe('German words of AI governance and the audit baselines', () => {
  it.each([
    ['the people with repeated signals', security.securityUserRiskPage, 'repeatSignalUsers', 'Benutzer mit wiederholten Signalen'],
    ['the search for tools', security.aiRiskTierOverviewMatrix, 'filterTools', 'Werkzeuge filtern…'],
    ['the tab of AI governance', security.aiRiskAiRiskDashboard, 'approvals', 'Genehmigungen'],
    ['the tab of the audit baselines', security.auditBaselinesAuditBaselinesPage.tabs, 'approvals', 'Genehmigungen'],
  ])('%s', (_what, words, key, text) => {
    expect((words as Record<string, unknown>)[key]).toBe(text);
  });
});
