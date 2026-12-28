import { randomUUID } from 'node:crypto';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { assistRequestCreateSchema } from '@breeze/shared';
import type { AssistRequestProposalEvent } from '@breeze/shared/types/ai';
import { z } from 'zod';
import { Semaphore } from '../../utils/semaphore';
import { captureException } from '../sentry';

const MAX_PROPOSAL_SUMMARY = 2_000;
function stripProposalControls(text: string): string {
  return text.replace(/[\u202a-\u202e\u2066-\u2069\u200b\u2060\ufeff]/g, '').trim();
}

const createFields = assistRequestCreateSchema.shape;
const proposalSchema = z.object({
  subject: createFields.subject.unwrap().overwrite(stripProposalControls).min(1),
  summary: z.string().trim().min(1).max(MAX_PROPOSAL_SUMMARY).pipe(createFields.text.max(MAX_PROPOSAL_SUMMARY).overwrite(stripProposalControls).min(1)),
  wantsPerson: createFields.wantsPerson.removeDefault().optional(),
});

/** Each API process admits ten proposals per chat session in a rolling hour. */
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

/** A helper MCP server may show three proposals in its assistant turn. */
export function createProposeRequestTool(
  sessionId: string,
  isOffered: () => boolean | Promise<boolean>,
  publish: (event: AssistRequestProposalEvent) => void,
  hasHelperSubscriber: () => boolean,
) {
  let shown = 0;
  const admission = new Semaphore(1);
  return tool('propose_request',
    'Show a support request for the person to review and send.',
    proposalSchema.shape,
    async input => {
      const parsed = proposalSchema.safeParse(input);
      if (!parsed.success) {
        return toolError(parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('\n'));
      }
      return admission.run(async () => {
        if (shown >= 3) return toolError('The three proposals for this turn have been shown.');
        try {
          if (!(await isOffered())) return toolError('Requests are unavailable for this session.');
        } catch (error) {
          captureException(error, undefined, { service: 'helperRequestProposal' });
          return toolError('Request availability could not be verified. Try again later.');
        }
        if (!hasHelperSubscriber()) return toolError("The person's Assist window is not connected. Do not say a request was shown.");
        if (!reserveHourlyProposal(sessionId)) return toolError('The ten proposals for this session in the last hour have been shown.');
        shown++;
        const { subject, summary, wantsPerson = false } = parsed.data;
        publish({ type: 'request_proposal', proposalId: randomUUID(), subject, summary, wantsPerson });
        return { content: [{ type: 'text' as const, text: 'Shown to the person. It is not sent until they press Send. Do not say it was sent.' }] };
      });
    },
    { annotations: { readOnlyHint: true } },
  );
}
