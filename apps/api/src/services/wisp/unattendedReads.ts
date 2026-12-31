import { z } from 'zod';
import {
  MAX_READONLY_EVENT_LOG_LIMIT,
  MAX_READONLY_EVENT_LOG_PAGE,
  READONLY_DEVICE_EVENT_LOG_LEVELS,
  READONLY_DEVICE_EVENT_LOG_QUERY_LIMIT,
} from '../aiChatEventLogsReadOnly';

/**
 * #10973 / Wisp delegation W3 — the exact calls the grant-level "unattended
 * reads" switch lets run without a card (plan Decisions 1 and 8):
 *
 *   - `registry_operations` `read_key` / `get_value`;
 *   - `execute_command` `event_logs_query` on the Security channel, optionally
 *     with an XPath from the restricted grammar below;
 *   - `set_device_context`, an explicitly authorized WRITE exception: a note on
 *     the device, never an effect on it. In a CHAT this note runs without a
 *     card whatever the switch says, but only inside the card-free note bounds
 *     (aiNoteWrites.ts), which apply with the switch on too; in a chat the
 *     switch only changes the audit method recorded. It still decides the note
 *     for device troubleshooting runs.
 *
 * And, only under a SECOND consent the grantor gives on top of that switch
 * (`eventLogs`, pinned on the grant revision as `unattendedEventLogs`):
 *
 *   - `execute_command` `event_logs_query`, and `browse_device_event_log`
 *     `query` / `get_event`, on a log in `UNATTENDED_EVENT_LOGS`; and a System
 *     or Setup query with a filter: an XPath from the same grammar, a level, a
 *     source or an event id. (A chat already reads those two card-free without
 *     an XPath, aiChatEventLogsReadOnly.ts, and that rule comes first there.)
 *
 * The option defaults to off, so a caller that does not know about it, and a
 * grant switched on before it existed, keep the first four and nothing more.
 *
 * Nothing here decides whether the switch is on. A non-null answer only means
 * "the switch would cover this call"; both gates (aiAgentSdk.ts, runLoop.ts)
 * still read the grant first.
 *
 * Why a grammar rather than a denylist: `query` reaches the agent's
 * `-FilterXPath` verbatim, and a QueryList selector can read another channel
 * whatever `logName` says (aiChatEventLogsReadOnly.ts). The parser accepts a
 * closed set of System-element predicates and refuses everything else, so
 * `QueryList`, `Path`, `Select`, `Suppress`, `EventData`, `UserData` and any
 * other attribute cannot parse rather than having to be listed.
 *
 * CLASSIFY == DISPATCH. `pinned` is a detached, deep-frozen copy of the parsed
 * call. The tool handler receives it instead of the model's arguments
 * (aiAgentSdkTools.ts), so the call that runs is the call that was classified.
 *
 * Pure and DB-free: aiGuardrails.ts imports this module, and its import surface
 * is pinned (aiGuardrails.imports.contract.test.ts). So the bounds below repeat
 * the tool schemas instead of importing aiToolSchemas.ts; a test asserts every
 * accepted call also passes the tool's own schema.
 */

export type WispUnattendedRead =
  | { kind: 'registry_read'; tool: 'registry_operations'; pinned: Readonly<Record<string, unknown>> }
  | { kind: 'security_event_query'; tool: 'execute_command'; pinned: Readonly<Record<string, unknown>> }
  | { kind: 'device_context'; tool: 'set_device_context'; pinned: Readonly<Record<string, unknown>> }
  | { kind: 'event_log_query'; tool: 'execute_command' | 'browse_device_event_log'; pinned: Readonly<Record<string, unknown>> };

/**
 * The event logs the second consent covers, by exact channel name. A name on
 * this list is something the grantor was asked about, so adding one needs a new
 * confirmation, not a new line here. The PowerShell logs stay off it: they
 * record script text and command lines, which hold credentials.
 */
export const UNATTENDED_EVENT_LOGS: readonly string[] = [
  'Application',
  'Microsoft-Windows-WMI-Activity/Operational',
  'Microsoft-Windows-Biometrics/Operational',
  'Microsoft-Windows-HelloForBusiness/Operational',
  'Microsoft-Windows-User Device Registration/Admin',
  'Microsoft-Windows-AAD/Operational',
  'Microsoft-Windows-Hyper-V-VMMS-Admin',
  'Microsoft-Windows-Hyper-V-Worker-Admin',
  'Microsoft-Windows-PrintService/Admin',
  'Microsoft-Windows-TaskScheduler/Operational',
];

const MAX_EVENT_XPATH_LENGTH = 500;
const MAX_XPATH_GROUP_DEPTH = 8;
const NO_CONTROL_CHARACTERS = /^[^\u0000-\u001f\u007f]*$/;
// Event provider names, as in aiChatEventLogsReadOnly.ts.
const SOURCE_PATTERN = /^[A-Za-z0-9 ._-]{1,255}$/;

const deviceId = z.string().uuid();

const registryReadShape = {
  action: z.enum(['read_key', 'get_value']),
  deviceId,
  keyPath: z.string().min(1).max(1024).regex(NO_CONTROL_CHARACTERS),
  valueName: z.string().max(256).regex(NO_CONTROL_CHARACTERS).optional(),
};
const registryReadSchema = z.strictObject(registryReadShape)
  .refine((d) => d.action !== 'get_value' || !!d.valueName);

/** A log name matched whole, any case, to its canonical spelling. No trimming and no wildcard. */
function oneOf(logs: readonly string[]) {
  const canonical = new Map(logs.map((name) => [name.toLowerCase(), name]));
  return z.string().max(256).refine((v) => canonical.has(v.toLowerCase())).transform((v) => canonical.get(v.toLowerCase())!);
}

const eventPayloadSchema = (logs: readonly string[]) => z.strictObject({
  logName: oneOf(logs),
  query: z.string().max(MAX_EVENT_XPATH_LENGTH).refine((v) => isAllowedEventXPath(v)).optional(),
  source: z.string().regex(SOURCE_PATTERN).optional(),
  level: z.union([
    z.enum(['critical', 'error', 'warning', 'information', 'info', 'verbose']),
    z.number().int().min(1).max(5),
  ]).optional(),
  eventId: z.number().int().min(0).max(0xffff).optional(),
  page: z.number().int().min(1).max(MAX_READONLY_EVENT_LOG_PAGE).optional(),
  limit: z.number().int().min(1).max(MAX_READONLY_EVENT_LOG_LIMIT).optional(),
}).refine((d) => d.query === undefined || (d.source === undefined && d.level === undefined && d.eventId === undefined));

const securityEventShape = {
  deviceId,
  commandType: z.literal('event_logs_query'),
  payload: eventPayloadSchema(['Security']),
};
const securityEventSchema = z.strictObject(securityEventShape);

const FILTERED_ONLY_LOGS: readonly string[] = ['System', 'Setup'];
const eventLogQuerySchema = z.strictObject({
  ...securityEventShape,
  payload: eventPayloadSchema([...UNATTENDED_EVENT_LOGS, ...FILTERED_ONLY_LOGS])
    .refine((d) => !FILTERED_ONLY_LOGS.includes(d.logName)
      || d.query !== undefined || d.level !== undefined || d.source !== undefined || d.eventId !== undefined),
});

const browseQueryShape = {
  action: z.literal('query'),
  deviceId,
  logName: oneOf(UNATTENDED_EVENT_LOGS),
  level: z.enum(READONLY_DEVICE_EVENT_LOG_LEVELS).optional(),
  source: z.string().regex(SOURCE_PATTERN).optional(),
  eventId: z.number().int().min(0).max(0xffff).optional(),
  page: z.number().int().min(1).max(MAX_READONLY_EVENT_LOG_PAGE).optional(),
  limit: z.number().int().min(1).max(READONLY_DEVICE_EVENT_LOG_QUERY_LIMIT).optional(),
};
const browseEventShape = {
  action: z.literal('get_event'),
  deviceId,
  logName: browseQueryShape.logName,
  recordId: z.number().int().min(0),
};
const browseEventLogSchema = z.discriminatedUnion('action', [z.strictObject(browseQueryShape), z.strictObject(browseEventShape)]);

const deviceContextShape = {
  deviceId,
  contextType: z.enum(['issue', 'quirk', 'followup', 'preference']),
  summary: z.string().min(1).max(255),
  details: z.record(z.string(), z.unknown()).optional(),
  expiresInDays: z.number().int().positive().max(365).optional(),
};
const deviceContextSchema = z.strictObject(deviceContextShape);

/** Every input key the classification reads, per tool. */
export const WISP_UNATTENDED_READ_DECIDING_KEYS: Readonly<Record<string, readonly string[]>> = {
  registry_operations: Object.keys(registryReadShape),
  execute_command: Object.keys(securityEventShape),
  set_device_context: Object.keys(deviceContextShape),
  browse_device_event_log: [...new Set([...Object.keys(browseQueryShape), ...Object.keys(browseEventShape)])],
};

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/** A detached, frozen copy: mutating the model's input afterwards cannot reach it. */
function pin(parsed: Record<string, unknown>): Readonly<Record<string, unknown>> {
  return deepFreeze(structuredClone(parsed));
}

/**
 * The restricted XPath grammar, by recursive descent over the raw string:
 *
 *   query := '*[System[' expr ']]'
 *   expr  := term ( ('and' | 'or') term )*
 *   term  := '(' expr ')'
 *          | 'EventID=' digits
 *          | 'Level=' [1-5]
 *          | "Provider[@Name='" [A-Za-z0-9 ._-]{1,128} "']"
 *          | 'TimeCreated[timediff(@SystemTime) <= ' digits ']'
 *
 * Only the space character separates tokens.
 */
function isAllowedEventXPath(query: string): boolean {
  const prefix = '*[System[';
  const suffix = ']]';
  if (!query.startsWith(prefix) || !query.endsWith(suffix)) return false;
  const body = query.slice(prefix.length, query.length - suffix.length);
  let at = 0;

  const skipSpaces = () => { while (body[at] === ' ') at += 1; };
  const take = (pattern: RegExp): boolean => {
    pattern.lastIndex = at;
    const match = pattern.exec(body);
    if (!match) return false;
    at += match[0].length;
    return true;
  };

  const term = (depth: number): boolean => {
    skipSpaces();
    if (body[at] === '(') {
      if (depth >= MAX_XPATH_GROUP_DEPTH) return false;
      at += 1;
      if (!expr(depth + 1)) return false;
      skipSpaces();
      if (body[at] !== ')') return false;
      at += 1;
      return true;
    }
    return take(/EventID=\d{1,5}(?![A-Za-z0-9_])/y)
      || take(/Level=[1-5](?![A-Za-z0-9_])/y)
      || take(/Provider\[@Name='[A-Za-z0-9 ._-]{1,128}'\]/y)
      || take(/TimeCreated\[timediff\(@SystemTime\) <= \d{1,12}\]/y);
  };

  const expr = (depth: number): boolean => {
    if (!term(depth)) return false;
    for (;;) {
      const before = at;
      skipSpaces();
      if (!take(/(?:and|or) /y)) {
        at = before;
        return true;
      }
      if (!term(depth)) return false;
    }
  };

  if (!expr(0)) return false;
  skipSpaces();
  return at === body.length;
}

/**
 * The pinned call when `toolName` + `input` is one of the four reads, or, with
 * `eventLogs` (the second consent), a read of a named event log; `null` (the
 * call keeps whatever tier and card it already has) otherwise.
 */
export function classifyWispUnattendedRead(
  toolName: string,
  input: unknown,
  opts: { eventLogs?: boolean } = {},
): WispUnattendedRead | null {
  if (toolName === 'registry_operations') {
    const parsed = registryReadSchema.safeParse(input);
    return parsed.success ? Object.freeze({ kind: 'registry_read', tool: toolName, pinned: pin(parsed.data) }) : null;
  }
  if (toolName === 'execute_command') {
    const parsed = securityEventSchema.safeParse(input);
    if (parsed.success) return Object.freeze({ kind: 'security_event_query', tool: toolName, pinned: pin(parsed.data) });
    const named = opts.eventLogs === true ? eventLogQuerySchema.safeParse(input) : null;
    return named?.success ? Object.freeze({ kind: 'event_log_query', tool: toolName, pinned: pin(named.data) }) : null;
  }
  if (toolName === 'browse_device_event_log') {
    const named = opts.eventLogs === true ? browseEventLogSchema.safeParse(input) : null;
    return named?.success ? Object.freeze({ kind: 'event_log_query', tool: toolName, pinned: pin(named.data) }) : null;
  }
  if (toolName === 'set_device_context') {
    const parsed = deviceContextSchema.safeParse(input);
    return parsed.success ? Object.freeze({ kind: 'device_context', tool: toolName, pinned: pin(parsed.data) }) : null;
  }
  return null;
}

/**
 * Whether a ceiling read just before the call runs still covers a read that was
 * classified earlier. Both gates ask it, so a consent withdrawn in between
 * applies to that very call.
 */
export function ceilingCoversUnattendedRead(
  ceiling: { unattendedReads?: boolean; unattendedEventLogs?: boolean },
  read: WispUnattendedRead,
): boolean {
  if (ceiling.unattendedReads !== true) return false;
  return read.kind !== 'event_log_query' || ceiling.unattendedEventLogs === true;
}
