/**
 * What a check-in's trigger showed when it fired: the shape, how a script's or
 * a command's output is fitted into it, how it is read back, and the one
 * sentence that says what came back. A leaf module: no database.
 *
 * A run check-in is set to answer a question about a result ("did it print
 * RESULT: OK?"), and it has no other view of a command's output than this. So
 * the evidence carries BOTH ENDS of the output (scripts print their verdict and
 * their errors last), stderr and the error Breeze recorded, and says how much
 * was left out in between. A script check-in can read that middle with
 * `get_script_execution` (aiAgents/assessmentProfile.ts); a command's result
 * has no read tool.
 *
 * All of it is device-written text. Each part is redacted (the tool-result
 * rules, aiToolOutput.ts) and sanitised
 * (`sanitizeUntrustedToolStdout`) BEFORE it is cut to size, and the prompt
 * fences it (aiAgents/assessmentPrompt.ts). The work is bounded by the read
 * windows, never by what the device wrote.
 */
import { WISP_CHECK_IN_TRIGGER_EVENTS, type WispCheckInTriggerEvent } from '@breeze/shared';
import { sanitizeUntrustedToolStdout, sanitizeUntrustedToolText } from '../aiInputSanitizer';
import { redactAiToolOutputText } from '../aiToolOutput';
import { redactForCapture } from '../artifacts/captureRedaction';
import { displayText } from './checkInPost';
import { LOOKS_LIKE_JSON, summarizeStepResult } from './stepOutputSummary';

/**
 * Characters of output carried as evidence, all parts together. Below the
 * prompt fence's own cap (UNTRUSTED_BLOCK_MAX_LENGTH, 16,000), which cuts from
 * the END: the part that holds the verdict.
 */
export const CHECK_IN_EVIDENCE_OUTPUT_MAX = 12_000;
/** Characters read from each end of an output (checkInTriggers.ts cuts them in SQL). */
export const OUTPUT_WINDOW_CHARS = 32_768;

/** Room for stderr while there is output as well; without output it gets the whole cap. */
const ERROR_OUTPUT_MAX = 3_000;
const ERROR_MAX = 500;
/** The part of the room the start of a cut output gets; the end gets the rest. */
const HEAD_SHARE = 0.4;
/** How far a cut moves to land between two lines, as a share of the part being cut. */
const LINE_SNAP_SHARE = 0.25;
const STATUS_MAX = 64;
/** A quoted line in the one-sentence summary. */
const QUOTED_LINE_MAX = 200;

/**
 * What the predicate saw when it held. Bounded, redacted and sanitised, so it
 * is safe to pass on as untrusted background: a run check-in (W07,
 * checkInRuns.ts) carries it into its assessment run's `check_in` reason.
 */
export type CheckInEvidence = {
  kind: WispCheckInTriggerEvent;
  status: string;
  /** ISO: when the state was reached (finished / last seen), or the evaluation time when unknown. */
  at: string;
  exitCode?: number | null;
  /** The output, or its start when `outputTail` holds its end. */
  outputHead?: string;
  /** The end of an output too long to carry whole. */
  outputTail?: string;
  /** About how many characters of output are not carried. */
  outputOmitted?: number;
  /** stderr; a long one is cut in the middle, with a marker. */
  errorOutput?: string;
  /** The error Breeze recorded for the script or command (a timeout, a refusal). */
  error?: string;
  lastSeenAt?: string | null;
};

/** One text column's two ends, which never overlap, and its full length: `head + tail` is the text when it fits. */
export type TextWindow = { head: string; tail: string; chars: number };
export type SubjectOutput = { stdout: TextWindow; stderr: TextWindow; error: string | null };
type OutputParts = Pick<CheckInEvidence, 'outputHead' | 'outputTail' | 'outputOmitted' | 'errorOutput' | 'error'>;
type Cut = { head: string; tail: string; omitted: number };

/**
 * A JSON document is redacted by field name, which re-writes it; anything else
 * as text. A bare value is text: read as JSON, `12345678901234567890` (a
 * serial number) would come back rounded.
 */
const redact = (text: string): string =>
  (LOOKS_LIKE_JSON.test(text.trimStart()) ? redactForCapture(text) : redactAiToolOutputText(text));
const clean = (text: string): string => sanitizeUntrustedToolStdout(redact(text)).trim();

/** The first `max` characters, ending between two lines when one is near, never inside a surrogate pair. */
function startOf(text: string, max: number): string {
  if (text.length <= max) return text;
  let part = text.slice(0, Math.max(0, max));
  const line = part.lastIndexOf('\n');
  if (line >= part.length * (1 - LINE_SNAP_SHARE)) part = part.slice(0, line);
  return /[\uD800-\uDBFF]$/.test(part) ? part.slice(0, -1) : part;
}

/** The last `max` characters, by the same rules. */
function endOf(text: string, max: number): string {
  if (text.length <= max) return text;
  let part = max > 0 ? text.slice(-max) : '';
  const line = part.indexOf('\n');
  if (line >= 0 && line <= part.length * LINE_SNAP_SHARE) part = part.slice(line + 1);
  return /^[\uDC00-\uDFFF]/.test(part) ? part.slice(1) : part;
}

/** A read output in `max` characters: whole, or both ends and how much lies between them. */
function fit(read: TextWindow, max: number): Cut {
  const readWhole = read.chars <= 2 * OUTPUT_WINDOW_CHARS;
  if (read.chars > 0 && read.head === '' && read.tail === '') return { head: '', tail: '', omitted: read.chars };
  if (readWhole) {
    const text = clean(read.head + read.tail);
    if (text.length <= max) return { head: text, tail: '', omitted: 0 };
    return ends(text, text, text.length, max);
  }
  // Fields of a JSON document are redacted by name, which needs the whole document.
  if (LOOKS_LIKE_JSON.test(read.head.trimStart())) return { head: '', tail: '', omitted: read.chars };
  // The tail starts wherever the read did: drop that part line, so nothing is redacted by halves.
  const line = read.tail.indexOf('\n');
  return ends(clean(read.head), clean(line >= 0 ? read.tail.slice(line + 1) : read.tail), read.chars, max);
}

function ends(front: string, back: string, total: number, max: number): Cut {
  const head = startOf(front, Math.floor(max * HEAD_SHARE));
  const tail = endOf(back, max - head.length);
  return { head, tail, omitted: Math.max(1, total - head.length - tail.length) };
}

export const leftOutMarker = (omitted: number): string => `[about ${omitted.toLocaleString('en-US')} characters left out here]`;

/** A script's or a command's output as evidence: every part redacted, sanitised and under the one cap. */
export function outputEvidence(output: SubjectOutput): OutputParts {
  const parts: OutputParts = {};
  const error = output.error ? startOf(clean(output.error.slice(0, OUTPUT_WINDOW_CHARS)), ERROR_MAX) : '';

  // Room for the marker too, so stderr stays inside its share.
  const errorRoom = output.stdout.chars === 0 ? CHECK_IN_EVIDENCE_OUTPUT_MAX - error.length : ERROR_OUTPUT_MAX;
  const stderr = fit(output.stderr, errorRoom - leftOutMarker(output.stderr.chars).length - 2);
  const errorOutput = stderr.omitted > 0
    ? [stderr.head, leftOutMarker(stderr.omitted), stderr.tail].filter(Boolean).join('\n')
    : stderr.head;

  const stdout = fit(output.stdout, CHECK_IN_EVIDENCE_OUTPUT_MAX - error.length - errorOutput.length);
  if (stdout.head) parts.outputHead = stdout.head;
  if (stdout.tail) parts.outputTail = stdout.tail;
  if (stdout.omitted > 0) parts.outputOmitted = stdout.omitted;
  if (errorOutput) parts.errorOutput = errorOutput;
  if (error) parts.error = error;
  return parts;
}

// ---------------------------------------------------------------------------
// Reading it back off the run
// ---------------------------------------------------------------------------

const TRIGGER_EVENTS: ReadonlySet<string> = new Set(WISP_CHECK_IN_TRIGGER_EVENTS);

function isoOf(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const at = new Date(v);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

/** A check_in reason's evidence as stored; null when absent or not the shape `triggerConditionOf` writes. */
export function parseCheckInEvidence(v: unknown): CheckInEvidence | null {
  if (typeof v !== 'object' || v === null) return null;
  const e = v as Record<string, unknown>;
  if (typeof e.kind !== 'string' || !TRIGGER_EVENTS.has(e.kind)) return null;
  if (typeof e.status !== 'string' || e.status === '' || e.status.length > STATUS_MAX) return null;
  const at = isoOf(e.at);
  if (!at) return null;
  const out: CheckInEvidence = { kind: e.kind as WispCheckInTriggerEvent, status: e.status, at };
  if (e.exitCode === null || (typeof e.exitCode === 'number' && Number.isInteger(e.exitCode))) out.exitCode = e.exitCode as number | null;
  for (const [key, max] of [
    ['outputHead', CHECK_IN_EVIDENCE_OUTPUT_MAX],
    ['outputTail', CHECK_IN_EVIDENCE_OUTPUT_MAX],
    ['errorOutput', CHECK_IN_EVIDENCE_OUTPUT_MAX],
    ['error', ERROR_MAX],
  ] as const) {
    const part = e[key];
    if (typeof part === 'string' && part !== '') out[key] = part.slice(0, max);
  }
  if (typeof e.outputOmitted === 'number' && Number.isSafeInteger(e.outputOmitted) && e.outputOmitted > 0) out.outputOmitted = e.outputOmitted;
  if (e.lastSeenAt === null) out.lastSeenAt = null;
  else {
    const seen = isoOf(e.lastSeenAt);
    if (seen) out.lastSeenAt = seen;
  }
  return out;
}

/**
 * The evidence of a check-in assessment's `trigger_ref`, or null for any other
 * run. Read inline rather than through `parseWispTriggerRef` (assessment.ts)
 * so the post path stays off the assessment graph.
 */
export function checkInEvidenceOf(triggerRef: Record<string, unknown> | null | undefined): CheckInEvidence | null {
  const wisp = triggerRef?.wisp as { reason?: { kind?: unknown; evidence?: unknown } | null } | null | undefined;
  return wisp?.reason?.kind === 'check_in' ? parseCheckInEvidence(wisp.reason.evidence) : null;
}

// ---------------------------------------------------------------------------
// The one sentence
// ---------------------------------------------------------------------------

const ENDED: Readonly<Record<string, string>> = { completed: 'finished', failed: 'failed', timeout: 'timed out', cancelled: 'was cancelled' };
/** PowerShell writes its progress records to stderr as XML: never an error message. */
const POWERSHELL_XML = /^(?:#<\s*CLIXML|<Objs\b)/;

/** The last line with a word in it (not a rule, a brace, a blank), as one short line. JSON is described, never pasted. */
function lastLine(text: string | undefined): string | null {
  if (!text) return null;
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!.trim();
    if (!/[\p{L}\p{N}]/u.test(line) || POWERSHELL_XML.test(line)) continue;
    return displayText(summarizeStepResult(line.slice(0, 2 * QUOTED_LINE_MAX), QUOTED_LINE_MAX), QUOTED_LINE_MAX);
  }
  return null;
}

/**
 * What a finished script or command returned, in one sentence a technician can
 * act on: how it ended, its exit code, and its last meaningful line. null for
 * a device or a run, which return nothing. Built from the evidence alone, so
 * a post can always say this much, whatever the model made of the output.
 */
export function whatCameBack(evidence: CheckInEvidence | null): string | null {
  if (!evidence || (evidence.kind !== 'script_finished' && evidence.kind !== 'command_finished')) return null;
  const what = evidence.kind === 'script_finished' ? 'script' : 'command';
  const code = typeof evidence.exitCode === 'number' ? ` with exit code ${evidence.exitCode}` : '';
  const ended = ENDED[evidence.status] ?? `ended (${sanitizeUntrustedToolText(evidence.status)})`;

  const { outputHead, outputTail, outputOmitted, errorOutput, error } = evidence;
  const errorLine = lastLine(errorOutput);
  const recorded = lastLine(error);
  const printed = (): string | null => {
    if (outputHead && !outputTail && LOOKS_LIKE_JSON.test(outputHead)) {
      return `it returned: ${displayText(summarizeStepResult(outputHead, QUOTED_LINE_MAX), QUOTED_LINE_MAX)}`;
    }
    const line = lastLine(outputTail ?? outputHead);
    return line ? `the last line it printed was "${line}"` : null;
  };
  const failed = (): string | null =>
    (errorLine ? `its last error line was "${errorLine}"` : recorded ? `the error was "${recorded}"` : null);
  const cleanEnd = evidence.status === 'completed' && !evidence.exitCode;
  const said = (cleanEnd ? printed() ?? failed() : failed() ?? printed())
    ?? (outputOmitted ? `it returned about ${outputOmitted.toLocaleString('en-US')} characters that are not shown here` : 'it printed nothing');
  const sentence = `The ${what} ${ended}${code}; ${said}`;
  return /[.!?…]$/.test(sentence) ? sentence : `${sentence}.`;
}
