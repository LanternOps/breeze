import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  store: new Map<string, string>(),
  failRead: false,
  failWrite: false,
  writes: 0,
  gate: null as Promise<void> | null,
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async (k: string) => {
      if (h.failRead) throw new Error('unreadable');
      return h.store.get(k) ?? null;
    },
    setItem: async (k: string, v: string) => {
      if (h.failWrite) throw new Error('full');
      h.writes += 1;
      if (h.gate) await h.gate;
      h.store.set(k, v);
    },
    removeItem: async (k: string) => { h.store.delete(k); },
  },
}));
vi.mock('../../lib/errorReporting', () => ({ safeReportInternalError: vi.fn() }));

type Drafts = typeof import('./ticketDrafts');
/** A new module instance is a new app launch. */
async function launch(): Promise<Drafts> {
  vi.resetModules();
  return import('./ticketDrafts');
}

const reply = { text: 'Half a reply', mode: 'reply' as const, resolutionNote: '' };
const form = {
  orgId: 'o1', orgName: 'Example Org', contactId: null, subject: 'Printer', description: '',
  priority: 'high' as const, assigneeId: 'u1', maybeSaved: false,
};

beforeEach(() => {
  h.store.clear();
  h.failRead = h.failWrite = false;
  h.writes = 0;
  h.gate = null;
});

describe('after a sign-out', () => {
  it('a form that is still open cannot put its text back', async () => {
    const { clearTicketDrafts, loadTicketDraft, saveTicketDraft } = await launch();
    await loadTicketDraft('u1', 'k1');
    await clearTicketDrafts();
    await saveTicketDraft('u1', 'k1', { text: 'late', mode: 'internal', resolutionNote: '' });
    expect(await loadTicketDraft('u1', 'k1')).toBeNull();
    await saveTicketDraft('u1', 'k1', { text: 'signed in again', mode: 'internal', resolutionNote: '' });
    expect(await loadTicketDraft('u1', 'k1')).toMatchObject({ text: 'signed in again' });
  });
});

describe('ticket drafts', () => {
  it('keeps one draft per ticket, with its mode, across a launch', async () => {
    const d = await launch();
    await d.saveTicketDraft('u1', 't1', reply);
    await d.saveTicketDraft('u1', 't2', { text: 'private', mode: 'internal', resolutionNote: 'fixed' });
    const again = await launch();
    expect(await again.loadTicketDraft('u1', 't1')).toEqual(reply);
    expect(await again.loadTicketDraft('u1', 't2')).toEqual({ text: 'private', mode: 'internal', resolutionNote: 'fixed' });
    expect(await again.loadTicketDraft('u1', 't3')).toBeNull();
  });

  it('never shows one account the drafts of another, and removes them', async () => {
    const d = await launch();
    await d.saveTicketDraft('u1', 't1', reply);
    expect(await d.loadTicketDraft('u2', 't1')).toBeNull();
    expect(h.store.has(d.TICKET_DRAFTS_KEY)).toBe(false);
    expect(await (await launch()).loadTicketDraft('u1', 't1')).toBeNull();
  });

  it('removes a draft that was emptied', async () => {
    const d = await launch();
    await d.saveTicketDraft('u1', 't1', reply);
    await d.saveTicketDraft('u1', 't1', { ...reply, text: '  ' });
    expect(h.store.has(d.TICKET_DRAFTS_KEY)).toBe(false);
  });

  it('clears everything at sign-out, and a save asked for before it cannot land after it', async () => {
    const d = await launch();
    await d.saveTicketDraft('u1', 't1', reply);
    await d.saveNewTicketDraft('u1', form);
    const late = d.saveTicketDraft('u1', 't1', { ...reply, text: 'last key' });
    await d.clearTicketDrafts();
    await late;
    expect(h.store.has(d.TICKET_DRAFTS_KEY)).toBe(false);
    expect(await d.loadTicketDraft('u1', 't1')).toBeNull();
  });

  it('clears also while a write is under way', async () => {
    const d = await launch();
    let release!: () => void;
    h.gate = new Promise((r) => { release = r; });
    const save = d.saveTicketDraft('u1', 't1', reply);
    await vi.waitFor(() => expect(h.writes).toBe(1));
    const clear = d.clearTicketDrafts();
    release();
    await Promise.all([save, clear]);
    expect(h.store.has(d.TICKET_DRAFTS_KEY)).toBe(false);
  });

  it('removes only what was sent, also when the screen is gone', async () => {
    const d = await launch();
    await d.saveTicketDraft('u1', 't1', { ...reply, text: 'Half a reply and more', resolutionNote: 'note' });
    await d.settleSentComment('u1', 't1', 'Half a reply');
    expect(await d.loadTicketDraft('u1', 't1')).toEqual({ text: 'and more', mode: 'reply', resolutionNote: 'note' });
    await d.dropResolutionNote('u1', 't1');
    await d.settleSentComment('u1', 't1', 'and more');
    expect(await d.loadTicketDraft('u1', 't1')).toBeNull();
  });

  it('keeps the new ticket, and knows that it may be saved already', async () => {
    const d = await launch();
    await d.saveNewTicketDraft('u1', { ...form, maybeSaved: true });
    const again = await launch();
    expect(await again.loadNewTicketDraft('u1')).toEqual({ ...form, maybeSaved: true });
    await again.saveNewTicketDraft('u1', null);
    expect(await again.loadNewTicketDraft('u1')).toBeNull();
  });

  it('never writes over drafts it could not read', async () => {
    const d = await launch();
    await d.saveTicketDraft('u1', 't1', reply);
    const again = await launch();
    h.failRead = true;
    expect(await again.loadTicketDraft('u1', 't1')).toBeNull();
    await again.saveTicketDraft('u1', 't2', reply);
    h.failRead = false;
    expect(await again.loadTicketDraft('u1', 't1')).toEqual(reply);
  });

  it('writes again with the next key after a failed write', async () => {
    const d = await launch();
    h.failWrite = true;
    await d.saveTicketDraft('u1', 't1', reply);
    h.failWrite = false;
    await d.saveTicketDraft('u1', 't2', reply);
    expect(await (await launch()).loadTicketDraft('u1', 't1')).toEqual(reply);
  });

  it('reads damaged bytes as no draft', async () => {
    const d = await launch();
    h.store.set(d.TICKET_DRAFTS_KEY, '{not json');
    expect(await d.loadTicketDraft('u1', 't1')).toBeNull();
    h.store.set(d.TICKET_DRAFTS_KEY, JSON.stringify({ owner: 'u1', tickets: { t1: { text: 'x', mode: 'public' } } }));
    expect(await (await launch()).loadTicketDraft('u1', 't1')).toMatchObject({ text: 'x', mode: 'internal' });
  });

  it('drops the oldest draft past the limit', async () => {
    const d = await launch();
    const now = vi.spyOn(Date, 'now');
    for (let i = 0; i <= d.MAX_TICKET_DRAFTS; i++) {
      now.mockReturnValue(1000 + i);
      await d.saveTicketDraft('u1', `t${i}`, reply);
    }
    now.mockRestore();
    expect(await d.loadTicketDraft('u1', 't0')).toBeNull();
    expect(await d.loadTicketDraft('u1', 't1')).toEqual(reply);
    expect(await d.loadTicketDraft('u1', `t${d.MAX_TICKET_DRAFTS}`)).toEqual(reply);
  });
});

describe('textAfterSend', () => {
  it.each([
    ['hello', 'hello', ''],
    ['hello', 'hello and more', 'and more'],
    ['hello ', 'hello more', 'more'],
    ['hello', 'Hello, corrected', 'Hello, corrected'],
    ['', 'typed during an attachment-only send', 'typed during an attachment-only send'],
    ['hello', '', ''],
  ])('%j sent, %j in the box, leaves %j', async (sent, current, left) => {
    expect((await launch()).textAfterSend(sent, current)).toBe(left);
  });
});
