/**
 * Version stamp for the ticket triage prompt.
 *
 * The version is pinned on each AI reply intent (W06 `promptVersion`) and on
 * `ai_agent_runs.prompt_version`, so any change to the triage prompt text
 * (system or task prompt in `runnerPrompt.ts`) MUST bump
 * `TICKET_TRIAGE_PROMPT_VERSION` and update `TICKET_TRIAGE_PROMPT_SHA256`.
 * `ticketTriagePromptVersion.contract.test.ts` enforces this.
 */
export const TICKET_TRIAGE_PROMPT_VERSION = 'triage-1';

export const TICKET_TRIAGE_PROMPT_SHA256 = '724337bba27810efa0ecd530110943bae31f37d5de302db9cc7249b6eebac700';
