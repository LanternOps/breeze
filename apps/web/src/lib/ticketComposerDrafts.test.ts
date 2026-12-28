import { afterEach, describe, expect, it, vi } from 'vitest';

const key = 'breeze.ticketComposerDrafts.v2';
const oldKey = 'breeze.ticketComposerDrafts.v1';
const note = { mode: 'internal' as const, content: 'Investigating', attachmentNames: ['report.txt'] };
const reply = { mode: 'reply' as const, content: 'Following up' };

/** A reload of the page, with the signed-in user the session store reports. */
async function reload(owner: string | null = 'u1') {
  vi.resetModules();
  const drafts = await import('./ticketComposerDrafts');
  if (owner !== undefined) drafts.setTicketComposerDraftOwner(owner);
  return drafts;
}

const stored = (userId: string, drafts: Record<string, unknown>) => JSON.stringify({ userId, drafts });

describe('ticket composer drafts', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    sessionStorage.removeItem(key);
    sessionStorage.removeItem(oldKey);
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

  it("never restores one user's drafts for another, and removes them", async () => {
    sessionStorage.setItem(key, stored('userA', { t1: note }));
    const drafts = await reload('userB');
    expect(drafts.getTicketComposerDraft('t1')).toBeUndefined();
    expect(sessionStorage.getItem(key)).toBeNull();
    // Gone for good: user A signing back in on this tab finds nothing either.
    expect((await reload('userA')).getTicketComposerDraft('t1')).toBeUndefined();
  });

  it('restores the same user\'s drafts after a reload', async () => {
    const drafts = await reload('userA');
    drafts.setTicketComposerDraft('t1', note);
    expect(JSON.parse(sessionStorage.getItem(key)!)).toEqual({ userId: 'userA', drafts: { t1: note } });
    expect((await reload('userA')).getTicketComposerDraft('t1')).toEqual(note);
  });

  it('restores nothing while no user is known, and keeps the stored value for when one is', async () => {
    sessionStorage.setItem(key, stored('userA', { t1: note }));
    vi.resetModules();
    const drafts = await import('./ticketComposerDrafts');
    expect(drafts.getTicketComposerDraft('t1')).toBeUndefined();
    drafts.setTicketComposerDraftOwner(null);
    expect(drafts.getTicketComposerDraft('t1')).toBeUndefined();
    expect((await reload('userA')).getTicketComposerDraft('t1')).toEqual(note);
  });

  it('a change of signed-in user in a live tab empties memory and storage', async () => {
    const drafts = await reload('userA');
    drafts.setTicketComposerDraft('t1', note);
    drafts.setTicketComposerDraftOwner('userB');
    expect(drafts.getTicketComposerDraft('t1')).toBeUndefined();
    expect(sessionStorage.getItem(key)).toBeNull();
    // Telling it the same user again changes nothing.
    drafts.setTicketComposerDraft('t2', reply);
    drafts.setTicketComposerDraftOwner('userB');
    expect(drafts.getTicketComposerDraft('t2')).toEqual(reply);
  });

  it('signing out in a live tab empties memory and storage', async () => {
    const drafts = await reload('userA');
    drafts.setTicketComposerDraft('t1', note);
    drafts.setTicketComposerDraftOwner(null);
    expect(drafts.getTicketComposerDraft('t1')).toBeUndefined();
    expect(sessionStorage.getItem(key)).toBeNull();
  });

  it('ignores and removes the unowned v1 mirror', async () => {
    sessionStorage.setItem(oldKey, JSON.stringify({ t1: note }));
    const drafts = await reload('userA');
    expect(drafts.getTicketComposerDraft('t1')).toBeUndefined();
    expect(sessionStorage.getItem(oldKey)).toBeNull();
  });

  it('removes the mirror on sign-out, even before the first read', async () => {
    sessionStorage.setItem(key, stored('u1', { t1: note }));
    const drafts = await reload();
    drafts.clearTicketComposerDrafts();
    expect(sessionStorage.getItem(key)).toBeNull();
    expect(drafts.getTicketComposerDraft('t1')).toBeUndefined();
  });

  it('reads lazily once and ignores malformed drafts alongside valid ones', async () => {
    const drafts = await reload();
    sessionStorage.setItem(key, stored('u1', {
      t1: note, t2: null, t3: { ...reply, mode: 'note' }, t4: { ...reply, content: 0 },
      t5: { ...note, attachmentNames: [1] }, t6: { ...note, attachmentNames: 'report.txt' },
    }));
    expect(drafts.getTicketComposerDraft('t1')).toEqual(note);
    for (const id of ['t2', 't3', 't4', 't5', 't6']) expect(drafts.getTicketComposerDraft(id)).toBeUndefined();
    sessionStorage.setItem(key, stored('u1', { t1: reply }));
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
