/**
 * #11990 W01: the stored pause on a real Postgres, as breeze_app. What a
 * mocked database cannot show: the column exists, a technician's own request
 * scope may write it, every scope a turn is built in can read it back, and a
 * scope that cannot see the chat gets "unknown" (treated as paused), never
 * "running".
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { withDbAccessContext, type DbAccessContext } from '../../db';
import { aiSessions } from '../../db/schema';
import { readStoredPause, storePause } from '../../services/aiSessionPause';
import { createOrganization, createPartner, createUser } from './db-utils';
import { getTestDb } from './setup';

async function fixture() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const other = await createOrganization({ partnerId: partner.id });
  const user = await createUser({ partnerId: partner.id, orgId: org.id });
  const [session] = await getTestDb().insert(aiSessions).values({ orgId: org.id, userId: user.id, model: 'test-model' }).returning({ id: aiSessions.id });
  const orgScope: DbAccessContext = { scope: 'organization', orgId: org.id, accessibleOrgIds: [org.id] };
  const otherOrgScope: DbAccessContext = { scope: 'organization', orgId: other.id, accessibleOrgIds: [other.id] };
  const partnerScope: DbAccessContext = {
    scope: 'partner', orgId: null, accessibleOrgIds: [org.id, other.id], accessiblePartnerIds: [partner.id],
  };
  return { org, sessionId: session!.id, orgScope, otherOrgScope, partnerScope };
}

describe('the stored pause on a real Postgres (breeze_app)', () => {
  it('a new chat is running; a pause is read back in every scope a turn is built in; a resume clears it', async () => {
    const { org, sessionId, orgScope, partnerScope } = await fixture();
    const read = async () => [
      await readStoredPause(sessionId),
      await withDbAccessContext(orgScope, () => readStoredPause(sessionId)),
      await withDbAccessContext(partnerScope, () => readStoredPause(sessionId)),
    ];
    expect(await read()).toEqual(['running', 'running', 'running']);

    await withDbAccessContext(partnerScope, () => storePause(sessionId, org.id, true));
    expect(await read()).toEqual(['paused', 'paused', 'paused']);

    await withDbAccessContext(orgScope, () => storePause(sessionId, org.id, false));
    expect(await read()).toEqual(['running', 'running', 'running']);
  });

  it('a pause whose request rolls back is not stored', async () => {
    const { org, sessionId, orgScope } = await fixture();
    await expect(withDbAccessContext(orgScope, async () => {
      await storePause(sessionId, org.id, true);
      throw new Error('request failed');
    })).rejects.toThrow('request failed');
    expect(await readStoredPause(sessionId)).toBe('running');
  });

  it('a scope that cannot see the chat reads unknown and cannot write it', async () => {
    const { org, sessionId, orgScope, otherOrgScope } = await fixture();
    await withDbAccessContext(orgScope, () => storePause(sessionId, org.id, true));
    expect(await withDbAccessContext(otherOrgScope, () => readStoredPause(sessionId))).toBe('unknown');
    await expect(withDbAccessContext(otherOrgScope, () => storePause(sessionId, org.id, false))).rejects.toThrow(/not saved/);
    const [row] = await getTestDb().select({ pausedAt: aiSessions.pausedAt }).from(aiSessions).where(eq(aiSessions.id, sessionId));
    expect(row!.pausedAt).toBeInstanceOf(Date);
  });
});
