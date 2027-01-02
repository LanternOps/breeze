/**
 * The people of one partner who have a living connection to an OAuth app: the
 * names in the partner's Connected Apps list, and the number a disconnect
 * affects.
 *
 * An OAuth client is shared between partners, and `oauth_grants` rows are
 * readable by their own user or system scope only. Both reads therefore run in
 * system scope and carry the caller's partner id as a required argument, on the
 * connection AND on the person. "Living" is liveGrantCondition, the one
 * definition bearer admission uses.
 */
import { and, asc, eq, inArray, lte, max, sql, type SQL } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { oauthGrants, oauthRefreshTokens, partnerUsers, users } from '../db/schema';
import { liveGrantCondition } from '../oauth/grantStatus';

/** Most people named per app. The count is not cut. */
const CONNECTED_APP_PEOPLE_LIMIT = 50;

export interface ConnectedAppPerson {
  id: string;
  name: string;
  email: string;
  /** The person's newest living connection to the app. */
  authorizedAt: Date;
  /** When the app last obtained a refresh token over one of them; null = none stored. */
  lastUsedAt: Date | null;
}

export interface ConnectedAppPeople {
  people: ConnectedAppPerson[];
  count: number;
}

/** The grant's person belongs to this partner: it is their own, or they are a member of it. */
function personOfPartner(partnerId: string): SQL {
  return sql`EXISTS (
    SELECT 1 FROM ${users}
    WHERE ${users.id} = ${oauthGrants.accountId}
      AND (${users.partnerId} = ${partnerId} OR EXISTS (
        SELECT 1 FROM ${partnerUsers}
        WHERE ${partnerUsers.userId} = ${users.id} AND ${partnerUsers.partnerId} = ${partnerId}
      ))
  )`;
}

/** Per client, for every client of the partner in one statement. */
export async function getPartnerConnectedAppPeople(
  partnerId: string,
  now: Date = new Date(),
): Promise<(clientId: string) => ConnectedAppPeople> {
  const rows = await runOutsideDbContext(() => withSystemDbAccessContext(() => {
    // Every token exchange stores a new refresh token, so the newest one of a
    // grant is its last use, the same event that stamps oauth_clients.last_used_at.
    const tokenUse = db
      .select({
        grantId: sql<string>`${oauthRefreshTokens.payload}->>'grantId'`.as('token_grant_id'),
        usedAt: sql<string>`max(greatest(${oauthRefreshTokens.createdAt}, ${oauthRefreshTokens.lastUsedAt}))`.as('token_used_at'),
      })
      .from(oauthRefreshTokens)
      .where(eq(oauthRefreshTokens.partnerId, partnerId))
      .groupBy(sql`${oauthRefreshTokens.payload}->>'grantId'`)
      .as('token_use');

    // Window functions run after GROUP BY: one row here is one person of one client.
    const ranked = db
      .select({
        clientId: oauthGrants.clientId,
        userId: users.id,
        name: users.name,
        email: users.email,
        authorizedAt: max(oauthGrants.createdAt).as('authorized_at'),
        lastUsedAt: sql<string | null>`max(${tokenUse.usedAt})`.as('person_used_at'),
        total: sql<number>`(count(*) OVER (PARTITION BY ${oauthGrants.clientId}))::int`.as('total'),
        position: sql<number>`(row_number() OVER (
          PARTITION BY ${oauthGrants.clientId}
          ORDER BY lower(${users.name}), ${users.email}, ${users.id}
        ))::int`.as('position'),
      })
      .from(oauthGrants)
      .innerJoin(users, eq(users.id, oauthGrants.accountId))
      .leftJoin(tokenUse, eq(tokenUse.grantId, oauthGrants.id))
      .where(and(eq(oauthGrants.partnerId, partnerId), liveGrantCondition(now), personOfPartner(partnerId)))
      .groupBy(oauthGrants.clientId, users.id)
      .as('ranked');

    return db
      .select()
      .from(ranked)
      .where(lte(ranked.position, CONNECTED_APP_PEOPLE_LIMIT))
      .orderBy(asc(ranked.clientId), asc(ranked.position));
  }));

  const byClient = new Map<string, ConnectedAppPeople>();
  for (const row of rows) {
    let entry = byClient.get(row.clientId);
    if (!entry) byClient.set(row.clientId, (entry = { people: [], count: row.total }));
    entry.people.push({
      id: row.userId,
      name: row.name,
      email: row.email,
      authorizedAt: new Date(row.authorizedAt!),
      lastUsedAt: row.lastUsedAt ? new Date(row.lastUsedAt) : null,
    });
  }
  return (clientId) => byClient.get(clientId) ?? { people: [], count: 0 };
}

/**
 * How many people of the partner have a living connection among these grants.
 * Runs in the caller's (system) context, so a revocation counts inside its own
 * transaction. Call it before the grants are stamped.
 */
export async function countPeopleOfLiveGrants(
  partnerId: string,
  grantIds: string[],
  now: Date,
): Promise<number> {
  if (grantIds.length === 0) return 0;
  const [row] = await db
    .select({ people: sql<number>`count(DISTINCT ${oauthGrants.accountId})::int` })
    .from(oauthGrants)
    .where(and(
      eq(oauthGrants.partnerId, partnerId),
      inArray(oauthGrants.id, grantIds),
      liveGrantCondition(now),
      personOfPartner(partnerId),
    ));
  return row!.people;
}
