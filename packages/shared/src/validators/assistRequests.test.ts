import { describe, expect, it } from 'vitest';
import { assistReplySchema, assistRequestCreateSchema } from '../index';

const clientNonce = '9da20723-60bc-4b02-a6e2-c2c7aaaa23d3';
const form = { entryPoint: 'form', text: '  Printer offline  ', clientNonce };

describe('assistRequestCreateSchema', () => {
  it('derives ownership exclusively from the caller and defaults form flags', () => {
    expect(assistRequestCreateSchema.parse({
      ...form, ownerKey: 'someone', deviceId: 'another', orgId: 'elsewhere',
      agentId: 'agent', principalKey: 'other',
    })).toEqual({ entryPoint: 'form', text: 'Printer offline', clientNonce, wantsPerson: false, blocking: false });
  });

  it('accepts a chat summary and session with the documented limits', () => {
    const chat = {
      entryPoint: 'chat', clientNonce, sessionId: clientNonce, text: 'x'.repeat(10_000),
      subject: 'y'.repeat(120), contactHint: 'z'.repeat(200), wantsPerson: true, blocking: true,
    };
    expect(assistRequestCreateSchema.parse(chat)).toEqual(chat);
  });

  it.each([
    { text: '  ' }, { text: 'x'.repeat(10_001) }, { contactHint: 'x'.repeat(201) },
    { entryPoint: 'chat', subject: 'x'.repeat(121) }, { entryPoint: 'chat', subject: ' ' },
    { entryPoint: 'chat', sessionId: 'x' }, { entryPoint: 'email' }, { blocking: 'true' },
    { clientNonce: undefined }, { clientNonce: 'x' }, { subject: 'chat only' }, { sessionId: clientNonce },
  ])('rejects invalid form or chat fields (case %#)', (fields) => {
    expect(assistRequestCreateSchema.safeParse({ ...form, ...fields }).success).toBe(false);
  });
});

describe('assistReplySchema', () => {
  it('requires text or at least one attachment', () => {
    expect(assistReplySchema.safeParse({ clientNonce }).success).toBe(false);
    expect(assistReplySchema.safeParse({ clientNonce, body: '  ', attachmentIds: [] }).success).toBe(false);
    expect(assistReplySchema.parse({ clientNonce, attachmentIds: [clientNonce] }))
      .toEqual({ clientNonce, body: '', attachmentIds: [clientNonce] });
  });

  it('trims the body and accepts only reply fields', () => {
    expect(assistReplySchema.parse({
      clientNonce, body: '  Thanks  ', ownerKey: 'other', deviceId: 'other', orgId: 'other',
      agentId: 'other', principalKey: 'other',
    })).toEqual({ clientNonce, body: 'Thanks', attachmentIds: [] });
  });

  it('accepts the maximum body length and attachment count', () => {
    expect(assistReplySchema.safeParse({
      clientNonce, body: 'a'.repeat(10_000), attachmentIds: Array(5).fill(clientNonce),
    }).success).toBe(true);
  });

  it.each([
    { body: 'x'.repeat(10_001) }, { attachmentIds: Array(6).fill(clientNonce) },
    { clientNonce: undefined }, { clientNonce: 'x' }, { attachmentIds: ['x'] },
  ])('enforces reply bounds and identifiers (case %#)', (fields) => {
    expect(assistReplySchema.safeParse({ clientNonce, body: 'Hello', ...fields }).success).toBe(false);
  });
});
