/**
 * Version stamp for the ticket triage prompt.
 *
 * The version is pinned on each AI reply intent (W06 `promptVersion`) and on
 * `ai_agent_runs.prompt_version`, so any change to the triage prompt text
 * (system or task prompt in `runnerPrompt.ts`) MUST bump
 * `TICKET_TRIAGE_PROMPT_VERSION` and update `TICKET_TRIAGE_PROMPT_SHA256`.
 * `ticketTriagePromptVersion.contract.test.ts` enforces this.
 */
export const TICKET_TRIAGE_PROMPT_VERSION = 'triage-2';

export const TICKET_TRIAGE_PROMPT_SHA256 = '2de4605dfefe795bef946c711df6eb04104199a6a22124c76e03c9f7d9e1c8c3';
