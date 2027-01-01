import { describe, expect, it } from 'vitest';
import deDE from './de-DE/settings.json';
import en from './en/settings.json';
import es419 from './es-419/settings.json';
import frCA from './fr-CA/settings.json';
import frFR from './fr-FR/settings.json';
import itIT from './it-IT/settings.json';
import ptBR from './pt-BR/settings.json';
import trTR from './tr-TR/settings.json';

type Reasons = typeof en.aiAgentsPage.subsystemDisabled.reasons;
const reasons = (locale: { aiAgentsPage: { subsystemDisabled: { reasons: Reasons } } }) =>
  locale.aiAgentsPage.subsystemDisabled.reasons;

/**
 * One code of the server can stand for several causes (`createAndEnqueueAgentRun`,
 * apps/api/src/services/aiAgents/runService.ts). Its text may say only what holds for all of them.
 */
const SAYS_NO_MORE_THAN_THE_SERVER_KNOWS: Partial<Reasons> = {
  // `checkBudget`: AI off for the organization, not in its plan, no credits, daily or monthly budget spent.
  org_budget_exceeded: 'AI is off for this organization, or its budget or credits are used up',
  // `checkComputeCredits`: the same check of the plan and the credits.
  compute_credits_exhausted: "AI is not part of the organization's plan, or its credits are used up",
  // Spend plus what this run would reserve is over the cap.
  compute_budget_exceeded: 'not enough of the daily compute budget is left',
  // The tool allowlist of the agent, not the workspace.
  workspace_capability_missing: 'the agent may not use the analysis tools',
  analysis_region_unavailable: 'this server has no valid region set for analysis',
  // The breaker waits after failures; the workspace itself is not asked.
  workspace_unavailable: 'the analysis workspace is not available right now',
  // Also given when the analysis was asked for without what it needs.
  analysis_not_available: 'this analysis is not available',
  // Only the partner-wide row is looked at: an organization's own row does not start runs alone.
  no_effective_agent: 'there is no active partner-wide agent of this kind',
  // A run that finished and needs attention counts as a failed one.
  circuit_open: 'the agent was paused after repeated runs that failed or needed attention',
  // Not found, or in another organization; one of several devices is enough.
  device_not_in_org: 'a device was not found in this organization',
  // No site given, one that is not there, or one outside.
  site_not_in_scope: 'the site is missing or outside what the analysis may cover',
  // Nothing was chosen, or the site or organization holds none.
  frame_empty: 'there is no device to analyze',
  // Not found, not finished, or under another grant.
  analysis_continuation_not_found: 'the earlier analysis cannot be continued',
  // Too deep, too many runs, or the first run is gone.
  analysis_chain_too_long: 'the analysis reached its limit of continuations, or its first run is gone',
  analysis_chain_budget_exceeded: 'not enough budget is left to continue the analysis',
  // The ticket, the device or a start from a ticket is missing.
  ticket_work_requires_ticket_device: 'the run did not start from a ticket with a device',
  ticket_work_run_active: 'another run for the ticket is already waiting or running',
  // The ticket was deleted, or its link was changed or removed.
  ticket_work_device_changed: 'the ticket is gone or no longer linked to the device',
  // Ended, paused, expired or unreadable, or Wisp is off on this server.
  grant_inactive: 'the Wisp grant cannot be used',
};

const OTHERS = { 'de-DE': deDE, 'es-419': es419, 'fr-FR': frFR, 'fr-CA': frCA, 'it-IT': itIT, 'pt-BR': ptBR, 'tr-TR': trTR };

/** The words each translation needs: off, budget, credits | tools | region. */
const WORDS: Record<keyof typeof OTHERS, { org: RegExp[]; tools: RegExp; region: RegExp }> = {
  'de-DE': { org: [/ausgeschaltet/, /Budget/, /Guthaben/], tools: /Agent.*Analysewerkzeuge/, region: /Server.*Region/ },
  'es-419': { org: [/desactivada/, /presupuesto/, /créditos/], tools: /agente.*herramientas/, region: /servidor.*región/ },
  'fr-FR': { org: [/désactivée/, /budget/, /crédits/], tools: /agent.*outils/, region: /serveur.*région/ },
  'fr-CA': { org: [/désactivée/, /budget/, /crédits/], tools: /agent.*outils/, region: /serveur.*région/ },
  'it-IT': { org: [/disattivata/, /budget/, /crediti/], tools: /agente.*strumenti/, region: /server.*regione/ },
  'pt-BR': { org: [/desativada/, /orçamento/, /créditos/], tools: /agente.*ferramentas/, region: /servidor.*região/ },
  'tr-TR': { org: [/kapalı/, /bütçesi/, /kredileri/], tools: /aracı.*araçları/i, region: /sunucuda.*bölge/ },
};

describe('the reasons why a trigger started no agent run', () => {
  it.each(Object.entries(SAYS_NO_MORE_THAN_THE_SERVER_KNOWS))('%s says only what the server knows', (code, text) => {
    expect(reasons(en)[code as keyof Reasons]).toBe(text);
  });

  it.each(Object.entries(WORDS))('%s names every cause of the three shared codes', (locale, words) => {
    const of = reasons(OTHERS[locale as keyof typeof OTHERS]);
    for (const word of words.org) expect(of.org_budget_exceeded).toMatch(word);
    expect(of.workspace_capability_missing).toMatch(words.tools);
    expect(of.analysis_region_unavailable).toMatch(words.region);
  });

  it.each(Object.entries({ en, ...OTHERS }))('%s names the Off mode as the mode selector does', (_locale, file) => {
    expect(reasons(file).mode_off).toContain(file.aiAgentsPage.modeChoice.off);
  });
});
