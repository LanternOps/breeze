/**
 * Version stamp for the ticket triage prompt.
 *
 * The version is pinned on each AI reply intent (W06 `promptVersion`) and on
 * `ai_agent_runs.prompt_version`, so any change to the triage prompt text
 * (system or task prompt in `runnerPrompt.ts`) MUST bump
 * `TICKET_TRIAGE_PROMPT_VERSION` and update `TICKET_TRIAGE_PROMPT_SHA256`.
 * `ticketTriagePromptVersion.contract.test.ts` enforces this.
 */
export const TICKET_TRIAGE_PROMPT_VERSION = 'triage-3';

export const TICKET_TRIAGE_PROMPT_SHA256 = 'd4bb400627bd5f217b32570ded9b361357a9eb7cac9b429cb7a6ea644bfce519';
