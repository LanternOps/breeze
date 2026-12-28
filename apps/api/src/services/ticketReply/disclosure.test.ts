import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  rows: [] as unknown[][],
  resolveRecipientLocale: vi.fn(),
}));

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(() => ({
      from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => h.rows.shift() ?? [] }) }) }),
    })),
  },
}));
vi.mock('../recipientLocale', () => ({ resolveRecipientLocale: h.resolveRecipientLocale }));

import { loadAiReplyDisclosure } from './disclosure';
import { composeAiReplyContent } from './replyContent';

const ORG = '11111111-1111-4111-8111-111111111111';

describe('loadAiReplyDisclosure (W07 #4176)', () => {
  beforeEach(() => {
    h.rows = [];
    h.resolveRecipientLocale.mockReset();
    h.resolveRecipientLocale.mockResolvedValue('en');
  });

  it('resolves the partner wording in the org\'s locale', async () => {
    h.rows.push([{ partnerId: 'p-1', name: 'Acme IT', settings: {} }]);
    const d = await loadAiReplyDisclosure(ORG);
    expect(h.resolveRecipientLocale).toHaveBeenCalledWith({ orgId: ORG, partnerId: 'p-1' });
    expect(d).toEqual({
      disclosureLine: 'AI assistant · Acme IT uses an AI assistant to answer routine requests. Reply to this message to reach our team.',
      disclosureVersion: '1',
    });
  });

  it('returns null when the org or its partner does not resolve', async () => {
    h.rows.push([]);
    expect(await loadAiReplyDisclosure(ORG)).toBeNull();
  });

  it('the composed content ends with the disclosure line (W06 canonical form)', async () => {
    h.rows.push([{ partnerId: 'p-1', name: 'Acme IT', settings: {} }]);
    const d = (await loadAiReplyDisclosure(ORG))!;
    expect(composeAiReplyContent('Which printer?', d.disclosureLine).endsWith(`\n\n${d.disclosureLine}`)).toBe(true);
  });
});
