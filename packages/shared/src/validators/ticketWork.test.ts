import { describe, expect, it } from 'vitest';
import { AI_NOTE_PURPOSES, TICKET_WORK_FINDING_BASES } from '../types/ticketWork';
import { ticketWorkFindingsSchema, ticketWorkGoalSchema } from './ticketWork';

const ok = {
  summary: 'Spooler service stopped twice today.',
  checked: ['service state'],
  findings: [{ claim: 'Spooler is stopped', basis: 'observed', evidenceTool: 'get_device_health' }],
};

describe('ticketWorkFindingsSchema (#4176 W04)', () => {
  it('accepts a well-formed submission', () => expect(ticketWorkFindingsSchema.parse(ok)).toEqual(ok));

  it('accepts an optional proposedNext and empty lists', () => {
    const v = { summary: 's', checked: [], findings: [], proposedNext: 'Restart the spooler.' };
    expect(ticketWorkFindingsSchema.parse(v)).toEqual(v);
  });

  it.each([
    ['empty summary', { ...ok, summary: '' }],
    ['whitespace-only summary', { ...ok, summary: '   ' }],
    ['control-only summary', { ...ok, summary: '‮\u0000' }],
    ['summary over 1000', { ...ok, summary: 'x'.repeat(1001) }],
    ['11 findings', { ...ok, findings: Array.from({ length: 11 }, () => ok.findings[0]) }],
    ['claim over 300', { ...ok, findings: [{ claim: 'x'.repeat(301), basis: 'observed' }] }],
    ['unknown basis', { ...ok, findings: [{ claim: 'c', basis: 'certain' }] }],
    ['evidenceTool over 64', { ...ok, findings: [{ claim: 'c', basis: 'observed', evidenceTool: 'x'.repeat(65) }] }],
    ['unknown key', { ...ok, recipient: 'a@b.example' }],
    ['unknown key on a finding', { ...ok, findings: [{ claim: 'c', basis: 'observed', isPublic: true }] }],
    ['11 checked items', { ...ok, checked: Array.from({ length: 11 }, () => 'x') }],
    ['checked item over 200', { ...ok, checked: ['x'.repeat(201)] }],
    ['proposedNext over 500', { ...ok, proposedNext: 'x'.repeat(501) }],
    ['empty proposedNext', { ...ok, proposedNext: '' }],
  ])('rejects %s', (_n, bad) => expect(ticketWorkFindingsSchema.safeParse(bad).success).toBe(false));

  it('strips control and bidi codepoints from model text', () => {
    const v = ticketWorkFindingsSchema.parse({ ...ok, summary: 'ab‮cd\u0007' });
    expect(v.summary).toBe('abcd');
  });
});

describe('ticketWorkGoalSchema', () => {
  it('goal is 5..500 after trim', () => {
    expect(ticketWorkGoalSchema.safeParse('  abcd ').success).toBe(false);
    expect(ticketWorkGoalSchema.safeParse('x'.repeat(501)).success).toBe(false);
    expect(ticketWorkGoalSchema.parse('  Print spooler keeps stopping  ')).toBe('Print spooler keeps stopping');
  });
});

describe('ticket work constants', () => {
  it('note purposes and finding bases', () => {
    expect([...AI_NOTE_PURPOSES]).toEqual(['triage', 'findings', 'result', 'reply']);
    expect([...TICKET_WORK_FINDING_BASES]).toEqual(['observed', 'inferred']);
  });
});
