import { afterEach, describe, expect, it, vi } from 'vitest';

const key = 'breeze.ticketComposerDrafts.v1';
const note = { mode: 'internal' as const, content: 'Investigating', attachmentNames: ['report.txt'] };
const reply = { mode: 'reply' as const, content: 'Following up' };

function reload() {
  vi.resetModules();
  return import('./ticketComposerDrafts');
}

describe('ticket composer drafts', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    sessionStorage.removeItem(key);
  });

  it('restores mode, content and attachment names after reload and mirrors deletions', async () => {
    const drafts = await reload();
    drafts.setTicketComposerDraft('t1', note);
    drafts.setTicketComposerDraft('t2', reply);
    const restored = await reload();
    expect(restored.getTicketComposerDraft('t1')).toEqual(note);
    expect(restored.getTicketComposerDraft('t2')).toEqual(reply);
    restored.deleteTicketComposerDraft('t1');
    const remaining = await reload();
    expect(remaining.getTicketComposerDraft('t1')).toBeUndefined();
    expect(remaining.getTicketComposerDraft('t2')).toEqual(reply);
  });

  it('removes the mirror on sign-out, even before the first read', async () => {
    sessionStorage.setItem(key, JSON.stringify({ t1: note }));
    const drafts = await reload();
    drafts.clearTicketComposerDrafts();
    expect(sessionStorage.getItem(key)).toBeNull();
    expect(drafts.getTicketComposerDraft('t1')).toBeUndefined();
  });

  it('reads lazily once and ignores malformed drafts alongside valid ones', async () => {
    const drafts = await reload();
    sessionStorage.setItem(key, JSON.stringify({
      t1: note, t2: null, t3: { ...reply, mode: 'note' }, t4: { ...reply, content: 0 },
      t5: { ...note, attachmentNames: [1] }, t6: { ...note, attachmentNames: 'report.txt' },
    }));
    expect(drafts.getTicketComposerDraft('t1')).toEqual(note);
    for (const id of ['t2', 't3', 't4', 't5', 't6']) expect(drafts.getTicketComposerDraft(id)).toBeUndefined();
    sessionStorage.setItem(key, JSON.stringify({ t1: reply }));
    expect(drafts.getTicketComposerDraft('t1')).toEqual(note);
  });

  it('replaces corrupt JSON on the next write', async () => {
    sessionStorage.setItem(key, '{');
    const drafts = await reload();
    drafts.setTicketComposerDraft('t1', reply);
    expect((await reload()).getTicketComposerDraft('t1')).toEqual(reply);
  });

  it('keeps drafts working in memory when storage throws', async () => {
    const blocked = () => { throw new Error('Storage disabled'); };
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(blocked);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked);
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(blocked);
    const drafts = await reload();
    drafts.setTicketComposerDraft('t1', note);
    expect(drafts.getTicketComposerDraft('t1')).toEqual(note);
    drafts.clearTicketComposerDrafts();
    expect(drafts.getTicketComposerDraft('t1')).toBeUndefined();
  });
});
