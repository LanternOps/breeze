// Wisp companion W02b (#10213): the thread timeline client. Types are W02a's
// shared DTOs (`packages/shared/src/types/wispTimeline.ts`), never re-typed.
import { WISP_TIMELINE_DEFAULT_LIMIT, WISP_TIMELINE_POST_KINDS } from '@breeze/shared';
import type { BriefSection, WispActionReportProvenance, WispTimelineItem, WispTimelineMessage, WispTimelinePost } from '@breeze/shared';
import { fetchWithAuth } from '@/stores/auth';
import { mapMessagesFromApi, type AiMessage } from '@/stores/processStreamEvent';

const ROLE_LIST = ['user', 'assistant', 'tool_use', 'tool_result'] as const satisfies readonly WispTimelineMessage['role'][];
const ROLES: readonly string[] = ROLE_LIST;
const KINDS: readonly string[] = WISP_TIMELINE_POST_KINDS;

/**
 * A post whose kind this build does not know (a newer server). It is kept, as
 * a post with no content, so a page holding only such posts still renders (a
 * neutral line) rather than failing as malformed. Nothing the server wrote for
 * a kind this build cannot interpret is shown.
 */
export const UNKNOWN_POST_KIND = 'unknown';
export const isKnownPostKind = (kind: string): boolean => KINDS.includes(kind);

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function isSection(v: unknown): v is BriefSection {
  if (!v || typeof v !== 'object') return false;
  const s = v as { heading?: unknown; lines?: unknown };
  return typeof s.heading === 'string' && Array.isArray(s.lines) && s.lines.every((l) => typeof l === 'string');
}

/** Brief sections render as-is, so a malformed one is dropped here rather than breaking the post. */
function parseSections(v: unknown): BriefSection[] | null {
  if (!Array.isArray(v)) return null;
  const sections = v.filter(isSection);
  if (sections.length < v.length) console.error(`[wispTimeline] dropped ${v.length - sections.length} malformed brief sections`);
  return sections.length > 0 ? sections : null;
}

/** What a dropped row was, without its content (chat text must not reach logs). */
function rowShape(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object') return { type: typeof raw };
  const { source, kind, role } = raw as Record<string, unknown>;
  return { source, kind, role };
}

/** The audit provenance of an action_report post: parsed, kept, never shown. */
function parseProvenance(v: unknown): WispActionReportProvenance | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? ({ ...(v as object) } as WispActionReportProvenance) : null;
}

/** The provenance an action_report post was parsed with, or null. Not for display. */
export function postProvenance(post: WispTimelinePost): WispActionReportProvenance | null {
  return post.provenance ?? null;
}

function parseItem(raw: unknown): WispTimelineItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.createdAt !== 'string' || !Number.isFinite(Date.parse(r.createdAt))) return null;
  if (r.source === 'message') {
    if (typeof r.sessionId !== 'string' || typeof r.role !== 'string' || !ROLES.includes(r.role)) return null;
    return {
      source: 'message',
      id: r.id,
      sessionId: r.sessionId,
      role: r.role as WispTimelineMessage['role'],
      content: str(r.content),
      contentBlocks: r.contentBlocks ?? null,
      toolName: str(r.toolName),
      toolInput: r.toolInput ?? null,
      toolOutput: r.toolOutput ?? null,
      toolUseId: str(r.toolUseId),
      createdAt: r.createdAt,
    };
  }
  if (r.source === 'post') {
    if (typeof r.kind !== 'string') return null;
    if (!KINDS.includes(r.kind)) {
      return {
        source: 'post',
        id: r.id,
        kind: UNKNOWN_POST_KIND as WispTimelinePost['kind'],
        title: '',
        body: null,
        link: null,
        sections: null,
        concernId: null,
        orgId: null,
        read: typeof r.read === 'boolean' ? r.read : null,
        createdAt: r.createdAt,
      };
    }
    if (typeof r.title !== 'string') return null;
    return {
      source: 'post',
      id: r.id,
      kind: r.kind as WispTimelinePost['kind'],
      ...(r.variant === 'couldnt_look' ? { variant: 'couldnt_look' as const } : {}),
      title: r.title,
      body: str(r.body),
      // #11673: only a value this client knows; anything else renders as literal text.
      ...(r.bodyFormat === 'markdown' ? { bodyFormat: 'markdown' as const } : {}),
      link: str(r.link),
      sections: parseSections(r.sections),
      concernId: str(r.concernId),
      orgId: str(r.orgId),
      read: typeof r.read === 'boolean' ? r.read : null,
      createdAt: r.createdAt,
      ...(r.kind === 'action_report' ? { provenance: parseProvenance(r.provenance) } : {}),
    };
  }
  return null;
}

/**
 * `GET /wisp/thread/:id/timeline?limit=&cursor=&excludeSessionId=` →
 * `{ data: { items, nextCursor } }` (W02a), newest first. `excludeSessionId`
 * is the session the store is streaming: its rows come from the store, never
 * from here (streaming ids and persisted ids differ, so they cannot be
 * deduplicated by id).
 */
export async function fetchWispTimeline(
  threadId: string,
  opts: { cursor?: string | null; limit?: number; excludeSessionId?: string | null },
): Promise<{ items: WispTimelineItem[]; nextCursor: string | null }> {
  const params = new URLSearchParams({ limit: String(opts.limit ?? WISP_TIMELINE_DEFAULT_LIMIT) });
  if (opts.cursor) params.set('cursor', opts.cursor);
  if (opts.excludeSessionId) params.set('excludeSessionId', opts.excludeSessionId);
  // Id-addressed and grant-scoped: the org switcher's ambient orgId has no meaning here.
  const res = await fetchWithAuth(`/wisp/thread/${encodeURIComponent(threadId)}/timeline?${params.toString()}`, {
    skipOrgIdInjection: true,
  });
  if (!res.ok) throw new Error(`Wisp timeline request failed (${res.status})`);
  const body = (await res.json()) as { data?: { items?: unknown; nextCursor?: unknown } } | null;
  const items = body?.data?.items;
  // A malformed body is a contract break, not "no history".
  if (!Array.isArray(items)) throw new Error('Wisp timeline response malformed: data.items is not an array');
  const parsed: WispTimelineItem[] = [];
  const droppedShapes: Record<string, unknown>[] = [];
  for (const raw of items) {
    const item = parseItem(raw);
    if (item) parsed.push(item);
    else droppedShapes.push(rowShape(raw));
  }
  if (droppedShapes.length > 0) {
    // A few unknown rows are a newer server; every row unknown is a contract break.
    if (parsed.length === 0) throw new Error(`Wisp timeline response malformed: none of ${items.length} rows parsed`);
    console.error(
      `[wispTimeline] dropped ${droppedShapes.length} of ${items.length} timeline rows (unknown source or kind, or missing fields)`,
      droppedShapes,
    );
  }
  // An absent cursor is the start of the thread; any other non-string is a contract break, not "no more history".
  const nextCursor = body?.data?.nextCursor ?? null;
  if (nextCursor !== null && typeof nextCursor !== 'string') {
    throw new Error(`Wisp timeline response malformed: nextCursor is ${typeof nextCursor}`);
  }
  return { items: parsed, nextCursor };
}

const itemMs = (item: Pick<WispTimelineItem, 'createdAt'>): number => Date.parse(item.createdAt);

/**
 * Negative when `a` is newer: the server's keyset order (created_at DESC at
 * millisecond precision, source DESC bytewise so 'post' > 'message', id DESC).
 */
function newestFirst(a: WispTimelineItem, b: WispTimelineItem): number {
  const d = itemMs(b) - itemMs(a);
  if (d !== 0) return d;
  if (a.source !== b.source) return a.source < b.source ? 1 : -1;
  if (a.id !== b.id) return a.id < b.id ? 1 : -1;
  return 0;
}

/**
 * Pages held on the client, unioned with a newer read of any page: keyed by
 * source and id (a refreshed copy wins, so a post's read flag follows the
 * server), newest first in the server's keyset order.
 */
export function mergeTimelineItems(prev: readonly WispTimelineItem[], incoming: readonly WispTimelineItem[]): WispTimelineItem[] {
  const byKey = new Map<string, WispTimelineItem>();
  for (const item of prev) byKey.set(`${item.source}:${item.id}`, item);
  for (const item of incoming) byKey.set(`${item.source}:${item.id}`, item);
  return [...byKey.values()].sort(newestFirst);
}

/**
 * On equal milliseconds the keyset falls back to id order, which can put a
 * tool_result before its tool_use (the kit would then show the call running
 * forever). Within one millisecond, read in conversation order instead.
 */
const ROLE_ORDER: Record<WispTimelineMessage['role'], number> = { user: 0, assistant: 1, tool_use: 2, tool_result: 3 };

/**
 * Splits a newest-first page into the kit's inputs, both oldest first:
 * messages in the store's shape (`mapMessagesFromApi`, as session history
 * loads) and posts.
 */
export function splitTimelinePage(items: readonly WispTimelineItem[]): { messages: AiMessage[]; posts: WispTimelinePost[] } {
  // A post sorts after every message of its millisecond, as the keyset has it.
  // Stable: equal-millisecond rows of the same rank keep the server's order.
  const rank = (i: WispTimelineItem) => (i.source === 'message' ? ROLE_ORDER[i.role] : 4);
  const oldestFirst = [...items].reverse().sort((a, b) => itemMs(a) - itemMs(b) || rank(a) - rank(b));
  const rows: Record<string, unknown>[] = [];
  const posts: WispTimelinePost[] = [];
  for (const item of oldestFirst) {
    if (item.source === 'post') {
      posts.push(item);
      continue;
    }
    // The store's rows carry absent tool fields as undefined, not null.
    rows.push({
      id: item.id,
      role: item.role,
      content: item.content,
      contentBlocks: item.contentBlocks ?? undefined,
      toolName: item.toolName ?? undefined,
      toolInput: item.toolInput ?? undefined,
      toolOutput: item.toolOutput ?? undefined,
      toolUseId: item.toolUseId ?? undefined,
      createdAt: item.createdAt,
    });
  }
  return { messages: mapMessagesFromApi(rows), posts };
}
