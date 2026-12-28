import { redactLogFields, redactLogMessage, redactToolOutputFields } from './logRedaction';
import { scrubErrorFieldsDeep } from './aiToolErrors';
import { sanitizeUntrustedToolStdout, sanitizeUntrustedToolText, sanitizeUntrustedToolValue } from './aiInputSanitizer';
import { BARE_SECRET_PATTERNS } from './redactionPatterns';
import {
  PAGE_RESUME_KEY,
  pageResumeRowCount,
  readPageResume,
  resumePointAfter,
  type PageResume,
} from './aiToolPageResume';

// Re-exported for existing importers; the rule set lives in ./redactionPatterns.
export { BARE_SECRET_PATTERNS };

type CompactStats = {
  stringsTruncated: number;
  arraysTruncated: number;
  arrayItemsDropped: number;
  objectsTruncated: number;
  objectKeysDropped: number;
  depthLimited: number;
  sensitiveFieldsOmitted: number;
  /** A-W05 (D12): the guidance text for THIS tool's current paging shape. */
  sentinelHint: string;
};

type CompactConfig = {
  maxStringChars: number;
  maxArrayItems: number;
  maxObjectKeys: number;
  maxDepth: number;
  /**
   * Char budget for `stdout` string leaves specifically. Command output is the
   * payload the model is actually after (file listings, process lists), so it
   * gets a larger budget than generic string leaves — the old shared 1.5–2K cap
   * cut structured listings mid-JSON at ~2KB with no way to recover (#3093).
   */
  maxStdoutChars: number;
  /**
   * #11673: string leaves under these keys get the stdout budget, never less
   * than LONG_TEXT_MIN_CHARS — set per tool from LONG_TEXT_KEYS_BY_TOOL,
   * never on a tier itself.
   */
  longTextKeys?: ReadonlySet<string>;
};

/**
 * #11673: per tool, the keys whose text the model reads to answer and that
 * end with the conclusion, so the generic 1,500-char leaf cap cuts the part
 * it needs. `get_ai_agent_run`'s `summary` is a run's report (up to 2,000
 * chars, runLoop's RUN_SUMMARY_MAX_CHARS) with its next step last.
 */
const LONG_TEXT_KEYS_BY_TOOL: Readonly<Record<string, ReadonlySet<string>>> = {
  // #11966: `resultSummary` is a step's result, already compacted and bounded
  // (STEP_RESULT_MAX_CHARS, mcpActionStatus.ts) under the step's own tool. A
  // second cut here would drop the part the chat was asked about.
  get_ai_agent_run: new Set(['summary', 'resultSummary']),
};
/**
 * A long-text key never drops below this, even in the tighter tiers (where
 * stdout falls to 2,000 / 1,000): a whole run report is the point of reading
 * the run, so the tiers shrink the trace around it instead.
 */
const LONG_TEXT_MIN_CHARS = 2_000;

const DEFAULT_CONFIG: CompactConfig = {
  maxStringChars: 1_500,
  maxArrayItems: 60,
  maxObjectKeys: 60,
  maxDepth: 6,
  maxStdoutChars: 6_000,
};

/**
 * Progressively tighter budgets tried in order until the serialized result
 * fits MAX_TOOL_RESULT_CHARS. The final tier exists so structured command
 * output with long string items (event-log messages, service descriptions)
 * still lands as VALID JSON with its envelope and truncation marker intact —
 * without it those payloads fell through to the mid-string `preview` slice,
 * which is exactly the #3093 failure mode.
 */
const COMPACTION_TIERS: CompactConfig[] = [
  DEFAULT_CONFIG,
  { maxStringChars: 700, maxArrayItems: 20, maxObjectKeys: 20, maxDepth: 4, maxStdoutChars: 2_000 },
  { maxStringChars: 300, maxArrayItems: 10, maxObjectKeys: 15, maxDepth: 4, maxStdoutChars: 1_000 },
];

/**
 * The single chat-context budget for one tool result. EXPORTED because the
 * artifact capture hook (services/artifacts/toolResultCapture.ts) must fire on
 * exactly this threshold: a duplicated literal would drift the first time this
 * is tuned, and the capture would then either never fire or fire on results
 * that still fit.
 */
export const MAX_TOOL_RESULT_CHARS = 8_000;
const RAW_PREVIEW_CHARS = 2_000;

/**
 * A-W05 (Q3/fix 4): shrinks `text` in whole Unicode CODE POINTS (never
 * splitting a surrogate pair) until `JSON.stringify(text).length` — what the
 * window actually costs once escaped and quoted in the tool's response — is
 * at most `budgetChars`. A window sized purely by raw character count can
 * still be escape-heavy (control characters, backslashes cost up to 6x their
 * raw count once escaped) and blow the overall compaction budget, which
 * replaces the whole result with a digest and silently drops text the
 * caller was told (via its `nextOffset`/`stdoutNextOffset` sibling) it could
 * read. Each removed code point drops the escaped length by at least 1, so
 * this always terminates.
 */
export function shrinkToJsonBudget(text: string, budgetChars: number): string {
  let chars = Array.from(text);
  let escapedLength = JSON.stringify(chars.join('')).length;
  while (chars.length > 0 && escapedLength > budgetChars) {
    const overshoot = escapedLength - budgetChars;
    chars = chars.slice(0, Math.max(0, chars.length - overshoot));
    escapedLength = JSON.stringify(chars.join('')).length;
  }
  return chars.join('');
}
const STDOUT_TEXT_CHARS = 6_000;
const STDERR_TEXT_CHARS = 1_200;
const MAX_DISK_CANDIDATES = 60;
const MAX_DISK_LIST_ROWS = 30;
const REDACTED = '[REDACTED]';


function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Walkers that rebuild an object from a parsed tool result collect
// `[key, value]` pairs and return `Object.fromEntries(pairs)`, never
// `out[key] = value`. A JSON `"__proto__"` key is an own data property after
// `JSON.parse`; assigning it hits the inherited setter instead, which drops the
// key from the output and re-points the object's prototype at the value.
// `Object.fromEntries` creates own data properties in order (a repeated key
// keeps its first position and takes the last value, as assignment did), so
// the key is walked, fenced and serialized like any other.
type Entry = [string, unknown];

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

const TRUNCATION_MARKER_RE = /\n\.\.\.\[truncated (\d+) chars\]$/;

/**
 * Truncate a string leaf, appending an explicit `[truncated N chars]` marker.
 *
 * Idempotent across compaction passes: a string this function already cut
 * carries the marker, and a later pass with the same or a larger budget must
 * NOT re-truncate the (base + marker) result — that used to replace an honest
 * `[truncated 1500 chars]` with a false `[truncated 26 chars]` (the marker's
 * own overhang) and double-count stringsTruncated. When a tighter pass does
 * cut further, the reported count is cumulative from the original string.
 */
function truncateText(value: string, maxChars: number, stats: CompactStats): string {
  const marker = value.match(TRUNCATION_MARKER_RE);
  const priorOmitted = marker ? Number(marker[1]) : 0;
  const base = marker ? value.slice(0, marker.index) : value;
  if (base.length <= maxChars) return value;
  stats.stringsTruncated += 1;
  const omitted = base.length - maxChars + priorOmitted;
  return `${base.slice(0, maxChars)}\n...[truncated ${omitted} chars]`;
}

// A-W05 (D12): the guidance appended to a truncated ARRAY must be something the
// tool can honour. The hub injects the resolver (setToolPaginationHintResolver)
// so this module never imports the registry — importing aiToolNames here would
// pull the extension registry (Hono + Ajv) into every worker that imports this
// file for MAX_TOOL_RESULT_CHARS (#4086, workerEntrypointClosure contract) and
// would read an EMPTY map in any process that loads the compactor without the hub.
export type ToolPaginationHint = 'cursor' | 'limit' | 'none';
export const SENTINEL_HINTS: Readonly<Record<ToolPaginationHint, string>> = {
  cursor: 'Call again with the nextCursor value',
  limit: 'Pass a smaller limit or add filters',
  none: 'Narrow the query with filters',
};
const LEGACY_SENTINEL_HINT = 'Use pagination or the REST API';
let paginationHintResolver: (toolName: string) => ToolPaginationHint = () => 'none';
export function setToolPaginationHintResolver(resolver: (toolName: string) => ToolPaginationHint): void {
  paginationHintResolver = resolver;
}
// Q8: the resolver is injected by the tool hub and must never crash the
// compactor — a hub that has not installed a resolver yet (or one whose
// resolver throws) degrades to 'none' rather than losing the tool result.
function resolvePaginationHint(toolName: string): ToolPaginationHint {
  try {
    return paginationHintResolver(toolName);
  } catch {
    return 'none';
  }
}
function escapeForRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
// #3521: the in-band marker appended to a truncated ARRAY, mirroring the string
// `[truncated N chars]` marker. The ANCHORED regex matches only our exact
// canonical marker, so a re-compaction pass recognizes its own marker (staying
// idempotent) without misclassifying a legitimate trailing string that merely
// begins similarly. Accepts every hint text ever emitted, including the
// pre-A-W05 legacy one, so already-persisted payloads still round-trip.
const ARRAY_SENTINEL_RE = new RegExp(
  `^\\.\\.\\.\\[truncated: (\\d+) more items omitted\\. (?:${[LEGACY_SENTINEL_HINT, ...Object.values(SENTINEL_HINTS)].map(escapeForRegExp).join('|')})\\]$`,
);

function arrayTruncationSentinel(dropped: number, hint: string): string {
  return `...[truncated: ${dropped} more items omitted. ${hint}]`;
}

// #7131: how many items an array keeps when it is cut off purely by DEPTH
// (as opposed to the ordinary maxArrayItems cutoff, which already has its own,
// usually much larger, budget). Small on purpose — the point of this path is
// to keep the compaction lever real: an array at the depth ceiling is exactly
// what let a near-budget payload (e.g. a default get_fleet_health page with
// includeTopIssues) fit at a looser tier instead of falling through to a
// tighter one that drops whole object keys. Keeping every item whole would
// give up that lever for no size savings.
const DEPTH_LIMIT_ARRAY_KEEP = 2;
// Above this many characters, a single item is no longer "small" enough to
// keep whole at the depth ceiling (nothing below this point can recurse to
// truncate its own strings/nested structures) — reduce it to a short preview
// instead of letting one oversized leaf blow the tier's budget.
const DEPTH_LIMIT_ITEM_PREVIEW_CHARS = 150;

function shallowGistAtDepthLimit(item: unknown, config: CompactConfig, stats: CompactStats): unknown {
  // A primitive (string/number/boolean/null) still needs its OWN cap here —
  // this path replaces the normal recursive compactValue call for these
  // items, so nothing else will apply the ordinary maxStringChars budget to
  // it. Without this, a single oversized string element at the depth
  // ceiling (a long log line, message field — not just object-shaped items
  // like topIssues) would be kept whole and unbounded, defeating the size
  // guarantee the depth ceiling exists to provide.
  if (typeof item === 'string') return truncateText(item, config.maxStringChars, stats);
  if (item === null || typeof item !== 'object') return item;
  const serialized = safeStringify(item);
  if (serialized.length <= DEPTH_LIMIT_ITEM_PREVIEW_CHARS) return item;
  return `${serialized.slice(0, DEPTH_LIMIT_ITEM_PREVIEW_CHARS)}…[truncated at depth limit]`;
}

/**
 * A-W05 (Q3): a character window a tool sized deliberately — `text` paired
 * with `nextOffset`/`hasMore` (e.g. `read_artifact`), or `stdout`/`stderr`
 * paired with `stdoutNextOffset`/`stderrNextOffset` (e.g.
 * `get_script_execution`) — is already a bounded chunk. Generic string/array
 * compaction must never re-cut it: a mid-window truncation would silently
 * drop text the tool told the model it could read at `nextOffset`, and the
 * model would never know to re-request it. Recognised structurally by the
 * sibling key, not by tool name, so it applies to every current and future
 * window-shaped tool without a name list here.
 */
const WINDOW_SIBLING_KEY: Readonly<Record<string, string>> = {
  text: 'nextOffset',
  stdout: 'stdoutNextOffset',
  stderr: 'stderrNextOffset',
};

function isCharacterWindowField(key: string, container: Record<string, unknown>): boolean {
  const sibling = WINDOW_SIBLING_KEY[key];
  return sibling !== undefined && sibling in container;
}

// Prior omitted count if `value` is exactly our marker, else null. Used to carry
// the count forward across a tighter re-compaction (mirrors truncateText's
// priorOmitted), so the marker reports the TOTAL omitted from the original input.
function priorArrayOmitted(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = ARRAY_SENTINEL_RE.exec(value);
  return match ? Number(match[1]) : null;
}

export function redactAiToolOutputText(value: string): string {
  return BARE_SECRET_PATTERNS.reduce(
    (current, pattern) => current.replace(pattern, REDACTED),
    redactLogMessage(value),
  );
}

/**
 * Deep-redact known-sensitive keys from a tool-call INPUT before it is persisted
 * to `ai_messages.tool_input` (SR5-16).
 *
 * Tool schemas invite plaintext secrets — e.g. `manage_backup_configs`
 * `providerConfig.accessKey` / `secretKey` — and the streaming manager persists
 * `block.input` UNCONDITIONALLY, even for a call the user later denies. That put
 * cleartext credentials in the transcript, readable by anyone who could load the
 * session. This is the single chokepoint that keeps them out: it runs
 * `redactLogFields` (the shared deep key-based redactor — masks values for keys
 * matching password/token/secret/*key/clientSecret/connectionString/… and also
 * scrubs inline `key=value` secrets in string leaves) over EVERY tool's input as
 * defense-in-depth, rather than relying on per-tool allow/deny lists.
 */
export function redactSensitiveToolInput(
  input: Record<string, unknown>,
): Record<string, unknown> {
  const redacted = redactLogFields(input);
  return isRecord(redacted) ? redacted : {};
}

/**
 * Read-side companion for historical JSONB rows. Unlike the write-side helper,
 * this preserves null/array/scalar legacy shapes while applying the same deep
 * key and inline-secret redaction before an admin response is serialized.
 */
export function redactPersistedToolInput(input: unknown): unknown {
  return redactLogFields(input);
}

function clampInteger(value: unknown, defaultValue: number, min: number, max: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return defaultValue;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}

function compactValue(
  value: unknown,
  stats: CompactStats,
  config: CompactConfig,
  depth = 0,
  keyHint = ''
): unknown {
  if (
    value === null ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }

  if (typeof value === 'string') {
    // stdout carries the command output the model asked for — give it the
    // dedicated (larger) budget instead of the generic leaf cap (#3093), and
    // so does a tool's registered long-text key (#11673).
    const maxChars = keyHint === 'stdout'
      ? config.maxStdoutChars
      : config.longTextKeys?.has(keyHint) === true
        ? Math.max(config.maxStdoutChars, LONG_TEXT_MIN_CHARS)
        : config.maxStringChars;
    return truncateText(value, maxChars, stats);
  }

  if (depth >= config.maxDepth) {
    stats.depthLimited += 1;
    return '[truncated: max depth reached]';
  }

  if (Array.isArray(value)) {
    // #3521: a truncated array used to be `.slice()`d with only a buried
    // `_chat.arrayItemsDropped` stat — the array itself reads as a complete,
    // plausible list, so it silently misrepresents state. Append an in-band
    // marker element (mirroring the string `...[truncated N chars]` marker) at
    // the point of loss. It is a JSON string, so the array stays valid JSON.
    //
    // Idempotence: if this array already carries our marker (e.g. output that is
    // ever re-compacted), strip it first so the synthetic element is not counted
    // as a real item nor re-truncated in place; re-emit or refresh it below.
    const priorOmitted = value.length > 0 ? priorArrayOmitted(value[value.length - 1]) : null;
    const items = priorOmitted !== null ? value.slice(0, -1) : value;
    // #7131: this array's ITEMS would land exactly at the depth ceiling
    // (depth + 1 >= maxDepth). Recursing into them normally hits the generic
    // depth check above and replaces EVERY item with the opaque
    // `[truncated: max depth reached]` marker — for a small list of small
    // objects (e.g. get_fleet_health's devices[].topIssues[]
    // {type,count,severity,lastOccurrence}), that throws away exactly the
    // content a caller asked for, and reads as "no issues" rather than
    // "truncated". Bound it the same way the ordinary array-length cutoff
    // below does instead: keep a couple of items (whole, when small; a short
    // preview otherwise) and mark what didn't fit.
    const atItemDepthCeiling = depth + 1 >= config.maxDepth;
    const compacted = atItemDepthCeiling
      ? items.slice(0, DEPTH_LIMIT_ARRAY_KEEP).map((item) => shallowGistAtDepthLimit(item, config, stats))
      : items
          .slice(0, config.maxArrayItems)
          .map((item) => compactValue(item, stats, config, depth + 1));
    if (atItemDepthCeiling && items.length > compacted.length) {
      stats.depthLimited += 1;
      stats.arraysTruncated += 1;
      const dropped = items.length - compacted.length;
      stats.arrayItemsDropped += dropped;
      compacted.push(arrayTruncationSentinel((priorOmitted ?? 0) + dropped, stats.sentinelHint));
      return compacted;
    }
    const droppedThisPass = items.length - config.maxArrayItems;
    if (droppedThisPass > 0) {
      stats.arraysTruncated += 1;
      stats.arrayItemsDropped += droppedThisPass;
      // Marker reports the CUMULATIVE omission from the original input, so a
      // tighter re-compaction of already-marked output doesn't understate it.
      compacted.push(arrayTruncationSentinel((priorOmitted ?? 0) + droppedThisPass, stats.sentinelHint));
    } else if (priorOmitted !== null) {
      // Already-truncated upstream and still fits — preserve the existing count
      // rather than silently dropping the "more omitted" signal.
      compacted.push(arrayTruncationSentinel(priorOmitted, stats.sentinelHint));
    }
    return compacted;
  }

  if (isRecord(value)) {
    const entries = Object.entries(value);
    if (entries.length > config.maxObjectKeys) {
      stats.objectsTruncated += 1;
      stats.objectKeysDropped += entries.length - config.maxObjectKeys;
    }

    const output: Entry[] = [];
    for (const [key, itemValue] of entries.slice(0, config.maxObjectKeys)) {
      // Q3: a character window the tool sized deliberately — pass through
      // untouched rather than re-truncating it against the generic string cap.
      if (typeof itemValue === 'string' && isCharacterWindowField(key, value)) {
        output.push([key, itemValue]);
        continue;
      }
      output.push([key, compactValue(itemValue, stats, config, depth + 1, key)]);
    }
    return Object.fromEntries(output);
  }

  return String(value);
}

function tryParseJson(raw: string): unknown | null {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function pruneLargeList(value: unknown, maxItems: number): { items: unknown[]; dropped: number } {
  const rows = asArray(value);
  if (rows.length <= maxItems) return { items: rows, dropped: 0 };
  return { items: rows.slice(0, maxItems), dropped: rows.length - maxItems };
}

function compactDiskUsagePayload(payload: Record<string, unknown>, stats: CompactStats): Record<string, unknown> {
  const output = { ...payload };

  const snapshot = isRecord(output.snapshot) ? { ...output.snapshot } : null;
  if (snapshot) {
    for (const key of [
      'topLargestFiles',
      'topLargestDirectories',
      'oldDownloads',
      'unrotatedLogs',
      'trashUsage',
      'duplicateCandidates',
      'errors',
    ]) {
      const { items, dropped } = pruneLargeList(snapshot[key], MAX_DISK_LIST_ROWS);
      snapshot[key] = items;
      if (dropped > 0) {
        stats.arraysTruncated += 1;
        stats.arrayItemsDropped += dropped;
      }
    }
    output.snapshot = snapshot;
  }

  const cleanupPreview = isRecord(output.cleanupPreview) ? { ...output.cleanupPreview } : null;
  if (cleanupPreview) {
    const candidates = asArray(cleanupPreview.candidates ?? cleanupPreview.topCandidates);
    const limit = clampInteger(
      cleanupPreview.maxCandidates,
      MAX_DISK_CANDIDATES,
      1,
      200
    );
    const { items, dropped } = pruneLargeList(candidates, limit);

    cleanupPreview.topCandidates = items;
    cleanupPreview.candidates = items;
    cleanupPreview.returnedCandidateCount = items.length;
    cleanupPreview.totalCandidateCount = clampInteger(
      cleanupPreview.candidateCount ?? candidates.length,
      candidates.length,
      0,
      Number.MAX_SAFE_INTEGER
    );
    cleanupPreview.truncatedCandidateCount = Math.max(0, dropped);
    delete cleanupPreview.maxCandidates;

    if (dropped > 0) {
      stats.arraysTruncated += 1;
      stats.arrayItemsDropped += dropped;
    }
    output.cleanupPreview = cleanupPreview;
  }

  return output;
}

function compactDiskCleanupPayload(payload: Record<string, unknown>, stats: CompactStats): Record<string, unknown> {
  const output = { ...payload };
  const candidates = asArray(output.candidates);
  if (candidates.length === 0) return output;

  const limit = clampInteger(output.maxCandidates, MAX_DISK_CANDIDATES, 1, 200);
  const { items, dropped } = pruneLargeList(candidates, limit);

  output.candidates = items;
  output.returnedCandidateCount = items.length;
  output.totalCandidateCount = clampInteger(
    output.candidateCount ?? candidates.length,
    candidates.length,
    0,
    Number.MAX_SAFE_INTEGER
  );
  output.truncatedCandidateCount = Math.max(0, dropped);
  delete output.maxCandidates;

  if (dropped > 0) {
    stats.arraysTruncated += 1;
    stats.arrayItemsDropped += dropped;
  }

  return output;
}

function mergeStats(target: CompactStats, source: CompactStats): void {
  target.stringsTruncated += source.stringsTruncated;
  target.arraysTruncated += source.arraysTruncated;
  target.arrayItemsDropped += source.arrayItemsDropped;
  target.objectsTruncated += source.objectsTruncated;
  target.objectKeysDropped += source.objectKeysDropped;
  target.depthLimited += source.depthLimited;
  target.sensitiveFieldsOmitted += source.sensitiveFieldsOmitted;
}

function statsShowTruncation(stats: CompactStats): boolean {
  return (
    stats.stringsTruncated > 0 ||
    stats.arraysTruncated > 0 ||
    stats.objectsTruncated > 0 ||
    stats.depthLimited > 0
  );
}

/**
 * Guidance appended to compacted command output so the model can actually
 * recover the rest instead of re-issuing blind variants of the same command
 * (#3093 — each retry costs a fresh approval, compounding approval fatigue).
 *
 * Both notes must stay under the tightest tier's maxStringChars (300) or the
 * final compaction pass will cut the guidance itself. Parameter claims are
 * verified against the agent handlers (processes.go, eventlogs.go, fileops.go):
 * event_logs_query has NO search param and its page is hard-capped at 20;
 * file_list has no paging at all — only path + limit.
 */
const COMMAND_PAGING_NOTE =
  'Output compacted to fit chat budget. Page/filter via payload: ' +
  'list_processes {page, limit<=500, search, sortBy}; ' +
  'event_logs_query {page<=20, limit<=500, logName, level, source, eventId}; ' +
  'file_list: no paging - narrow path or raise limit (<=5000).';

const COMMAND_TEXT_TRUNCATION_NOTE =
  'Long text fields were shortened (see [truncated N chars] markers). ' +
  'Paging will not recover them; issue a narrower command instead ' +
  '(e.g. file_read a specific file, or event_logs_query filtered by eventId/source).';

// Keys this function already curates explicitly — everything else on a
// command-shaped payload is passed through by the loop at the bottom (Q3),
// so a future window tool's `stdoutNextOffset`/`stdoutHasMore`/`stderrTruncated`
// siblings are never silently dropped just because this allowlist predates them.
const COMMAND_STYLE_HANDLED_KEYS = new Set([
  'status', 'exitCode', 'durationMs', 'error', 'stdout', 'stdoutChars', 'stderr', 'stderrChars', 'data',
]);

/**
 * A `stdoutChars`/`stderrChars` already on the payload: set by an earlier
 * pass of `compactCommandStylePayload` over the same result (#10411), so it
 * counts the text before that pass truncated it — re-counting the truncated
 * string would understate what the tool returned.
 */
function priorCharCount(value: unknown, textChars = 0): number | undefined {
  // Never smaller than the text in hand: a count below it cannot describe that
  // text's original, so a payload-supplied value cannot understate the output.
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= textChars ? value : undefined;
}

function compactCommandStylePayload(
  payload: Record<string, unknown>,
  stats: CompactStats,
  config: CompactConfig,
): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const key of ['status', 'exitCode', 'durationMs', 'error']) {
    if (payload[key] !== undefined) output[key] = payload[key];
  }

  if (typeof payload.stdout === 'string') {
    // Structured commands (list_processes, file_list, event logs, services…)
    // return their whole response as JSON in `stdout`. Blind char-truncation
    // used to cut that JSON mid-string at ~2KB, destroying the trailing
    // envelope fields (total/page/truncated) the model needed to page (#3093).
    // Compact it structurally instead: keep the envelope, drop excess list
    // items, and report exactly what was dropped plus how to fetch more.
    const parsedStdout = tryParseJson(payload.stdout);
    if (parsedStdout !== null && typeof parsedStdout === 'object') {
      const stdoutStats = emptyStats();
      // The key-based redactor ran while stdout was still a string leaf, where
      // its assignment regex cannot match JSON's `"password":"x"` syntax. The
      // parsed structure is the first (and only) place key-based redaction can
      // see these fields — without this, credentials in structured command
      // output (service configs, env dumps) reach the model and the persisted
      // transcript verbatim.
      const redactedStdout = redactToolOutputFields(parsedStdout, redactAiToolOutputText);
      const compactedStdout = compactValue(redactedStdout, stdoutStats, {
        ...config,
        maxArrayItems: Math.min(config.maxArrayItems, 50),
      });
      output.stdout = compactedStdout;
      output.stdoutChars = payload.stdout.length;
      if (stdoutStats.arrayItemsDropped > 0) {
        // Items were dropped from a list — paging/filtering can recover them.
        output.stdoutTruncation = {
          itemsDropped: stdoutStats.arrayItemsDropped,
          note: COMMAND_PAGING_NOTE,
        };
      } else if (statsShowTruncation(stdoutStats)) {
        // Only string/depth cuts — paging would re-fetch the same shortened
        // fields and burn an approval for nothing; steer to narrower commands.
        output.stdoutTruncation = {
          itemsDropped: 0,
          note: COMMAND_TEXT_TRUNCATION_NOTE,
        };
      }
      mergeStats(stats, stdoutStats);
    } else if (isCharacterWindowField('stdout', payload)) {
      // Q3: the tool already sized this window (e.g. get_script_execution's
      // stdoutOffset/stdoutMaxChars) — never re-truncate it against the
      // generic stdout budget, or nextOffset would skip text the model
      // never actually saw.
      output.stdout = redactAiToolOutputText(payload.stdout);
      output.stdoutChars = payload.stdout.length;
    } else {
      output.stdout = truncateText(redactAiToolOutputText(payload.stdout), config.maxStdoutChars, stats);
      output.stdoutChars = priorCharCount(payload.stdoutChars, payload.stdout.length) ?? payload.stdout.length;
    }
  } else if (payload.stdout !== undefined && payload.stdout !== null) {
    // #10411: a structured stdout that an EARLIER pass of this function
    // already parsed into an object. The chat handler compacts a result for
    // the model and postToolUse compacts that same string again before
    // persisting the tool_result row; skipping a non-string stdout here (it
    // is a handled key, so the passthrough loop below skips it too) left the
    // transcript with {status, exitCode, commandId} while the model had read
    // the output. Keep it, bounded and redacted exactly as on the first pass.
    const redactedStdout = redactToolOutputFields(payload.stdout, redactAiToolOutputText);
    output.stdout = compactValue(redactedStdout, stats, {
      ...config,
      maxArrayItems: Math.min(config.maxArrayItems, 50),
    });
    const priorChars = priorCharCount(payload.stdoutChars);
    if (priorChars !== undefined) output.stdoutChars = priorChars;
  }

  if (typeof payload.stderr === 'string') {
    if (isCharacterWindowField('stderr', payload)) {
      output.stderr = redactAiToolOutputText(payload.stderr);
    } else {
      output.stderr = truncateText(
        redactAiToolOutputText(payload.stderr),
        Math.min(STDERR_TEXT_CHARS, config.maxStdoutChars),
        stats,
      );
    }
    output.stderrChars = priorCharCount(payload.stderrChars, payload.stderr.length) ?? payload.stderr.length;
  }

  if (payload.data !== undefined) {
    output.data = compactValue(payload.data, stats, {
      ...config,
      maxArrayItems: Math.min(config.maxArrayItems, 40),
      maxObjectKeys: Math.min(config.maxObjectKeys, 40),
      maxStringChars: Math.min(config.maxStringChars, 1_000),
    });
  }

  // `output` holds only the fixed keys set above; the payload's other keys
  // follow them in order (one that repeats a fixed key overwrites its value in
  // place, as assignment did).
  const passthrough: Entry[] = Object.entries(output);
  for (const [key, value] of Object.entries(payload)) {
    if (COMMAND_STYLE_HANDLED_KEYS.has(key)) continue;
    if (typeof value === 'string' && isCharacterWindowField(key, payload)) {
      passthrough.push([key, redactAiToolOutputText(value)]);
      continue;
    }
    passthrough.push([key, compactValue(value, stats, config, 0, key)]);
  }

  return Object.fromEntries(passthrough);
}

function emptyStats(): CompactStats {
  return {
    stringsTruncated: 0,
    arraysTruncated: 0,
    arrayItemsDropped: 0,
    objectsTruncated: 0,
    objectKeysDropped: 0,
    depthLimited: 0,
    sensitiveFieldsOmitted: 0,
    sentinelHint: SENTINEL_HINTS.none,
  };
}

function looksLikeScriptBody(value: string): boolean {
  if (value.length >= 300) return true;
  return /(^#!|\bfunction\b|\bparam\s*\(|\bWrite-Host\b|\bInvoke-|\bGet-|\bSet-|\$\w+|\bsudo\b|\bapt-get\b|\bNew-Object\b)/i.test(value);
}

function shouldOmitScriptText(toolName: string, key: string, value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  const normalizedKey = key.replace(/[_-]/g, '').toLowerCase();
  const scriptTool = /script/i.test(toolName);

  if (normalizedKey === 'scriptcontent' || normalizedKey === 'scriptbody') return true;
  if (toolName === 'get_script_details' && normalizedKey === 'content') return true;
  if (toolName === 'apply_script_code' && normalizedKey === 'code') return true;
  if (scriptTool && ['content', 'code', 'source'].includes(normalizedKey) && looksLikeScriptBody(value)) return true;

  return false;
}

function sanitizeToolPayloadValue(
  toolName: string,
  value: unknown,
  stats: CompactStats,
  depth = 0,
  keyHint = '',
): unknown {
  if (typeof value === 'string') {
    const redacted = redactAiToolOutputText(value);
    if (['stdout', 'stderr'].includes(keyHint.toLowerCase())) {
      // JSON stdout is structured command output — leave it whole here so
      // compactCommandStylePayload can compact it structurally instead of
      // cutting the JSON mid-string (#3093). It stays bounded either way:
      // the compaction pipeline's compactValue pass caps stdout leaves at
      // maxStdoutChars and the overall result at MAX_TOOL_RESULT_CHARS.
      if (keyHint.toLowerCase() === 'stdout') {
        const parsed = tryParseJson(redacted);
        if (parsed !== null && typeof parsed === 'object') return redacted;
        return truncateText(redacted, STDOUT_TEXT_CHARS, stats);
      }
      return truncateText(redacted, STDERR_TEXT_CHARS, stats);
    }
    return redacted;
  }

  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (depth >= DEFAULT_CONFIG.maxDepth + 2) {
    stats.depthLimited += 1;
    return '[truncated: max depth reached]';
  }

  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeToolPayloadValue(toolName, entry, stats, depth + 1));
  }

  if (!isRecord(value)) return value;

  const output: Entry[] = [];
  for (const [key, entry] of Object.entries(value)) {
    if (shouldOmitScriptText(toolName, key, entry)) {
      output.push([`${key}Omitted`, true], [`${key}Chars`, entry.length]);
      stats.sensitiveFieldsOmitted += 1;
      continue;
    }
    // Q3: a character window the tool sized deliberately — redact but never
    // truncate it in this pre-pass (compactCommandStylePayload / compactValue
    // apply the same rule for the shaping pass that follows).
    if (typeof entry === 'string' && isCharacterWindowField(key, value)) {
      output.push([key, redactAiToolOutputText(entry)]);
      continue;
    }
    output.push([key, sanitizeToolPayloadValue(toolName, entry, stats, depth + 1, key)]);
  }
  return Object.fromEntries(output);
}

const MAX_SYSTEM_CLEANUP_ACTIONS = 40;
const MAX_SYSTEM_CLEANUP_OUTPUT_TAIL = 2_000;

/**
 * `system_cleanup` has two result shapes behind one tool name: the `list`
 * catalog (`{ catalog: { actions: [...] } }`) and the `run` report
 * (`{ actions: [{ outputTail }], volumes, freedBytes }`). Both are pruned here;
 * the numbers an answer is actually built from — freedBytes, status, exitCode,
 * estimates — are never dropped, only the prose is.
 */
function compactSystemCleanupPayload(payload: Record<string, unknown>, stats: CompactStats): Record<string, unknown> {
  const output = { ...payload };

  const catalog = isRecord(output.catalog) ? { ...output.catalog } : null;
  if (catalog) {
    const actions = asArray(catalog.actions);
    const { items, dropped } = pruneLargeList(actions, MAX_SYSTEM_CLEANUP_ACTIONS);
    catalog.actions = items;
    catalog.returnedActionCount = items.length;
    catalog.totalActionCount = actions.length;
    catalog.truncatedActionCount = Math.max(0, dropped);
    if (dropped > 0) {
      stats.arraysTruncated += 1;
      stats.arrayItemsDropped += dropped;
    }
    output.catalog = catalog;
  }

  const runActions = asArray(output.actions);
  if (runActions.length > 0) {
    output.actions = runActions.map((entry) => {
      if (!isRecord(entry)) return entry;
      const tail = entry.outputTail;
      if (typeof tail !== 'string' || tail.length <= MAX_SYSTEM_CLEANUP_OUTPUT_TAIL) return entry;
      // Q8: this is a per-row STRING tail truncation, not an array-item drop —
      // no items left the `actions` array. Counting it as arrayItemsDropped
      // would make the compactor tell the model to page/narrow-filter for a
      // shortened field paging can never recover, so it is tracked as a
      // string truncation instead (the same bucket `truncateText` uses).
      stats.stringsTruncated += 1;
      return {
        ...entry,
        outputTail: tail.slice(-MAX_SYSTEM_CLEANUP_OUTPUT_TAIL),
        outputTailTruncated: true,
      };
    });
  }

  return output;
}

/**
 * #7968: `compactValue` keeps only the first N keys of an object (as few as 15),
 * and the `device` projection lists osVersion/agentVersion/status/lastSeenAt
 * 20th-31st. Hoist the fields an operator needs first so they survive every tier.
 */
const DEVICE_CORE_KEYS = [
  'id', 'hostname', 'displayName', 'osType', 'osVersion', 'status',
  'lastSeenAt', 'agentVersion', 'siteName', 'orgId', 'siteId',
] as const;

function hoistDeviceCoreFields(parsed: Record<string, unknown>): Record<string, unknown> {
  const device = parsed.device;
  if (!isRecord(device)) return parsed;
  // Own-key checks and a Set, not `in`: `in` also sees Object.prototype
  // members, so a device key named `__proto__` or `toString` would be dropped
  // as "already set".
  const reordered: Entry[] = DEVICE_CORE_KEYS.filter((k) => Object.hasOwn(device, k)).map((k): Entry => [k, device[k]]);
  const hoisted = new Set(reordered.map(([k]) => k));
  for (const [k, v] of Object.entries(device)) {
    if (!hoisted.has(k)) reordered.push([k, v]);
  }
  return { ...parsed, device: Object.fromEntries(reordered) };
}

function applyToolSpecificCompaction(
  toolName: string,
  parsed: unknown,
  stats: CompactStats,
  config: CompactConfig
): unknown {
  if (!isRecord(parsed)) return parsed;

  if (toolName === 'get_device_details') {
    return hoistDeviceCoreFields(parsed);
  }

  if (toolName === 'analyze_disk_usage') {
    return compactDiskUsagePayload(parsed, stats);
  }

  if (toolName === 'disk_cleanup') {
    return compactDiskCleanupPayload(parsed, stats);
  }

  if (toolName === 'system_cleanup') {
    return compactSystemCleanupPayload(parsed, stats);
  }

  if (toolName === 'get_incident_timeline' || toolName === 'generate_incident_report') {
    return keepNewestTimelineEntries(parsed, stats, config);
  }

  const looksLikeCommandResult = (
    'status' in parsed &&
    (
      'stdout' in parsed ||
      'stderr' in parsed ||
      'data' in parsed ||
      'exitCode' in parsed
    )
  );

  if (looksLikeCommandResult) {
    return compactCommandStylePayload(parsed, stats, config);
  }

  // Fleet tools: compact large arrays in standard list/data responses
  const fleetListTools = [
    'manage_deployments', 'manage_patches',
    'manage_groups', 'manage_maintenance_windows', 'manage_automations',
    'manage_alert_rules', 'manage_service_monitors', 'generate_report',
    'list_configuration_policies', 'get_configuration_policy', 'configuration_policy_compliance',
    'query_monitors', 'manage_monitors', 'get_service_monitoring_status',
  ];
  if (fleetListTools.includes(toolName)) {
    return compactFleetPayload(parsed, stats);
  }

  return parsed;
}

/** The timeline is in the order of time, and the generic cut keeps the head of a list: here the tail is what matters. */
function keepNewestTimelineEntries(payload: Record<string, unknown>, stats: CompactStats, config: CompactConfig): Record<string, unknown> {
  const entries = asArray(payload.timeline);
  const dropped = entries.length - config.maxArrayItems;
  if (dropped <= 0) return payload;
  stats.arraysTruncated += 1;
  stats.arrayItemsDropped += dropped;
  const older = typeof payload.olderTimelineEntries === 'number' ? payload.olderTimelineEntries : 0;
  return { ...payload, timeline: entries.slice(dropped), olderTimelineEntries: older + dropped };
}

function compactFleetPayload(payload: Record<string, unknown>, stats: CompactStats): Record<string, unknown> {
  const output = { ...payload };
  const listKeys = [
    'policies', 'deployments', 'patches', 'groups', 'windows',
    'automations', 'rules', 'channels', 'reports', 'runs',
    'devices', 'members', 'log', 'data', 'activeWindows',
    'history',
  ];
  for (const key of listKeys) {
    if (Array.isArray(output[key])) {
      const { items, dropped } = pruneLargeList(output[key], 40);
      output[key] = items;
      if (dropped > 0) {
        stats.arraysTruncated += 1;
        stats.arrayItemsDropped += dropped;
        output[`${key}Dropped`] = dropped;
      }
    }
  }
  return output;
}

function appendChatMeta(result: unknown, stats: CompactStats, originalChars: number): unknown {
  const hasTruncation = (
    stats.stringsTruncated > 0 ||
    stats.arraysTruncated > 0 ||
    stats.objectsTruncated > 0 ||
    stats.depthLimited > 0
    || stats.sensitiveFieldsOmitted > 0
  );
  if (!hasTruncation) return result;

  // A-W05 (D12/Q8): nextStep is guidance the model can act on by re-calling the
  // tool differently, so it only fires when real ARRAY ITEMS were dropped
  // (arraysTruncated / arrayItemsDropped) — never for a string-tail cut alone
  // (e.g. system_cleanup's outputTail), which paging or narrower filters
  // cannot recover.
  const hasArrayTruncation = stats.arraysTruncated > 0 || stats.arrayItemsDropped > 0;

  const meta: Record<string, unknown> = {
    outputCompacted: true,
    originalChars,
    stringsTruncated: stats.stringsTruncated,
    arraysTruncated: stats.arraysTruncated,
    arrayItemsDropped: stats.arrayItemsDropped,
    objectsTruncated: stats.objectsTruncated,
    objectKeysDropped: stats.objectKeysDropped,
    depthLimited: stats.depthLimited,
    sensitiveFieldsOmitted: stats.sensitiveFieldsOmitted,
  };
  if (hasArrayTruncation) {
    meta.nextStep = stats.sentinelHint;
  }

  if (isRecord(result)) {
    return { ...result, _chat: meta };
  }

  return { value: result, _chat: meta };
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify({ error: 'Failed to serialize tool output for chat' });
  }
}

/**
 * Shrink a tool result to something a chat turn can carry, and mark it honestly.
 *
 * Three outcomes, and a programmatic consumer has to be able to tell them apart
 * (#3329 — a poller silently stored a digest as if it were a record):
 *
 * 1. **Result fits** — returned verbatim.
 * 2. **Result was compacted but the data survived** — the payload keeps its own
 *    shape (`logs`, `alerts`, …) and gains a `_chat` note describing what was
 *    trimmed. Rows are still there; keep reading them.
 * 3. **Result could not be made to fit** — the payload is REPLACED by a digest
 *    (`summary`/`preview`) that contains no rows at all.
 *
 * `summarized: true` is set on outcome 3 only, and is the supported way to
 * detect it. Do NOT branch on the presence of `_chat`: it is also present in
 * outcome 2, where the rows are intact and must be consumed — `manage_alerts`
 * in particular returns `_chat` right next to a real `alerts` array.
 */
/**
 * The shape `captureLargeToolResult` returns for an oversized result
 * (execution-plane spec §5.2): an opaque handle with raw previews, plus the
 * tool's own result, which is then compacted here exactly as it would have been
 * without the capture. Recognised STRUCTURALLY (handle + compacted string), not
 * by the presence of an `artifact` key, so a tool that legitimately returns
 * `{ artifact: … }` is untouched.
 */
// A-W05 (Task 0): when a payload cannot be made to fit and is replaced by the
// row-less digest below, the model loses the array it was reading — but it
// must NOT also lose the paging envelope, or it has no way to continue. These
// are the top-level SCALAR paging keys every shaped list/keyset tool emits
// (see aiToolPagination.ts's pageEnvelope/keysetEnvelope). Read from the
// already-redacted/sanitized payload so a key the redactor wiped stays wiped.
// Fix 4c: `nextOffset`/`stdoutNextOffset`/`stderrNextOffset`/`stdoutHasMore`
// are the continuation state for a character-window tool (read_artifact,
// get_script_execution) — without them, a digest that replaces the payload
// also strands the model with no way to resume the window it was reading.
const PAGING_ENVELOPE_KEYS = [
  'total', 'totalMode', 'showing', 'limit', 'offset', 'hasMore', 'nextCursor', 'count',
  'nextOffset', 'stdoutNextOffset', 'stderrNextOffset', 'stdoutHasMore',
] as const;
function extractPagingEnvelope(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {};
  const out: Record<string, unknown> = {};
  for (const key of PAGING_ENVELOPE_KEYS) {
    if (!(key in value)) continue;
    const v = (value as Record<string, unknown>)[key];
    if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[key] = v;
    }
  }
  return out;
}

/**
 * #10385: split the page-resume descriptor (aiToolPageResume.ts) off a tool
 * result. It is ALWAYS removed — it is compaction input, never model output —
 * and returned only when well-formed.
 */
function takePageResume(value: unknown): { payload: unknown; resume: PageResume | null; malformed: boolean } {
  if (!isRecord(value) || !(PAGE_RESUME_KEY in value)) return { payload: value, resume: null, malformed: false };
  const { [PAGE_RESUME_KEY]: descriptor, ...payload } = value;
  const resume = readPageResume(descriptor);
  return { payload, resume, malformed: resume === null };
}

/** Row count of the page the tool built, or null if it no longer matches the descriptor. */
function pagedRowCount(source: unknown, resume: PageResume): number | null {
  if (!isRecord(source)) return null;
  const rows = source[resume.key];
  if (!Array.isArray(rows) || rows.length !== pageResumeRowCount(resume)) return null;
  return rows.length;
}

/**
 * #10385: compaction cut the paged row array, so the tool's `nextCursor` /
 * `showing` / `hasMore` describe rows the model never received — following the
 * cursor would skip them, and a `hasMore: false` page offered no cursor at all.
 * Rewrite the envelope to describe what was actually kept: `nextCursor`
 * resumes right after the last kept row. `total` is the size of the whole
 * result set and stays as the tool reported it.
 */
function applyPageResume(compacted: unknown, original: number, resume: PageResume): unknown {
  if (!isRecord(compacted)) return compacted;
  const rows = compacted[resume.key];
  if (!Array.isArray(rows)) return compacted;
  const hasSentinel = rows.length > 0 && priorArrayOmitted(rows[rows.length - 1]) !== null;
  const kept = rows.length - (hasSentinel ? 1 : 0);
  if (kept >= original) return compacted;
  const counts = { showing: kept, ...(compacted.count === original ? { count: kept } : {}) };
  const next = resumePointAfter(resume, kept);
  // Past the tool's offset ceiling no cursor can reach the dropped rows (the
  // tool would clamp it back onto rows already shown). Correct the counts and
  // leave the tool's own continuation as it wrote it.
  if (next.kind === 'unreachable') return { ...compacted, ...counts };
  return { ...compacted, ...counts, hasMore: true, nextCursor: next.kind === 'cursor' ? next.cursor : null };
}

function warnUnusablePageResume(toolName: string, reason: 'malformed' | 'row_count_mismatch'): void {
  // Tool name and reason only. A tool that reshapes its rows after building
  // the envelope loses the cursor fix; this is how that gets noticed.
  console.warn('[AI] page-resume descriptor unusable; envelope left as the tool wrote it:', reason, 'tool:', toolName);
}

// #10385: a digest carries no rows, so the only lossless continuation is this
// same page position again, with fewer rows per call.
const DIGEST_RESUME_HINT = 'Call again with the nextCursor value and a smaller limit';
const DIGEST_RESTART_HINT = 'Call again with a smaller limit';

function asCaptureEnvelope(value: unknown): { artifact: Record<string, unknown>; compacted: string } | null {
  if (!isRecord(value)) return null;
  const { artifact, compacted } = value as Record<string, unknown>;
  if (typeof compacted !== 'string') return null;
  if (!isRecord(artifact) || typeof artifact.handle !== 'string') return null;
  if (Object.keys(value).length !== 2) return null;
  return { artifact, compacted };
}

/**
 * Registry of tools whose result carries raw, endpoint- or vendor-sourced
 * text — content the model must treat as data, never as instructions.
 * `aiToolOutput.ts` is the one chokepoint every `aiTools*.ts` result passes
 * through on its way into chat/act-mode context (see the error-scrub comment
 * above), so registering a tool's raw-text field names here is enough — the
 * tool handler itself does not need its own `sanitizeUntrustedToolText` call.
 *
 * Field NAME match, not a full JSON path: these results are homogeneous
 * arrays of rows (log lines, incidents) where the same raw-text key recurs
 * at every row. Matching stays scoped to the tools listed here, so it can
 * never reach an unrelated tool's identically-named field.
 *
 * Extend this list (rather than adding a per-file `wrapUntrustedData` call)
 * whenever a new tool surfaces free text collected from an endpoint, agent,
 * external vendor feed, or portal/email submission.
 */
export const RAW_TEXT_FIELDS_BY_TOOL: Readonly<Record<string, ReadonlySet<string>>> = {
  // Full-control W18 PR B (#6789): portal text is typed by MSP staff and shown to customers; recipient names and
  // emails are contacts. None becomes instructions.
  manage_org_portal_settings: new Set(['welcomeMessage', 'footerText', 'customCss', 'supportEmail', 'supportPhone', 'logoUrl', 'partnerInvoiceFooter', 'partnerLogoUrl', 'partnerName', 'partnerSupportEmail', 'partnerSupportPhone']),
  manage_report_recipients: new Set(['name', 'email']),
  // Full-control W16 PR A (#6786): the service name is the model's (and so a prompt's) text, echoed back; an
  // admission refusal's sentence, returned as `error`, can quote it.
  create_operator_task: new Set(['serviceName', 'error']),
  // Full-control W16 PR B (#6786): a design's labels, names and refs were written by a model from device evidence, and
  // hostnames by devices; none becomes instructions, and neither does a stored ledger error.
  manage_fleet_designs: new Set(['label', 'groupName', 'policyName', 'name', 'itemName', 'hostname', 'itemRef', 'functionKey', 'error']),
  // Full-control W18 PR A (#6789): names and emails are typed by people (contacts, portal invitees, staff), role
  // names and descriptions by tenant admins, external-link labels by integrations. None becomes instructions.
  get_org_summary: new Set(['name', 'email', 'phone', 'siteName']),
  get_account_readiness: new Set(['name', 'email', 'phone', 'mobile', 'label', 'provider']),
  list_portal_users: new Set(['name', 'email']),
  list_users: new Set(['name', 'email', 'roleName']),
  get_user: new Set(['name', 'email', 'roleName']),
  list_roles: new Set(['name', 'description', 'roleName', 'parentRoleName', 'sourceRoleName', 'email']),
  // W15: vendor/person text never becomes instructions (including provisioned field values).
  get_pax8_status: new Set(['commitmentTerm', 'billingTerm', 'catalogSku', 'name', 'pax8CompanyName', 'mappedOrgName', 'lastSyncError', 'error']),
  search_pax8_products: new Set(['commitmentTerm', 'billingTerm', 'catalogSku', 'productName', 'vendorName', 'catalogName', 'catalogDescription', 'label', 'description', 'possibleValues', 'error']),
  manage_pax8_subscriptions: new Set(['commitmentTerm', 'billingTerm', 'catalogSku', 'pax8CompanyName', 'mappedOrgName', 'productName', 'vendorName', 'error']),
  manage_pax8_orders: new Set(['commitmentTerm', 'billingTerm', 'catalogSku', 'name', 'productName', 'error', 'provisioningDetails']),
  // Windows/syslog event text: writable by any local unprivileged process.
  search_logs: new Set(['message']),
  get_log_trends: new Set(['source']),
  detect_log_correlations: new Set(['source']),
  // Agent diagnostic-log text: same source class as search_logs above.
  search_agent_logs: new Set(['message']),
  // Huntress incident text: vendor-authored, but routinely echoes
  // endpoint-chosen artifact names (filenames, process names, paths).
  get_huntress_incidents: new Set(['title', 'description', 'recommendation', 'details']),
  // Huntress agent rows (#10393): hostname is chosen on the endpoint, and
  // platform/status are vendor-reported strings; deviceHostname is the
  // Breeze device's agent-reported hostname.
  get_huntress_agents: new Set(['hostname', 'deviceHostname', 'platform', 'status']),
  // EDR-framework detection rows: vendor-authored strings that routinely echo
  // endpoint-chosen artifact names (threat/file/process names). get_edr_status
  // is deliberately absent: it carries Breeze-generated labels and notes only.
  list_edr_detections: new Set(['title', 'threatName', 'filePath', 'processName', 'category', 'vendorDetectionId']),
  // Ticket subject/description can originate from an external requester
  // (portal or inbound email), not only from a technician.
  manage_tickets: new Set(['subject', 'description']),
  // Full-control W06 (#6776). The inbound-email review queue holds mail the router could not
  // place: sender, recipient, subject and parse error are all attacker-authored. Attachment
  // filenames come from the uploader (or a run artifact name) and `text` is decoded file
  // content. Time suggestions echo a ticket subject (requester-authored) and a device hostname
  // (self-reported at enrollment).
  manage_ticket_inbox: new Set(['subject', 'fromAddress', 'toAddress', 'error']),
  manage_ticket_attachments: new Set(['originalFilename', 'text']),
  manage_time_suggestions: new Set(['subject', 'hostname']),
  // Full-control W07 (#6777). Alert title/message come from a rule match against endpoint-reported
  // data; the RCA evidence timeline carries event-log text (`title`, `summary`, `message`) and
  // metadata authored on the endpoint; a group's `rootCause`/`alerts` echo alert titles.
  get_alert_correlations: new Set(['title', 'message', 'summary', 'label']),
  // Reliability offender labels are service, hardware-source and process names reported by the
  // device (`get_fleet_health` also returns them under `offenders`).
  get_fleet_health: new Set(['label', 'detail']),
  // Anomaly rows carry metric names and free-form baseline/evidence JSON from the agent's collectors.
  manage_device_anomalies: new Set(['metricName', 'evidence', 'baselineSummary']),
  // Watched service/process names (and change-log service names) and the check's details blob are agent-reported.
  get_service_monitoring_status: new Set(['name', 'details']),
  // A network check's last error and each result's error/details blob are written by the reporting
  // agent (recordMonitorCheckResult), not by Breeze.
  // tlsIssuer and tlsObservedHost come from the certificate the checked host presented.
  manage_monitors: new Set(['lastError', 'error', 'details', 'tlsIssuer', 'tlsObservedHost']),
  // USB descriptor strings (vendor, product, serial), the peripheral type, event id and details blob are
  // agent-reported (routes/agents/peripherals.ts).
  get_peripheral_activity: new Set(['vendor', 'product', 'serialNumber', 'peripheralType', 'sourceEventId', 'details']),
  // The user's own name and email; risk-event descriptions and details can quote text another user typed
  // (a training-assignment reason) or a signal's source data.
  get_user_risk_detail: new Set(['name', 'email', 'description', 'details']),
  // Each ranked user's own name and email.
  get_user_risk_scores: new Set(['userName', 'userEmail']),
  // Microsoft 365 Graph reads (projection: M365_READ_ACTION_FIELDS, @breeze/shared/m365). Display names, UPNs, mail,
  // job titles, group descriptions and membership rules, domains and site names are set by people in the customer's
  // tenant; Intune device strings by the device or its user; a sign-in's app name by the app's publisher, and its
  // deviceDetail (device name, browser user agent) by the signing-in client.
  m365_query_users: new Set(['displayName', 'userPrincipalName', 'mail', 'jobTitle', 'department']),
  m365_query_signins: new Set(['userPrincipalName', 'appDisplayName', 'clientAppUsed', 'status', 'location', 'deviceDetail']),
  m365_query_intune_devices: new Set(['deviceName', 'userPrincipalName', 'operatingSystem', 'osVersion', 'model', 'manufacturer', 'serialNumber']),
  m365_query_groups: new Set(['displayName', 'mail', 'membershipRule', 'description', 'userPrincipalName']),
  m365_query_org: new Set(['displayName', 'verifiedDomains']),
  m365_query_sites: new Set(['name', 'displayName', 'webUrl']),
  // Microsoft 365 helpdesk tools (aiToolsM365.ts, session-aware): an error result's `message` quotes a Graph or broker
  // error message, which can echo strings chosen in the customer's tenant. The handler fences it before adding its own
  // prefix; this entry is the chat-path backstop. A success result is prose (or `message` in the toolCallId envelope).
  m365_lookup_user: new Set(['message']),
  m365_recent_signins: new Set(['message']),
  m365_list_group_memberships: new Set(['message']),
  m365_disable_user: new Set(['message']),
  m365_reset_password: new Set(['message']),
  // Full-control W17 (#6788): a verification reason and a VSS writer's name, state and error come from the machine;
  // an unparseable agent reply is shown raw, and `error` can carry a hostname or a failed command's text. All are
  // fenced as data, never instructions.
  manage_backup_verification: new Set(['deviceName', 'reason', 'message', 'error']),
  get_vss_status: new Set(['name', 'state', 'lastError', 'raw', 'error']),
  // A C2C config's name and target addresses are typed by a person or filled from a mailbox directory.
  manage_c2c_configs: new Set(['name', 'targetUsers']),
  // A backed-up mailbox/drive item: subject, folder path, ids and metadata come from the cloud tenant (an email
  // subject is whatever its sender typed); the config name is fenced as in manage_c2c_configs.
  search_c2c_items: new Set(['subjectOrName', 'parentPath', 'userEmail', 'externalId', 'storagePath', 'metadata', 'configName']),
  // A recovery console reports these, and the columns accept any JSON (`bmrProgressSchema`).
  list_bmr_recoveries: new Set(['failureReason', 'warnings', 'error']),
  // Device, computer and customer names, and a provider's label, come from agents and vendors.
  get_backup_health: new Set(['name', 'computerName', 'orgName', 'providerLabel']),
  // Full-control W08 (#6778). Node labels, roles, vendor / model / OS strings and frontier labels are collected
  // from the network (LLDP / CDP / SNMP / controller strings) or typed by an operator; manual notes and
  // template / policy / target names are operator-authored. They pass sanitizeTopologyAiText where projected and
  // are fenced here as data, never instructions.
  get_topology_graph: new Set(['label', 'role', 'vendor', 'model', 'os', 'type']),
  manage_topology_manual: new Set(['label', 'notes']),
  manage_topology_monitoring: new Set(['label', 'hostname', 'host', 'provider', 'independenceLabel']),
  manage_topology_templates: new Set(['name', 'description', 'label', 'hostname', 'host']),
  // Full-control W09 (#6779). Template / OID names and descriptions, known-guest labels and notes are
  // operator-authored; UniFi console / site / device / client names, SSIDs, hostnames and error strings come from
  // the vendor or the network. All are fenced as data, never instructions.
  manage_snmp_templates: new Set(['name', 'description', 'vendor', 'deviceClass', 'label', 'unit', 'templateName']),
  get_snmp_metrics: new Set(['name', 'deviceName']),
  manage_known_guests: new Set(['label', 'notes']),
  get_unifi_status: new Set(['accountLabel', 'name', 'hostname', 'ssid', 'unifiHostName', 'unifiSiteName', 'lastPollError', 'lastSyncError', 'error', 'model']),
  probe_network_asset: new Set(['error']),
  // Full-control W10 (#6780). Operator-task objectives / hand-offs / step and event text are written by humans and other agent
  // runs; plan renderings and labels name provider accounts; the Fleet Design markdown is model-generated from device-reported
  // data; origin labels are session titles or agent names. All are fenced as data, never instructions (quorum QW4).
  get_device_ai_activity: new Set(['label']),
  list_operator_tasks: new Set(['objective', 'label', 'name', 'outcomeDetail', 'handoffSummary']),
  get_operator_task: new Set([
    'objective', 'label', 'name', 'outcomeDetail', 'handoffSummary', 'targetLabel', 'principalLabel',
    'expectedCriterion', 'detail', 'rendering', 'resolvedModel',
  ]),
  get_fleet_design: new Set(['markdown', 'agentName', 'siteName', 'unavailable']),
  // A run's ledger errorMessage echoes tool output; its report, trace details and the profile projections
  // (ticketProposal … analysis) are model text written from device data; resultSummary is a step's compacted result,
  // fenced only if the step's own tool is registered; the agent name is typed by staff, the hostname by the device.
  get_ai_agent_run: new Set([
    'errorMessage', 'summary', 'resultSummary', 'deviceHostname', 'agentName',
    'verifyDetail', 'actTargetName', 'reason', 'intentError', 'downgradeReason',
    'ticketProposal', 'alertVerdict', 'sweep', 'narrative', 'fleetDesign', 'patch', 'analysis', 'analysisGoal',
  ]),
  // Full-control W11 (#6781, quorum QW10): every free-text field the security policy tools return, nested included.
  // Device-reported (hostnames, local admin usernames, password-policy rule text, encryption volume labels, audit
  // deviations), staff-authored (policy, review, rule and signer-group names, descriptions, notes, exclusions,
  // match patterns) or identity data (member names and emails): data for the model, never instructions.
  get_security_compliance: new Set([
    'deviceName', 'username', 'rule', 'drive', 'method', 'status', 'providerVersion', 'definitionsVersion', 'name', 'title',
  ]),
  manage_security_recommendations: new Set(['title', 'description']),
  manage_access_reviews: new Set(['name', 'description', 'notes', 'userName', 'userEmail', 'reviewerName', 'roleName']),
  manage_audit_baselines: new Set(['name', 'baselineName', 'hostname', 'setting', 'actual', 'reason']),
  manage_security_policies: new Set(['name', 'description', 'providerId', 'exclusions']),
  manage_compliance_policies: new Set(['name']),
  manage_recovery_keys: new Set(['hostname', 'volumeMount', 'protectorId', 'keyType']),
  manage_pam_rules: new Set([
    'name', 'description', 'matchSigner', 'matchPathGlob', 'matchParentImage', 'matchCommandLine', 'matchUser',
    'matchAdGroup', 'matchToolName', 'subjectCn', 'signers',
  ]),
  // Full-control W12 (#6782, W12-D8): package, vendor and version strings are device- or vendor-reported; catalog,
  // deployment, finding and custom-field names, notes and values are staff-authored or device-written. Data for the
  // model, never instructions.
  manage_software_catalog: new Set([
    'name', 'vendor', 'category', 'description', 'version', 'releaseNotes', 'packageId', 'downloadHost',
    'silentInstallArgs', 'silentUninstallArgs', 'architecture', 'originalFileName',
  ]),
  search_packages: new Set(['id', 'name', 'publisher', 'description', 'version', 'packageId', 'title', 'homepage']),
  manage_software_deployments: new Set(['name', 'hostname', 'errorMessage', 'output', 'softwareName', 'version', 'error']),
  get_device_software: new Set(['name', 'version', 'vendor', 'hostname']),
  manage_device_software: new Set(['name', 'version']),
  manage_software_inventory: new Set(['name', 'vendor', 'version', 'versions', 'hostname', 'osVersion', 'softwareName']),
  manage_fleet_findings: new Set(['title']),
  // #10383: get_fleet_findings returns the same cached finding title (a log-correlation
  // finding's title echoes the matched rule name or event pattern).
  get_fleet_findings: new Set(['title']),
  // #10383: generate_report device_inventory data returns the device-reported osVersion
  // (fenced as for manage_software_inventory). hostname/agentVersion stay verbatim, per the
  // hostname rule and query_agent_versions.
  generate_report: new Set(['osVersion']),
  manage_custom_fields: new Set(['name', 'fieldKey', 'values', 'previous', 'defaultValue', 'options']),
  // Full-control W13 (#6783, W13-D11): audit messages / resource names / errors, agent health reasons, process names,
  // posture product names and versions, hostnames, link-group and manual-asset names, notes and locations, and
  // warranty strings are device-reported, vendor-reported or staff-authored. Data for the model, never instructions.
  get_device_events: new Set(['message', 'action', 'name', 'errorMessage', 'hostname']),
  get_device_health: new Set(['reason', 'agentVersion', 'hostname']),
  get_process_samples: new Set(['name', 'user', 'hostname']),
  get_management_posture: new Set(['name', 'version', 'product', 'hostname', 'displayName', 'orgName']),
  manage_device_function: new Set(['label', 'evidence']),
  manage_device_links: new Set(['name', 'hostname', 'displayName']),
  manage_manual_assets: new Set(['name', 'manufacturer', 'model', 'notes', 'serialNumber', 'assetTag', 'location', 'tags', 'warnings', 'message']),
  manage_device_warranty: new Set(['manufacturer', 'serialNumber', 'entitlements', 'lastSyncError', 'hostname', 'displayName']),
  // W13 PR B (#6783): agent-read event text, staff-authored variable keys / values / descriptions, and the
  // support-session attribution label. Data for the model, never instructions.
  browse_device_event_log: new Set(['name', 'displayName', 'message', 'source', 'category', 'user', 'computer', 'logName', 'hostname']),
  manage_tenant_variables: new Set(['key', 'value', 'description', 'orgName']),
  manage_support_sessions: new Set(['attributionLabel', 'endedReason']),
  // W14 (#6784, W14-D6): staff-authored rate-card / work-type / template text, customer-facing invoice text, signer
  // names and device-reported hostnames. Data for the model, never instructions.
  manage_billing_profiles: new Set(['name', 'notes', 'modelId']),
  manage_billing_settings: new Set(['invoiceFooter', 'billingTermsAndConditions', 'billingCompanyName', 'billingContact', 'billingContactName', 'name', 'invoiceNumberPrefix', 'billingWebsite', 'taxId']),
  manage_contract_templates: new Set(['name', 'description', 'bodyHtml', 'warnings']),
  manage_contract_documents: new Set(['templateName', 'signerName', 'acceptanceMethod', 'quoteNumber']),
  get_device_billing: new Set(['description', 'contractName', 'name']),
  // W14 PR B (#6784): names that came from the accounting provider or from staff, and provider error text.
  manage_accounting_sync: new Set(['displayName', 'breezeDisplayName', 'proposedRemoteName', 'proposedRemoteEmail', 'sku', 'lastError', 'error', 'docNumber', 'invoiceNumber', 'email']),
  // W14 (#6784): get_invoice lineId returns the billed devices' hostnames, which the devices reported.
  get_invoice: new Set(['hostname']),
  // Alert title/message originate from a rule match against endpoint-
  // reported data — the same field this tool's task-prompt sibling
  // (runnerPrompt.ts) already sanitizes when it inlines them directly.
  // #10408: `orgName` (multi-org callers) is a tenant-set name read into a
  // session that spans other tenants — fenced as data, never instructions.
  manage_alerts: new Set(['title', 'message', 'orgName']),
  // #10383: manage_alert_rules get_rule returns the rule's recentAlerts[].title, the same
  // device-derived alert title manage_alerts fences.
  manage_alert_rules: new Set(['title']),
  // A device's own hostname/display name are self-reported at enrollment,
  // not admin-assigned.
  query_devices: new Set(['hostname', 'displayName', 'orgName']),
  // Disk space over time W14 (#13090): `mountPoint` is the volume path the
  // device reported, in volumeForecasts[] and in the older disks[] rows alike.
  get_device_details: new Set(['hostname', 'displayName', 'mountPoint']),
  // Disk space over time W14 (#13090): the capacity_predictions storage runway
  // rows carry the device-reported mount point, the device name (displayName,
  // else hostname, as query_devices fences them) and the tenant-set
  // organization and site names (`orgName` as query_devices fences it,
  // `siteName` as get_org_summary does). Numbers, dates and ids stay verbatim.
  query_analytics: new Set(['mountPoint', 'deviceName', 'orgName', 'siteName']),
  // get_device_context's CURRENT result is plain text (device memory —
  // issues/quirks/follow-ups), never a JSON `hostname`/`displayName` field,
  // and it already self-fences that text with its own inline
  // `wrapUntrustedData('device_memory', …)` call in aiToolsDevice.ts. This
  // entry is a forward guard in case a future revision adds a JSON device
  // summary to the result — it is a no-op against today's shape, not an
  // active defense; query_devices/get_device_details cover the real
  // hostname/displayName exposure.
  get_device_context: new Set(['hostname', 'displayName']),
  // Administrator-approved diagnostic reads: file contents and file/folder
  // names come straight off the endpoint and are writable by local users.
  diagnostic_read_file: new Set(['content']),
  diagnostic_list_directory: new Set(['name', 'path']),
  // ── Device command output (#8852 W04) ──────────────────────────────────
  // These tools return the agent's CommandResult verbatim. `stdout` is either
  // raw command output or the JSON-encoded payload of a structured command
  // (file_read `content`, registry `data`, event-log `message`, process
  // `commandLine`, service/task descriptions, directory entry names), all
  // authored on the endpoint and read by a root/LocalSystem agent: every
  // string in it is fenced (see fenceEncodedStdout). `stderr`/`error` carry
  // OS and agent error text, which echoes device-chosen names.
  file_operations: new Set(['stdout', 'stderr', 'error']),
  execute_command: new Set(['stdout', 'stderr', 'error']),
  registry_operations: new Set(['stdout', 'stderr', 'error']),
  manage_processes: new Set(['stdout', 'stderr', 'error']),
  manage_services: new Set(['stdout', 'stderr', 'error']),
  manage_scheduled_tasks: new Set(['stdout', 'stderr', 'error']),
  network_discovery: new Set(['stdout', 'stderr', 'error']),
  // security_scan's live actions are command results; its `vulnerabilities`
  // action reads stored detections whose names/paths the endpoint chose.
  security_scan: new Set(['stdout', 'stderr', 'error', 'threatName', 'threatType', 'filePath', 'processName', 'details']),
  // ── Script output (#8852 W04) ──────────────────────────────────────────
  // Raw script stdout/stderr per device, live (run_script) or stored.
  run_script: new Set(['stdout', 'stderr', 'error']),
  get_script_execution: new Set(['stdout', 'stderr', 'errorMessage']),
  get_script_execution_history: new Set(['stdout', 'stderr', 'errorMessage']),
  // A captured large result is read back window by window: without this the
  // artifact handle would be an unfenced route to the same device bytes.
  // #11845: `name` too, since an analysis run's output file is named by the
  // model in the sandbox.
  read_artifact: new Set(['text', 'name']),
  // ── Other device-reported text (#8852 W04) ─────────────────────────────
  // Every remaining tool in a command-dispatching aiTools*.ts file that
  // returns endpoint-authored strings (paths, names, OS error text, raw OS
  // tool output). aiTools.deviceTextFence.contract.test.ts classifies every
  // tool in those files as fenced here or exempt with a reason.
  analyze_disk_usage: new Set(['scanPath', 'path', 'paths', 'owner', 'key', 'error']),
  disk_cleanup: new Set(['scanPath', 'path', 'failedChildren', 'rejectedPaths', 'error']),
  // outputTail is up to 64 KB of raw DISM/brew/journalctl output.
  system_cleanup: new Set(['outputTail', 'error', 'mount', 'label', 'description', 'estimateDetail', 'unavailableReason']),
  get_sensitive_data_overview: new Set(['filePath', 'path', 'error']),
  remediate_sensitive_data: new Set(['filePath', 'error']),
  get_security_posture: new Set(['evidence']),
  analyze_boot_performance: new Set(['name', 'itemId', 'path']),
  manage_startup_items: new Set(['name', 'itemId', 'path', 'error']),
  get_active_users: new Set(['username']),
  // Endpoint messaging history (#8742): a receipt's session name is whatever
  // the agent posted (up to 256 characters, any shape), the hostname is
  // device-reported, and a message's title/body were written by whichever user
  // sent it, not necessarily this session's operator. Status, surface and
  // error codes are server-side enums.
  send_endpoint_message: new Set(['sessionUsername', 'hostname', 'title', 'body']),
  // SentinelOne threat rows carry the vendor- and endpoint-chosen artifact
  // names list_edr_detections fences, plus the device-reported hostname.
  get_s1_threats: new Set(['threatName', 'processName', 'filePath', 'deviceName']),
  get_user_experience_metrics: new Set(['username']),
  capture_agent_pprof: new Set(['error']),
  set_agent_log_level: new Set(['error', 'warning']),
  trigger_agent_upgrade: new Set(['errors']),
  trigger_agent_restart: new Set(['errors']),
  take_screenshot: new Set(['error']),
  analyze_screen: new Set(['error']),
  computer_control: new Set(['error', 'screenshotError']),
  // Host- and network-reported names an attacker on the endpoint or the LAN
  // chooses: Hyper-V VM names/notes, SQL instance/database names, SNMP
  // sysName/model strings, interface names.
  query_hyperv_vms: new Set(['vmName', 'name']),
  get_hyperv_vm_details: new Set(['vmName', 'notes', 'path', 'name']),
  manage_hyperv_vm: new Set(['vmName']),
  manage_hyperv_checkpoints: new Set(['vmName']),
  trigger_hyperv_backup: new Set(['vmName']),
  query_mssql_instances: new Set(['instanceName', 'name', 'version', 'edition']),
  get_mssql_backup_status: new Set(['database', 'label', 'metadata']),
  browse_snapshots: new Set(['label', 'metadata']),
  restore_snapshot: new Set(['selectedPaths']),
  trigger_backup: new Set(['errorLog', 'warning']),
  // #11768: the terminal line of a failed job's errorLog, written by the agent.
  // #14146: paths and hold reasons come from the seed manifest and series.
  query_backups: new Set(['failureSummary', 'warning', 'path', 'holdReason']),
  get_backup_status: new Set(['failureSummary', 'warning']),
  list_network_assets: new Set(['hostname', 'label', 'manufacturer', 'model']),
  get_network_asset: new Set(['hostname', 'label', 'manufacturer', 'model']),
  get_ip_history: new Set(['hostname', 'interfaceName']),
  get_network_changes: new Set(['hostname', 'notes']),
  get_network_asset_reachability: new Set(['name']),
  // Evidence collect_evidence/execute_containment brought back from the
  // device: evidence descriptions and metadata, raw action results.
  // timeline[].summary repeats the evidence/action description verbatim
  // (routes/incidentActions.ts writes summary: description).
  get_incident_timeline: new Set(['description', 'metadata', 'result', 'summary']),
  generate_incident_report: new Set(['description', 'metadata', 'summary']),
  // Extension names/versions are self-reported by the browser profile; a
  // sideloaded extension's name is whatever its author chose.
  get_browser_security: new Set(['name', 'version', 'extensionId', 'details']),
  // Per-device install history: the installer's/OS's own error text.
  manage_patches: new Set(['errorMessage']),
  // #9532: the affected software's name/version/vendor come from the agent's
  // software inventory (an installer's DisplayName, settable by a local
  // user). Every string under `software` is fenced; CVE ids, scores and
  // Breeze-authored skip reasons stay verbatim.
  get_device_vulnerabilities: new Set(['software']),
  remediate_vulnerability: new Set(['software']),
} as const;

/**
 * Recursively neutralizes injection-shaped text (control-char smuggling,
 * role-impersonation, override phrases, chatml/XML instruction-boundary
 * imitation, forged `<untrusted_data>` markers) under every field named in
 * `fieldNames`, wherever it appears in `value`. Every string beneath a matched
 * key is fenced — a REG_MULTI_SZ array or a jsonb `details` object as much as
 * a plain string. Everything else, including sibling fields, is untouched.
 *
 * `stdout` is an encoding layer, not just a field: an `aiExecuteCommand` tool
 * returns the agent's CommandResult verbatim, and the Go agent JSON-marshals
 * a structured command's payload (file_read, registry values, event logs,
 * process lists) into that string, HTML-escaping `<`/`>`/`&` as it goes. A
 * regex over the still-encoded string would miss `\u003csystem\u003e`, and a
 * field-name match would never see the `content`/`data` inside it. So a JSON
 * `stdout` is decoded, fenced, and re-encoded — only when something changed,
 * so a clean result (and its `stdoutChars`) stays byte-identical — before
 * `compactCommandStylePayload` decodes it again for the model.
 */
function fenceRawTextFields(value: unknown, fieldNames: ReadonlySet<string>, flags: string[]): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => fenceRawTextFields(entry, fieldNames, flags));
  }
  if (isRecord(value)) {
    const out: Entry[] = [];
    for (const [key, v] of Object.entries(value)) {
      if (key === 'stdout' && typeof v === 'string') {
        out.push([key, fenceEncodedStdout(v, fieldNames, flags)]);
      } else if (fieldNames.has(key)) {
        out.push([key, sanitizeUntrustedToolValue(v, flags)]);
      } else {
        out.push([key, fenceRawTextFields(v, fieldNames, flags)]);
      }
    }
    return Object.fromEntries(out);
  }
  return value;
}

function fenceEncodedStdout(stdout: string, fieldNames: ReadonlySet<string>, flags: string[]): string {
  // The whole stdout is device output: decode, fence every string, re-encode.
  if (fieldNames.has('stdout')) return sanitizeUntrustedToolStdout(stdout, flags);
  // Otherwise only the registered field names inside a JSON stdout are device
  // text; raw stdout of an unregistered-stdout tool is left alone.
  const decoded = tryParseJson(stdout);
  if (decoded === null || typeof decoded !== 'object') return stdout;
  const fenced = fenceRawTextFields(decoded, fieldNames, flags);
  const reencoded = JSON.stringify(fenced);
  return reencoded === JSON.stringify(decoded) ? stdout : reencoded;
}

/**
 * The capture envelope's `head`/`tail` previews are the first and last bytes
 * of the raw (redacted) result — for a registered tool, device bytes the inner
 * `compacted` fence never sees. Fenced as text; the handle, sizes and content
 * type (Breeze-generated, the model's route back to the bytes) stay verbatim.
 */
function fenceArtifactPreviews(toolName: string, artifact: Record<string, unknown>): Record<string, unknown> {
  if (!RAW_TEXT_FIELDS_BY_TOOL[toolName]) return artifact;
  const flags: string[] = [];
  const out: Record<string, unknown> = { ...artifact };
  for (const key of ['head', 'tail'] as const) {
    const preview = artifact[key];
    if (typeof preview === 'string' && preview.length > 0) out[key] = sanitizeUntrustedToolText(preview, flags);
  }
  logFenceFlags(toolName, flags);
  return out;
}

function logFenceFlags(toolName: string, flags: readonly string[]): void {
  // NBSP and soft hyphens are common in benign files; a lone dangerous_unicode
  // strip is not a signal worth a log line per call.
  if (!flags.some((flag) => flag !== 'dangerous_unicode')) return;
  // Flag names and the tool only — never the text: it is attacker-authored
  // and may carry secrets the redactor has not reached yet.
  console.warn('[AI] Untrusted tool-output fence flags:', flags.join(','), 'tool:', toolName);
}

/** Chat and MCP results go through `compactToolResultForChat`; the flow `ai` step calls this directly. */
export function fenceRegisteredRawTextFields(toolName: string, value: unknown): unknown {
  const fieldNames = RAW_TEXT_FIELDS_BY_TOOL[toolName];
  if (!fieldNames) return value;
  const flags: string[] = [];
  const fenced = fenceRawTextFields(value, fieldNames, flags);
  logFenceFlags(toolName, flags);
  return fenced;
}

export function compactToolResultForChat(
  toolName: string,
  rawResult: string,
  maxChars: number = MAX_TOOL_RESULT_CHARS,
): string {
  const parsed = tryParseJson(rawResult);

  // Capture envelope: the artifact block is small, fixed and must survive
  // verbatim (it is the model's only route back to the bytes). Compact the
  // INNER payload with the remaining budget so `applyToolSpecificCompaction`
  // still sees the tool's native shape — keyed on `stdout`/`alerts`/… — rather
  // than `artifact`/`compacted`, and the model's view of the compacted half is
  // byte-identical to what it would have got with capture switched off.
  const envelope = asCaptureEnvelope(parsed);
  if (envelope) {
    const artifactJson = JSON.stringify({ artifact: envelope.artifact, compacted: '' });
    const innerBudget = Math.max(512, maxChars - artifactJson.length - 8);
    const inner = compactToolResultForChat(toolName, envelope.compacted, innerBudget);
    return safeStringify({ artifact: fenceArtifactPreviews(toolName, envelope.artifact), compacted: tryParseJson(inner) ?? inner });
  }

  if (parsed === null) {
    // Non-JSON output is raw tool payload (command stdout, file contents, log
    // text) — NOT error text. It is deliberately not error-scrubbed here: the
    // #2603 scrub is keyed on error-ish JSON fields, and applying it to free
    // text would wipe legitimate output that merely looks query-shaped.
    // Thrown errors never reach this branch; they are wrapped in
    // JSON.stringify({ error }) by sanitizeThrownToolError at the call sites.
    const redactedRaw = redactAiToolOutputText(rawResult);
    if (redactedRaw.length <= maxChars) {
      return redactedRaw;
    }
    return JSON.stringify({
      summarized: true,
      _chat: {
        outputCompacted: true,
        nonJsonOutput: true,
        originalChars: rawResult.length,
        nextStep: SENTINEL_HINTS[resolvePaginationHint(toolName)],
      },
      preview: redactedRaw.slice(0, RAW_PREVIEW_CHARS),
    });
  }

  // #10385: the page-resume descriptor is compaction input — strip it before
  // anything else sees the payload, and keep it to fix the envelope below.
  const taken = takePageResume(parsed);
  const { payload } = taken;
  if (taken.malformed) warnUnusablePageResume(toolName, 'malformed');

  const stats = emptyStats();
  // A-W05 (D12): resolved once per call — every tier's stats copy carries it
  // (object spread), so the sentinel and _chat.nextStep always agree.
  stats.sentinelHint = SENTINEL_HINTS[resolvePaginationHint(toolName)];

  // Scrub driver/runtime detail out of error-ish fields BEFORE compaction, so it
  // cannot survive into a truncated `preview` further down (#2603). This is the
  // single chokepoint every aiTools*.ts result passes through, which is why the
  // fix does not need a catch-block edit in each of the ~19 leaking handlers.
  const errorScrubbed = scrubErrorFieldsDeep(payload, 0, false, { toolName });

  // Neutralize injection-shaped text in fields that carry raw, endpoint- or
  // vendor-sourced content before it is measured/compacted. Same chokepoint
  // rationale as the error scrub above: this runs once here instead of
  // requiring every tool handler that returns one of these fields to
  // remember to call `sanitizeUntrustedToolText` itself.
  const untrustedFenced = fenceRegisteredRawTextFields(toolName, errorScrubbed);

  const minimized = sanitizeToolPayloadValue(toolName, untrustedFenced, stats);
  const redacted = redactToolOutputFields(minimized, redactAiToolOutputText);
  const sanitized = sanitizeToolPayloadValue(toolName, redacted, stats);

  // #10385: the descriptor is only usable while its row count still matches
  // the page — row N must be position N for a re-minted cursor to be right.
  const pagedRows = taken.resume ? pagedRowCount(sanitized, taken.resume) : null;
  if (taken.resume && pagedRows === null) warnUnusablePageResume(toolName, 'row_count_mismatch');
  const resume = pagedRows !== null && pagedRows > 0 ? taken.resume : null;

  // Try each tier from `sanitized`, not from the previous tier's output: a
  // tighter tier that re-compacted already-compacted data would report drop
  // counts relative to the prior tier (e.g. "30 dropped" when 180 of 200 are
  // gone) and leave `stdoutTruncation` stale. Recomputing from the sanitized
  // payload keeps the marker and counters accurate for whichever tier ships.
  const baseStats: CompactStats = { ...stats };
  const longTextKeys = Object.hasOwn(LONG_TEXT_KEYS_BY_TOOL, toolName) ? LONG_TEXT_KEYS_BY_TOOL[toolName] : undefined;
  let serialized = '';
  for (const baseTier of COMPACTION_TIERS) {
    const tier: CompactConfig = longTextKeys ? { ...baseTier, longTextKeys } : baseTier;
    const tierStats: CompactStats = { ...baseStats };
    const toolSpecific = applyToolSpecificCompaction(toolName, sanitized, tierStats, tier);
    const compacted = compactValue(toolSpecific, tierStats, tier);
    const resumed = resume && pagedRows !== null ? applyPageResume(compacted, pagedRows, resume) : compacted;
    const withMeta = appendChatMeta(resumed, tierStats, rawResult.length);
    serialized = safeStringify(withMeta);
    if (serialized.length <= maxChars) {
      return serialized;
    }
  }

  // #10385: the digest drops EVERY row, so the tool's nextCursor (which points
  // past this page) would skip all of them. Point back at the start of this
  // page instead, and ask for a smaller one.
  const pagingEnvelope = extractPagingEnvelope(sanitized);
  let nextStep = SENTINEL_HINTS[resolvePaginationHint(toolName)];
  if (resume && pagedRows !== null) {
    // The start of this page is always reachable — the tool just served it.
    const start = resumePointAfter(resume, 0);
    const cursor = start.kind === 'cursor' ? start.cursor : null;
    Object.assign(pagingEnvelope, {
      showing: 0,
      ...(pagingEnvelope.count === pagedRows ? { count: 0 } : {}),
      hasMore: true,
      nextCursor: cursor,
    });
    nextStep = cursor ? DIGEST_RESUME_HINT : DIGEST_RESTART_HINT;
  }

  return JSON.stringify({
    ...pagingEnvelope,
    summarized: true,
    _chat: {
      outputCompacted: true,
      originalChars: rawResult.length,
      reason: 'max_output_chars_exceeded',
      nextStep,
    },
    summary: {
      toolName,
      keys: isRecord(payload) ? Object.keys(payload).slice(0, 20) : [],
    },
    preview: serialized.slice(0, RAW_PREVIEW_CHARS),
  });
}
