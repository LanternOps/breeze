import { describe, expect, it } from 'vitest';
import type { WispMention } from '@breeze/shared';
import { mentionIndex } from '../ai/mentionIndex';
import { nextMoves } from './nextMoves';

const m = (name: string, kind: WispMention['kind'] = 'device'): WispMention => ({ name, kind, id: name, href: `/x/${name}`, label: name, status: null });
const index = mentionIndex([m('NW-FS-01'), m('HL-DC-01'), m('NW-XRAY-WS'), m('T-2026-0004', 'ticket'), m('Harbor Legal', 'organization')]);

describe('nextMoves', () => {
  it('takes up an offer that ends the reply', () => {
    expect(nextMoves('The backup failed twice.\n\nWant me to look into it?', mentionIndex([]))).toEqual([{ kind: 'accept' }]);
    expect(nextMoves('It is full. Should I check what is using the space?', mentionIndex([]))).toEqual([{ kind: 'accept' }]);
  });

  it('takes up an offer with a short note after it', () => {
    expect(nextMoves('Done.\n\nWant me to check for open files? It needs your approval.', mentionIndex([]))).toEqual([{ kind: 'accept' }]);
    expect(nextMoves("Want me to run a scan? It's read-only.", mentionIndex([]))).toEqual([{ kind: 'accept' }]);
  });

  it('does not say yes to a question that needs an answer', () => {
    expect(nextMoves('Two laptops match. Which one do you mean?', mentionIndex([]))).toEqual([]);
    expect(nextMoves('Want me to post that as a reply, or look at the processes first?', mentionIndex([]))).toEqual([]);
  });

  it('ignores an offer in the middle of the reply', () => {
    expect(nextMoves('Want me to look? I already did, and it is fine.', mentionIndex([]))).toEqual([]);
  });

  it('offers the devices and tickets the reply names, leaving out the one the offer is about', () => {
    expect(nextMoves('NW-FS-01 is full and T-2026-0004 is unassigned. HL-DC-01 failed.\n\nWant me to look at HL-DC-01?', index))
      .toEqual([{ kind: 'accept' }, { kind: 'about', name: 'NW-FS-01' }, { kind: 'about', name: 'T-2026-0004' }]);
  });

  it('offers nothing when the reply is about one thing already: more on it is what the offer is for', () => {
    expect(nextMoves('NW-FS-01 is full.', index)).toEqual([]);
  });

  it('never offers a customer as a thing to open up', () => {
    expect(nextMoves('Harbor Legal has two problems: NW-FS-01 and HL-DC-01.', index))
      .toEqual([{ kind: 'about', name: 'NW-FS-01' }, { kind: 'about', name: 'HL-DC-01' }]);
  });
});
