/**
 * Live names in a Wisp conversation (docs/agents/wisp-experience.md rule 4).
 *
 * Given text Wisp wrote, find the devices, tickets and customers it names and
 * say where each one lives, so the page can turn the names into links. The
 * model is not involved: it writes a name, never an id or a URL, so it cannot
 * invent a link or send one somewhere else.
 *
 * Finding is by exact name inside the grant's partner and ceiling orgs.
 * Whether the caller may see the object is decided by `createEntityResolver`,
 * the same checks a pinned link goes through. A name two visible objects share
 * is left as text: a wrong link is worse than none.
 */
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import type { WispMention, WispMentionKind } from '@breeze/shared';
import type { AuthContext } from '../../middleware/auth';
import { db } from '../../db';
import { devices } from '../../db/schema/devices';
import { organizations } from '../../db/schema/orgs';
import { tickets } from '../../db/schema/portal';
import { createEntityResolver, isResolveFailure } from './entityRefs';
import { inSystemContext, type GrantCeiling } from './grantAuthority';

/** Names looked up per request. */
const MAX_CANDIDATES = 60;
/** Rows read per kind. At the limit a namesake may be among the unread rows, so that kind links nothing. */
const MAX_ROWS_PER_KIND = 200;
/** A name this many objects share cannot be linked, so they are not authorized one by one. */
const MAX_SAME_NAME = 5;
const NAME_MAX_CHARS = 80;
/** A one- or two-letter customer name would match inside ordinary prose. */
const ORG_NAME_MIN_CHARS = 3;

/** `**bold**` and `` `code` `` spans: the model marks names this way, and a display name may hold spaces. */
const MARKED_SPAN = /\*\*([^*\n]{1,80})\*\*|`([^`\n]{1,80})`/g;
/** A hostname or ticket number in prose. */
const TOKEN = /[\p{L}\p{N}][\p{L}\p{N}._-]{1,62}/gu;

/** An ordinary word is not a candidate: it needs a letter and a digit, hyphen or underscore. */
function looksLikeName(token: string): boolean {
  return /\p{L}/u.test(token) && /[\p{N}_-]/u.test(token);
}

export function mentionCandidates(text: string): string[] {
  const found: Array<{ at: number; name: string }> = [];
  for (const m of text.matchAll(MARKED_SPAN)) found.push({ at: m.index, name: (m[1] ?? m[2] ?? '').trim() });
  for (const m of text.matchAll(TOKEN)) {
    const name = m[0].replace(/[._-]+$/, '');
    if (looksLikeName(name)) found.push({ at: m.index, name });
  }
  const names = new Set<string>();
  for (const { name } of found.sort((a, b) => a.at - b.at)) {
    if (name.length < 2 || name.length > NAME_MAX_CHARS) continue;
    names.add(name);
    if (names.size === MAX_CANDIDATES) break;
  }
  return [...names];
}

/** What was read, or nothing when the read was cut off: half the matches could make a shared name look unique. */
function whole<T>(rows: T[], kind: WispMentionKind): T[] {
  if (rows.length < MAX_ROWS_PER_KIND) return rows;
  console.warn('[wisp] mentions: too many matches; leaving the names as text', { kind });
  return [];
}

type Hit = { name: string; kind: WispMentionKind; id: string };

/** Objects whose name appears in the text, inside the partner and the ceiling's orgs. Not yet authorized. */
async function findHits(ceiling: GrantCeiling, text: string): Promise<Hit[]> {
  const orgIds = [...ceiling.orgIds];
  const names = mentionCandidates(text);
  const byLower = new Map(names.map((n) => [n.toLowerCase(), n]));
  const lowered = [...byLower.keys()];
  const hits: Hit[] = [];

  if (lowered.length > 0) {
    const deviceRows = await db
      .select({ id: devices.id, hostname: devices.hostname, displayName: devices.displayName })
      .from(devices)
      .where(and(
        inArray(devices.orgId, orgIds),
        or(inArray(sql`lower(${devices.hostname})`, lowered), inArray(sql`lower(${devices.displayName})`, lowered)),
      ))
      .limit(MAX_ROWS_PER_KIND);
    for (const d of whole(deviceRows, 'device')) {
      for (const own of new Set([d.displayName, d.hostname])) {
        const written = own ? byLower.get(own.toLowerCase()) : undefined;
        if (written) hits.push({ name: written, kind: 'device', id: d.id });
      }
    }
    const ticketRows = await db
      .select({ id: tickets.id, internalNumber: tickets.internalNumber, ticketNumber: tickets.ticketNumber })
      .from(tickets)
      .where(and(inArray(tickets.orgId, orgIds), or(inArray(tickets.internalNumber, names), inArray(tickets.ticketNumber, names))))
      .limit(MAX_ROWS_PER_KIND);
    for (const t of whole(ticketRows, 'ticket')) {
      for (const own of new Set([t.internalNumber, t.ticketNumber])) {
        if (own && names.includes(own)) hits.push({ name: own, kind: 'ticket', id: t.id });
      }
    }
  }

  // A customer's name is ordinary words, so look for the names in the text, not the reverse.
  const orgRows = await db
    .select({ id: organizations.id, name: organizations.name })
    .from(organizations)
    .where(and(
      eq(organizations.partnerId, ceiling.partnerId),
      inArray(organizations.id, orgIds),
      sql`char_length(${organizations.name}) >= ${ORG_NAME_MIN_CHARS}`,
      sql`position(${organizations.name} in ${text}::text) > 0`,
    ))
    .limit(MAX_ROWS_PER_KIND);
  for (const o of whole(orgRows, 'organization')) hits.push({ name: o.name, kind: 'organization', id: o.id });
  return hits;
}

/** The names in `text` that belong to exactly one object the caller may see under this grant. */
export async function resolveMentions(
  ctx: { auth: AuthContext; ceiling: GrantCeiling },
  text: string,
): Promise<WispMention[]> {
  if (ctx.ceiling.orgIds.size === 0 || text.trim() === '') return [];
  const found = await inSystemContext(() => findHits(ctx.ceiling, text));
  // One object can match a name twice: a display name is often the hostname in capitals.
  const distinct = [...new Map(found.map((hit) => [`${hit.kind}:${hit.id}:${hit.name}`, hit])).values()];
  const sharing = new Map<string, number>();
  for (const { name } of distinct) sharing.set(name, (sharing.get(name) ?? 0) + 1);
  const hits = distinct.filter(({ name }) => sharing.get(name)! <= MAX_SAME_NAME);
  const resolve = createEntityResolver(ctx);
  const visible = new Map<string, WispMention[]>();
  for (const hit of hits) {
    const entity = await resolve({ kind: hit.kind, id: hit.id });
    if (isResolveFailure(entity)) continue;
    const mention: WispMention = {
      name: hit.name, kind: hit.kind, id: hit.id, href: entity.href, label: entity.label, status: entity.status,
    };
    visible.set(hit.name, [...(visible.get(hit.name) ?? []), mention]);
  }
  return [...visible.values()].flatMap((same) => {
    // A re-enrolled device leaves its old record behind under the same name: the live one is meant.
    const current = same.filter((m) => m.status !== 'decommissioned');
    const candidates = current.length > 0 ? current : same;
    return candidates.length === 1 ? candidates : [];
  });
}
