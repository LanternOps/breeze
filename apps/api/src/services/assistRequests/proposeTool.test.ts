import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { streamSSE } from 'hono/streaming';
import { describe, expect, it, vi } from 'vitest';
import { assistRequestCreateSchema } from '@breeze/shared';
import type { AssistRequestProposalEvent } from '@breeze/shared/types/ai';

const dbWrite = vi.hoisted(() => vi.fn((_statement: unknown) => {
  throw new Error('Proposal display must stay in the chat stream');
}));
vi.mock('../../db', () => ({ db: { insert: dbWrite, execute: dbWrite, update: dbWrite, delete: dbWrite } }));

const input = { subject: 'Printer offline', summary: 'Restarted the printer.' };
const shown = 'Shown to the person. It is not sent until they press Send. Do not say it was sent.';
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function turn(
  sessionId: string = randomUUID(),
  offered: () => boolean | Promise<boolean> = () => true,
  hasHelperSubscriber = () => true,
) {
  const { createProposeRequestTool } = await import('./proposeTool');
  const publish = vi.fn((_event: AssistRequestProposalEvent) => {});
  const tool = createProposeRequestTool(sessionId, offered, publish, hasHelperSubscriber);
  return { call: (args: typeof input & { wantsPerson?: boolean }) => tool.handler({ ...args, wantsPerson: args.wantsPerson }, {}), publish };
}

describe('propose_request', () => {
  it('propose_request writes no ticket and no request row', async () => {
    const { call, publish } = await turn();
    const result = await call(input);
    expect(result).toMatchObject({ content: [{ type: 'text', text: shown }] });
    expect(result.isError).not.toBe(true);
    expect(publish).toHaveBeenCalledOnce();
    expect(dbWrite).not.toHaveBeenCalled();
  });

  it('emits the exact request_proposal payload on the helper SSE stream', async () => {
    const { call, publish } = await turn();
    await call({ ...input, wantsPerson: true });
    const event = publish.mock.calls[0]![0];
    expect(event).toEqual({ type: 'request_proposal', proposalId: expect.stringMatching(uuidV4), ...input, wantsPerson: true });
    const app = new Hono();
    app.get('/', c => streamSSE(c, async stream => {
      await stream.writeSSE({ event: event.type, data: JSON.stringify(event) });
    }));
    const response = await app.request('/');
    expect(await response.text()).toBe(
      `event: request_proposal\ndata: {"type":"request_proposal","proposalId":"${event.proposalId}","subject":"Printer offline","summary":"Restarted the printer.","wantsPerson":true}\n\n`,
    );
    await call(input);
    expect(publish.mock.calls[1]![0].proposalId).not.toBe(event.proposalId);
  });

  it('uses chat-entry normalization and defaults wantsPerson to false', async () => {
    const { call, publish } = await turn();
    await call({ subject: '  Printer\u202e\nissue ', summary: '\tA\x07B\nNext line  ' });
    const proposal = publish.mock.calls[0]![0];
    expect(proposal).toMatchObject({ subject: 'Printer issue', summary: 'AB\nNext line', wantsPerson: false });
    const create = assistRequestCreateSchema.parse({
      entryPoint: 'chat', subject: proposal.subject, text: proposal.summary,
      wantsPerson: proposal.wantsPerson, sessionId: randomUUID(), clientNonce: randomUUID(),
    });
    expect(create.subject).toBe(proposal.subject);
    expect(create.text).toBe(proposal.summary);
  });

  it('normalizes maximum-length proposal fields for display and unchanged chat submission', async () => {
    const strip = '\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069\u200b\u2060\ufeff';
    const keep = '\u200c\u200d\u200e\u200f';
    const prefix = `A${strip}\r\nB${keep}`;
    const subject = prefix.padEnd(120, 's');
    const summary = prefix.padEnd(2000, 't');
    const { call, publish } = await turn();
    expect((await call({ subject, summary })).isError).not.toBe(true);
    const event = publish.mock.calls[0]![0];
    expect(event.subject).toBe(`A B${keep}${'s'.repeat(120 - prefix.length)}`);
    expect(event.summary).toBe(`A\r\nB${keep}${'t'.repeat(2000 - prefix.length)}`);
    const create = assistRequestCreateSchema.parse({
      entryPoint: 'chat', subject: event.subject, text: event.summary,
      wantsPerson: event.wantsPerson, sessionId: randomUUID(), clientNonce: randomUUID(),
    });
    expect(create.subject).toBe(event.subject);
    expect(create.text).toBe(event.summary);
  });

  it('advertises both field limits to the model', async () => {
    const { createProposeRequestTool } = await import('./proposeTool');
    const tool = createProposeRequestTool(randomUUID(), () => false, () => {}, () => false);
    for (const io of ['input', 'output'] as const) {
      expect(z.toJSONSchema(z.object(tool.inputSchema), { io })).toMatchObject({
        properties: {
          subject: { minLength: 1, maxLength: 120 },
          summary: { minLength: 1, maxLength: 2000 },
        },
        required: ['subject', 'summary'],
      });
    }
  });

  it('accepts subject and summary at their limits', async () => {
    const { call, publish } = await turn();
    const atLimit = { subject: 's'.repeat(120), summary: 't'.repeat(2000) };
    expect((await call(atLimit)).isError).not.toBe(true);
    expect(publish.mock.calls[0]![0]).toMatchObject(atLimit);
  });

  it.each([
    ['subject', 's'.repeat(121)], ['summary', 't'.repeat(2001)],
    ['subject', '\u202e'], ['summary', ' \x01 '], ['subject', 'a\0b'], ['summary', 'a\0b'],
  ])('identifies an invalid %s for correction before display', async (field, value) => {
    const { call, publish } = await turn();
    const result = await call({ ...input, [field]: value });
    expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringContaining(field) }] });
    expect(publish).not.toHaveBeenCalled();
  });

  it('validates proposal fields before checking availability', async () => {
    const offered = vi.fn(() => true);
    const { call, publish } = await turn(randomUUID(), offered);
    for (const field of ['subject', 'summary']) {
      const result = await call({ ...input, [field]: '\u200b\u2060\ufeff' });
      expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining(field) }] });
    }
    expect(offered).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('checks the per-turn limit before checking availability', async () => {
    const offered = vi.fn(() => true);
    const { call, publish } = await turn(randomUUID(), offered);
    for (let i = 0; i < 3; i++) await call(input);
    offered.mockClear();
    expect((await call(input)).isError).toBe(true);
    expect(offered).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledTimes(3);
  });

  it('reserves a session slot only for a proposal with a live Assist subscriber', async () => {
    const session = randomUUID();
    let connected = true;
    const offered = vi.fn(async () => true).mockImplementationOnce(async () => {
      connected = false;
      return true;
    });
    const first = await turn(session, offered, () => connected);
    expect(await first.call(input)).toMatchObject({
      isError: true, content: [{ text: "The person's Assist window is not connected. Do not say a request was shown." }],
    });
    expect(first.publish).not.toHaveBeenCalled();

    connected = true;
    for (let i = 0; i < 4; i++) {
      const next = i === 0 ? first : await turn(session);
      const remaining = i === 3 ? 1 : 3;
      for (let j = 0; j < remaining; j++) expect((await next.call(input)).isError).not.toBe(true);
      expect(next.publish).toHaveBeenCalledTimes(remaining);
    }
    expect((await (await turn(session)).call(input)).isError).toBe(true);
  });

  it('checks availability for each call', async () => {
    let offered = true;
    const { call, publish } = await turn(randomUUID(), () => offered);
    offered = false;
    expect((await call(input)).isError).toBe(true);
    expect(publish).not.toHaveBeenCalled();
  });

  it('requires an available request surface when the policy read fails', async () => {
    const { call, publish } = await turn(randomUUID(), async () => { throw new Error('policy lookup failed'); });
    expect((await call(input)).isError).toBe(true);
    expect(publish).not.toHaveBeenCalled();
  });

  it('displays at most three proposals per turn, including concurrent calls', async () => {
    const session = randomUUID();
    const offered = vi.fn(async () => true);
    const first = await turn(session, offered);
    await first.call({ ...input, subject: '' });
    const results = await Promise.all(Array.from({ length: 4 }, () => first.call(input)));
    expect(results.map(result => result.isError === true)).toEqual([false, false, false, true]);
    expect(first.publish).toHaveBeenCalledTimes(3);
    expect(offered).toHaveBeenCalledTimes(3);
    expect((await (await turn(session)).call(input)).isError).not.toBe(true);
  });

  it('allows ten proposals per chat session in a rolling hour per API process', async () => {
    vi.useFakeTimers();
    try {
      const session = randomUUID();
      const first = await turn(session);
      await first.call(input);
      vi.advanceTimersByTime(15 * 60_000);
      for (let i = 0; i < 3; i++) {
        const next = await turn(session);
        await Promise.all(Array.from({ length: 3 }, () => next.call(input)));
        expect(next.publish).toHaveBeenCalledTimes(3);
      }
      const next = await turn(session);
      vi.advanceTimersByTime(45 * 60_000 - 1);
      expect((await next.call(input)).isError).toBe(true);
      expect(next.publish).not.toHaveBeenCalled();
      expect((await (await turn()).call(input)).isError).not.toBe(true);
      vi.advanceTimersByTime(1);
      expect((await next.call(input)).isError).not.toBe(true);
      expect((await next.call(input)).isError).toBe(true);
      expect(next.publish).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});
