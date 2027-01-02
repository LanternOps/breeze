import { beforeEach, describe, expect, it, vi } from 'vitest';

const { dbMocks } = vi.hoisted(() => ({
  dbMocks: {
    selectResults: [] as unknown[][],
    updateResults: [] as unknown[][],
    insertResults: [] as unknown[][],
    updatedValues: [] as Record<string, unknown>[],
    insertedValues: [] as Record<string, unknown>[],
  },
}));

vi.mock('../../db', () => ({
  withDbAccessContext: vi.fn((_context: unknown, fn: () => unknown) => fn()),
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => dbMocks.selectResults.shift() ?? []),
        })),
      })),
    })),
    update: vi.fn(() => ({
      set: vi.fn((values: Record<string, unknown>) => {
        dbMocks.updatedValues.push(values);
        return {
          where: vi.fn(() => ({
            returning: vi.fn(async () => dbMocks.updateResults.shift() ?? []),
          })),
        };
      }),
    })),
    insert: vi.fn(() => ({
      values: vi.fn((values: Record<string, unknown>) => {
        dbMocks.insertedValues.push(values);
        return {
          onConflictDoNothing: vi.fn(() => ({
            returning: vi.fn(async () => dbMocks.insertResults.shift() ?? []),
          })),
        };
      }),
    })),
  },
}));

vi.mock('../secretCrypto', () => ({
  encryptSecret: vi.fn(() => 'v3:sealed'),
  getActiveSecretEncryptionKeyId: vi.fn(() => 'key-1'),
  isEncryptedSecret: vi.fn(() => false),
}));

vi.mock('./imapDestination', () => ({
  getImapDestination: vi.fn((host: string) => ({ host, port: 993, servername: host, rejectUnauthorized: true })),
}));

vi.mock('./imapMailboxClient', () => ({
  probeImapMailbox: vi.fn(async () => {}),
}));

import { connectImapMailbox } from './imapConnection';

const CONTEXT = {} as Parameters<typeof connectImapMailbox>[1];
const INPUT = {
  host: 'mail.a.com', username: 'support@a.com', password: 'app-pw', folder: 'INBOX',
  partnerId: 'p1', mailboxAddress: 'support@a.com', createdBy: 'user-1',
};
const EXISTING = {
  id: '11111111-1111-4111-8111-111111111111',
  generation: '22222222-2222-4222-8222-222222222222',
  provider: 'imap',
  imapHost: 'mail.a.com',
  imapFolder: 'INBOX',
};

describe('connectImapMailbox cursor reset', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbMocks.selectResults.length = 0;
    dbMocks.updateResults.length = 0;
    dbMocks.insertResults.length = 0;
    dbMocks.updatedValues.length = 0;
    dbMocks.insertedValues.length = 0;
  });

  it('clears both cursor columns when the saved host changes', async () => {
    dbMocks.selectResults.push([{ ...EXISTING }]);
    dbMocks.updateResults.push([{ id: EXISTING.id }]);

    await connectImapMailbox({ ...INPUT, host: 'new.mail.a.com' }, CONTEXT);

    expect(dbMocks.updatedValues).toHaveLength(1);
    expect(dbMocks.updatedValues[0]).toMatchObject({ imapUidValidity: null, imapLastUid: null });
  });

  it('clears both cursor columns when the saved folder changes', async () => {
    dbMocks.selectResults.push([{ ...EXISTING, imapFolder: 'Archive' }]);
    dbMocks.updateResults.push([{ id: EXISTING.id }]);

    await connectImapMailbox(INPUT, CONTEXT);

    expect(dbMocks.updatedValues[0]).toMatchObject({ imapUidValidity: null, imapLastUid: null });
  });

  it('keeps the cursor when neither host nor folder changes', async () => {
    dbMocks.selectResults.push([{ ...EXISTING }]);
    dbMocks.updateResults.push([{ id: EXISTING.id }]);

    await connectImapMailbox(INPUT, CONTEXT);

    expect(dbMocks.updatedValues).toHaveLength(1);
    expect(dbMocks.updatedValues[0]).not.toHaveProperty('imapUidValidity');
    expect(dbMocks.updatedValues[0]).not.toHaveProperty('imapLastUid');
  });

  it('inserts a new mailbox without touching cursor columns', async () => {
    dbMocks.selectResults.push([]);
    dbMocks.insertResults.push([{ id: '33333333-3333-4333-8333-333333333333' }]);

    const id = await connectImapMailbox(INPUT, CONTEXT);

    expect(id).toBe('33333333-3333-4333-8333-333333333333');
    expect(dbMocks.insertedValues).toHaveLength(1);
    expect(dbMocks.insertedValues[0]).not.toHaveProperty('imapUidValidity');
    expect(dbMocks.insertedValues[0]).not.toHaveProperty('imapLastUid');
  });
});