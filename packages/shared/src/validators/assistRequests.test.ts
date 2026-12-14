import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { agentSupportsAssistStart, assistReplySchema, assistRequestCreateSchema, assistRequestStartSchema } from '../index';

const clientNonce = '9da20723-60bc-4b02-a6e2-c2c7aaaa23d3';
const form = { entryPoint: 'form', text: '  Printer offline  ', clientNonce };

describe('assistRequestCreateSchema', () => {
  it('derives ownership exclusively from the caller and defaults form flags', () => {
    expect(assistRequestCreateSchema.parse({
      ...form, ownerKey: 'someone', deviceId: 'another', orgId: 'elsewhere',
      agentId: 'agent', principalKey: 'other', attachmentIds: [clientNonce],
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

describe('technician request starts', () => {
  const input = { recipientRef: 'r', message: 'Help', clientNonce };

  it('cleans technician subjects into a single line', () => {
    expect(assistRequestStartSchema.parse({ ...input, subject: '  Print\n\tjob\u202e\tstuck  ' }).subject)
      .toBe('Print job stuck');
  });

  it('limits the cleaned technician subject to 120 characters', () => {
    const visible = 's'.repeat(120);
    const subject = '\u202e\n' + visible + '\n\u202e';
    expect(assistRequestStartSchema.parse({ ...input, subject }).subject).toBe(visible);
    expect(assistRequestStartSchema.safeParse({ ...input, subject: visible + 'x' + '\u202e' }).success).toBe(false);
    expect(assistRequestStartSchema.safeParse({ ...input, subject: '\u202e'.repeat(481) }).success).toBe(false);
  });

  it('start schema keeps the request limits', () => {
    const start = { recipientRef: 'r'.repeat(512), subject: 's'.repeat(120), message: 'm'.repeat(10_000), clientNonce };
    expect(assistRequestStartSchema.parse(start)).toEqual(start);
    expect(assistRequestStartSchema.safeParse({ ...start, recipientRef: 'r', subject: '', message: 'm' }).success).toBe(true);
    for (const fields of [
      { message: 'm'.repeat(10_001) }, { message: '' }, { message: ' \x01 ' }, { subject: 's'.repeat(121) },
      { recipientRef: '' }, { recipientRef: 'r'.repeat(513) }, { clientNonce: 'invalid' },
    ]) {
      expect(assistRequestStartSchema.safeParse({ ...start, ...fields }).success).toBe(false);
    }
    expect(assistRequestCreateSchema.safeParse({ ...form, entryPoint: 'technician' }).success).toBe(false);
  });

  it('requires an agent version that supports Requests', () => {
    for (const version of [null, undefined, 'dev', '0.131.9']) {
      expect(agentSupportsAssistStart(version)).toBe(false);
    }
    expect(agentSupportsAssistStart('0.132.0')).toBe(true);
    expect(agentSupportsAssistStart('0.133.0')).toBe(true);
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
      clientNonce, body: 'a'.repeat(10_000), attachmentIds: Array.from({ length: 5 }, () => randomUUID()),
    }).success).toBe(true);
  });

  it.each([
    { body: 'x'.repeat(10_001) }, { attachmentIds: Array.from({ length: 6 }, () => randomUUID()) },
    { attachmentIds: [clientNonce, clientNonce] }, { attachmentIds: [clientNonce, clientNonce.toUpperCase()] },
    { clientNonce: undefined }, { clientNonce: 'x' }, { attachmentIds: ['x'] },
  ])('enforces reply bounds and identifiers (case %#)', (fields) => {
    expect(assistReplySchema.safeParse({ clientNonce, body: 'Hello', ...fields }).success).toBe(false);
  });
});

describe('Assist request text validation', () => {
  it.each(['text', 'subject', 'contactHint'] as const)('refuses NUL in %s on create', (field) => {
    expect(assistRequestCreateSchema.safeParse({ ...form, entryPoint: 'chat', [field]: 'A\0B' }).success).toBe(false);
  });

  it('refuses NUL in the reply body even alongside an attachment', () => {
    expect(assistReplySchema.safeParse({ clientNonce, body: 'A\0B', attachmentIds: [clientNonce] }).success).toBe(false);
  });

  it('strips nonprinting C0 controls and preserves tabs and line breaks in user text', () => {
    const raw = 'A\x01\x08B\tC\nD\rE\x0b\x0c\x0e\x1fF';
    const clean = 'AB\tC\nD\rEF';
    const result = assistRequestCreateSchema.parse({
      ...form, entryPoint: 'chat', text: raw, contactHint: raw,
    });
    expect(result).toMatchObject({ text: clean, contactHint: clean });
    expect(assistReplySchema.parse({ clientNonce, body: raw }).body).toBe(clean);
  });

  it('stores an explicit subject on one line and preserves its ordinary spaces', () => {
    const subject = ' \tA\tB\rC\nD\u2028E\u2029F\t\r\n\u2028\u2029G  H\x07I\n ';
    expect(assistRequestCreateSchema.parse({ ...form, entryPoint: 'chat', subject }).subject)
      .toBe('A B C D E F G  HI');
  });

  it('keeps visible text in the explicit ticket subject', () => {
    const chat = { ...form, entryPoint: 'chat', subject: '\u2067 אב \u2069\u202e' };
    expect(assistRequestCreateSchema.parse(chat).subject).toBe('אב');
    expect(assistRequestCreateSchema.safeParse({ ...chat, subject: '\u202e' }).success).toBe(false);
  });

  it('requires nonempty sanitized request text, explicit subject and text-only reply', () => {
    expect(assistRequestCreateSchema.safeParse({ ...form, text: '\x1f' }).success).toBe(false);
    expect(assistRequestCreateSchema.safeParse({ ...form, entryPoint: 'chat', subject: '\x1f' }).success).toBe(false);
    expect(assistReplySchema.safeParse({ clientNonce, body: '\x1f' }).success).toBe(false);
  });
});
