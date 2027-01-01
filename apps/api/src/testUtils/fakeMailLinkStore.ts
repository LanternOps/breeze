/**
 * An in-memory stand-in for services/mailLinks/store.ts, for unit tests of the
 * routes and services in front of it. The real one is tested on Postgres in
 * __tests__/integration/mailLinks.integration.test.ts.
 *
 *   vi.mock('../../services/mailLinks/store', async () =>
 *     (await import('../../testUtils/fakeMailLinkStore')).fakeMailLinkStore);
 */
import { createHash, randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import type { CreateMailLink, MailClaim, MailLinkRead, MailOutcome } from '../services/mailLinks/store';
import type { MailLinkPurpose } from '../db/schema/mailLinks';

export interface FakeMailLink {
  id: string;
  purpose: MailLinkPurpose;
  subject: string;
  tokenHash: string | null;
  claims: Record<string, unknown> | null;
  mail: Record<string, unknown>;
  used: boolean;
  ended: boolean;
  outcome: MailOutcome | null;
  createdAt: Date;
}

/** Every link stored in this test, oldest first. Clear it in `beforeEach`. */
export const fakeMailLinks: FakeMailLink[] = [];

/** Set to make every write fail, as when Postgres does not answer. */
export const fakeMailLinkFailure: { error: Error | null } = { error: null };

export function resetFakeMailLinks(): void {
  fakeMailLinks.length = 0;
  fakeMailLinkFailure.error = null;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const find = (purpose: MailLinkPurpose, tokenHash: string) =>
  fakeMailLinks.find((link) => link.purpose === purpose && link.tokenHash === tokenHash && !link.used && !link.ended);
const read = (link: FakeMailLink | undefined): MailLinkRead => {
  if (!link) return { status: 'missing' };
  return link.claims ? { status: 'ok', id: link.id, claims: link.claims, mail: link.mail, createdAt: link.createdAt } : { status: 'refused' };
};
const failIfAsked = () => { if (fakeMailLinkFailure.error) throw fakeMailLinkFailure.error; };

export const fakeMailLinkStore = {
  withMailLinks: async <T>(fn: () => Promise<T>) => fn(),
  createMailLink: vi.fn(async (input: CreateMailLink): Promise<MailClaim> => {
    failIfAsked();
    const { subject, claims, token } = input;
    const name = 'address' in subject ? subject.address.trim().toLowerCase() : 'userId' in subject ? subject.userId : subject.portalUserId;
    if (subject.purpose === 'staff_invite' || subject.purpose === 'password_reset') {
      for (const link of fakeMailLinks) if (link.purpose === subject.purpose && link.subject === name) link.ended = true;
    }
    const link: FakeMailLink = {
      id: randomUUID(), purpose: subject.purpose, subject: name, tokenHash: sha256(token), claims, mail: input.mail ?? {}, used: false, ended: false, outcome: null, createdAt: new Date(),
    };
    fakeMailLinks.push(link);
    return { id: link.id, claim: randomUUID(), purpose: link.purpose, addressDigest: null, payload: { claims, mail: link.mail, link: null }, sends: 0, expiresAt: new Date(Date.now() + 3_600_000) };
  }),
  requestMailLink: async (input: { purpose: MailLinkPurpose; address: string; mail: Record<string, unknown> }): Promise<string> => {
    failIfAsked();
    const id = randomUUID();
    fakeMailLinks.push({
      id, purpose: input.purpose, subject: input.address.trim().toLowerCase(), tokenHash: null, claims: null, mail: input.mail, used: false, ended: false, outcome: null, createdAt: new Date(),
    });
    return id;
  },
  adoptMailLink: async (input: { purpose: MailLinkPurpose; address: string; mail: Record<string, unknown>; requestedAt: Date }): Promise<string | null> =>
    fakeMailLinkStore.requestMailLink(input),
  replacedSince: async () => false,
  settleMail: async (claim: MailClaim, outcome: MailOutcome): Promise<void> => {
    const link = fakeMailLinks.find(({ id }) => id === claim.id);
    if (link) link.outcome = outcome;
  },
  peekMailLink: async (purpose: MailLinkPurpose, tokenHash: string) => read(find(purpose, tokenHash)),
  takeMailLink: async (purpose: MailLinkPurpose, tokenHash: string) => {
    const link = find(purpose, tokenHash);
    if (link) link.used = true;
    return read(link);
  },
  markMailLinkUsed: async (id: string, tokenHash: string) => {
    const link = fakeMailLinks.find((l) => l.id === id && l.tokenHash === tokenHash && !l.used && !l.ended);
    if (link) link.used = true;
    return link !== undefined;
  },
};
