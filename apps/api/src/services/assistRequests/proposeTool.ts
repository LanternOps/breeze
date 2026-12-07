import { randomUUID } from 'node:crypto';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { assistRequestCreateSchema } from '@breeze/shared';
import type { AssistRequestProposalEvent } from '@breeze/shared/types/ai';
import { z } from 'zod';
import { captureException } from '../sentry';

const MAX_PROPOSAL_SUMMARY = 2_000;
const createFields = assistRequestCreateSchema.shape;
const proposalSchema = z.object({
  subject: createFields.subject.unwrap(),
  summary: z.string().trim().min(1).max(MAX_PROPOSAL_SUMMARY).pipe(createFields.text.max(MAX_PROPOSAL_SUMMARY)),
  wantsPerson: createFields.wantsPerson.removeDefault().optional(),
});

const HOUR_MS = 60 * 60 * 1000;
const sessionWindows = new Map<string, { times: number[]; expiry: NodeJS.Timeout }>();

function reserveHourlyProposal(sessionId: string): boolean {
  const now = Date.now();
  let window = sessionWindows.get(sessionId);
  if (!window) {
    const expiry = setTimeout(() => sessionWindows.delete(sessionId), HOUR_MS).unref();
    window = { times: [], expiry };
    sessionWindows.set(sessionId, window);
  }
  window.times = window.times.filter(time => time > now - HOUR_MS);
  if (window.times.length >= 10) return false;
  window.times.push(now);
  window.expiry.refresh();
  return true;
}

function toolError(text: string) {
  return { isError: true, content: [{ type: 'text' as const, text }] };
}

/** The session's helper MCP server and its proposal allowance are built once per turn. */
export function createProposeRequestTool(
  sessionId: string,
  isOffered: () => boolean | Promise<boolean>,
  publish: (event: AssistRequestProposalEvent) => void,
) {
  let shown = 0;
  return tool('propose_request',
    'Show a support request for the person to review and send.',
    proposalSchema.shape,
    async input => {
      try {
        if (!(await isOffered())) return toolError('Requests are unavailable for this session.');
      } catch (error) {
        captureException(error, undefined, { service: 'helperRequestProposal' });
        return toolError('Request availability could not be verified. Try again later.');
      }
      const parsed = proposalSchema.safeParse(input);
      if (!parsed.success) {
        return toolError(parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('\n'));
      }
      if (shown >= 3) return toolError('The three proposals for this turn have been shown.');
      if (!reserveHourlyProposal(sessionId)) return toolError('The ten proposals for this session in the last hour have been shown.');
      shown++;
      const { subject, summary, wantsPerson = false } = parsed.data;
      publish({ type: 'request_proposal', proposalId: randomUUID(), subject, summary, wantsPerson });
      return { content: [{ type: 'text', text: 'Shown to the person. It is not sent until they press Send. Do not say it was sent.' }] };
    },
    { annotations: { readOnlyHint: true } },
  );
}
