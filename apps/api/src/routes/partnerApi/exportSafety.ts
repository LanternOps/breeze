import { createHash } from 'node:crypto';
import {
  partnerExportBlockedRecordSchema,
  type PartnerExportBlockedRecord,
  type PartnerExportResource,
} from './schemas';
import { shouldRunStructuralLayer } from './exportSafety.classification';

const MAX_FIELD_PATHS = 20;
const MAX_FIELD_PATH_LENGTH = 256;
const MAX_DEPTH = 32;
const MAX_VISITED_VALUES = 10_000;
export const PARTNER_EXPORT_MAX_INSPECTABLE_STRING_LENGTH = 12_288;

const FORBIDDEN_FIELD_TOKENS = new Set([
  'authorization',
  'credential',
  'credentials',
  'encryptionkey',
  'apikey',
  'accesstoken',
  'refreshtoken',
  'privatekey',
  'providerconfig',
  'recoverykey',
  'bitlockerrecoverykey',
  'password',
  'passwd',
  'pwd',
  'secret',
  'token',
]);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const SECRET_VALUE_PATTERNS = [
  /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/iu,
  /\bauthorization\s*:\s*(?:bearer|basic)\s+[A-Za-z0-9+/=_-]{12,}/iu,
  /\b(?:gh[oprsu]_|sk-(?:live|test)?-?|xox[baprs]-)[A-Za-z0-9_-]{20,}/u,
  /\bAKIA[0-9A-Z]{16}\b/u,
  /\b[a-z][a-z0-9+.-]{1,31}:\/\/[^\s/:@]+:[^\s/@]+@/iu,
] as const;

type CanonicalJson = null | boolean | number | string | CanonicalJson[] | { [key: string]: CanonicalJson };

function canonicalize(value: unknown, ancestors: Set<object>): CanonicalJson {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'object') throw new TypeError('Partner export revisions require JSON-compatible values.');
  if (ancestors.has(value)) throw new TypeError('Partner export revisions cannot contain cycles.');

  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map((entry) => canonicalize(entry, ancestors));
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('Partner export revisions require plain JSON objects.');
    }
    const result: Record<string, CanonicalJson> = Object.create(null) as Record<string, CanonicalJson>;
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      result[key] = canonicalize((value as Record<string, unknown>)[key], ancestors);
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalize(value, new Set()));
}

export function computePartnerExportRevision(value: unknown): string {
  return createHash('sha256').update(canonicalJsonStringify(value), 'utf8').digest('hex');
}

function splitFieldName(name: string): string[] {
  const words = name
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .split(/[^A-Za-z0-9]+/u)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
  const compact = words.join('');
  return [...words, compact];
}

function isForbiddenFieldName(name: string): boolean {
  return splitFieldName(name).some((token) => FORBIDDEN_FIELD_TOKENS.has(token));
}

const CASE_TRANSITION_MIN = 2;
const SEGMENT_SECRET_MIN_LENGTH = 16;
const SEGMENT_SINGLE_CASE_MAX = 18;
const SEGMENT_MIN_DISTINCT_CHARS = 5;
const SEGMENT_MIN_VOWEL_RATIO = 0.15;
const VOWEL_PATTERN = /[aeiouy]/iu;

/** ≥2 upper/lower transitions between adjacent letters ⇒ internally mixed case (not just a leading capital). */
function hasMixedInternalCase(segment: string): boolean {
  const letters = [...segment].filter((character) => /[A-Za-z]/u.test(character));
  if (letters.length < 4) return false;
  let transitions = 0;
  for (let index = 1; index < letters.length; index += 1) {
    if ((letters[index - 1]! === letters[index - 1]!.toUpperCase())
      !== (letters[index]! === letters[index]!.toUpperCase())) transitions += 1;
  }
  return transitions >= CASE_TRANSITION_MIN;
}

function vowelRatio(segment: string): number {
  const letters = [...segment].filter((character) => /[A-Za-z]/u.test(character));
  if (letters.length === 0) return 0;
  return letters.filter((character) => VOWEL_PATTERN.test(character)).length / letters.length;
}

/** Distinct-character count — a proxy for randomness that a repetitive run (e.g. a zero-entropy `'a'.repeat(64)`) fails. */
function distinctCharCount(segment: string): number {
  return new Set(segment).size;
}

/** A delimiter-free segment that looks like key material rather than a word. */
function segmentLooksSecretLike(segment: string): boolean {
  if (segment.length < SEGMENT_SECRET_MIN_LENGTH) return false;
  if (hasMixedInternalCase(segment)) return true;             // e.g. bPxRfiCYEXAMPLEKEY
  if (segment.length > SEGMENT_SINGLE_CASE_MAX
    && distinctCharCount(segment) >= SEGMENT_MIN_DISTINCT_CHARS) return true;   // long single-case blob / hex (but not a zero-entropy run)
  return vowelRatio(segment) < SEGMENT_MIN_VOWEL_RATIO;        // unpronounceable run
}

/**
 * Structural secret heuristic. Splits a candidate on path/slug delimiters
 * (which are also base64/base64url members — random tokens still leave 32+ char
 * runs between them, so this does not shred real secrets) and asks whether any
 * delimiter-free segment looks like key material. Benign identifiers (device
 * paths, hostnames, package slugs) decompose into short word-like segments;
 * random secrets do not. Replaces a Shannon-entropy floor that flagged 86% of
 * ordinary inventory strings.
 */
function candidateLooksSecretLike(candidate: string): boolean {
  if (candidate.length < 32 || UUID_PATTERN.test(candidate)) return false;
  return candidate.split(/[/_+=-]+/u).filter(Boolean).some(segmentLooksSecretLike);
}

function windowContainsHighEntropyToken(window: string): boolean {
  const candidates = window.match(/[A-Za-z0-9+/_=-]{32,}/gu) ?? [];
  return candidates.some(candidateLooksSecretLike);
}

interface ScriptToken {
  value: string;
  quoted: boolean;
}

function tokenizeCredentialSyntax(value: string): { tokens: ScriptToken[]; operations: number; complete: boolean } {
  const tokens: ScriptToken[] = [];
  let operations = 0;
  let index = 0;
  while (index < value.length && tokens.length < MAX_VISITED_VALUES) {
    operations += 1;
    const character = value[index]!;
    if (character === '\n' || character === '\r' || character === ';' || character === '|' || character === '&') {
      tokens.push({ value: ';', quoted: false });
      index += 1;
      continue;
    }
    if (/\s|[,{}()[\]]/u.test(character)) {
      index += 1;
      continue;
    }
    if (character === '=' || character === ':' || character === '$') {
      tokens.push({ value: character, quoted: false });
      index += 1;
      continue;
    }
    if (character === '"' || character === "'") {
      const quote = character;
      let content = '';
      index += 1;
      while (index < value.length && value[index] !== quote) {
        operations += 1;
        if (value[index] === '\\' && index + 1 < value.length) index += 1;
        content += value[index]!;
        index += 1;
      }
      if (index < value.length) index += 1;
      tokens.push({ value: content, quoted: true });
      continue;
    }
    const start = index;
    while (index < value.length && !/[\s,{}()[\];|&=:$"']/u.test(value[index]!)) {
      operations += 1;
      index += 1;
    }
    if (index > start) tokens.push({ value: value.slice(start, index), quoted: false });
    else index += 1;
  }
  return { tokens, operations, complete: index >= value.length };
}

function isSecretSemanticIdentifier(value: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/u.test(value)
    && splitFieldName(value).some((part) => FORBIDDEN_FIELD_TOKENS.has(part));
}

function inspectScriptCredentialIdentifiers(value: string): { secretLike: boolean; operations: number } {
  // Script content is deliberately conservative: once quotes and CLI prefixes
  // are treated as boundaries, any credential-semantic identifier blocks the
  // complete record even when the surrounding command grammar is unfamiliar.
  const identifiers = value.match(/[A-Za-z][A-Za-z0-9_.-]*/gu) ?? [];
  return {
    secretLike: identifiers.some(isSecretSemanticIdentifier),
    operations: value.length,
  };
}

function hasFollowingValue(tokens: ScriptToken[], index: number): boolean {
  const value = tokens[index];
  return value !== undefined && value.value.length > 0 && !['=', ':', '$'].includes(value.value);
}

export function inspectCredentialSyntax(
  value: string,
  conservativeIdentifiers = true,
): { secretLike: boolean; operations: number } {
  const identifierInspection = conservativeIdentifiers
    ? inspectScriptCredentialIdentifiers(value)
    : { secretLike: false, operations: 0 };
  if (identifierInspection.secretLike) return identifierInspection;
  const tokenized = tokenizeCredentialSyntax(value);
  const { tokens } = tokenized;
  let operations = identifierInspection.operations + tokenized.operations;
  if (!tokenized.complete) return { secretLike: true, operations };
  for (let index = 0; index < tokens.length; index += 1) {
    operations += 1;
    const current = tokens[index]!.value;
    const lower = current.toLowerCase();

    if ((lower === 'set' || lower === 'setx') && tokens[index + 1]?.quoted) {
      const nested = inspectCredentialSyntax(tokens[index + 1]!.value);
      operations += nested.operations;
      if (nested.secretLike) return { secretLike: true, operations };
    }
    if (lower === 'setx') {
      let identifierIndex = index + 1;
      while (/^[/-][A-Za-z]+$/u.test(tokens[identifierIndex]?.value ?? '')) {
        operations += 1;
        identifierIndex += 1;
      }
      if (isSecretSemanticIdentifier(tokens[identifierIndex]?.value ?? '')
        && hasFollowingValue(tokens, identifierIndex + 1)) {
        return { secretLike: true, operations };
      }
    }

    let identifierIndex = index;
    if (current === '$') identifierIndex += 1;
    if ((tokens[identifierIndex]?.value ?? '').toLowerCase() === 'env'
      && tokens[identifierIndex + 1]?.value === ':') identifierIndex += 2;
    if (isSecretSemanticIdentifier(tokens[identifierIndex]?.value ?? '')
      && ['=', ':'].includes(tokens[identifierIndex + 1]?.value ?? '')
      && hasFollowingValue(tokens, identifierIndex + 2)) return { secretLike: true, operations };

    if (lower === 'convertto-securestring') {
      let hasPlainText = false;
      let hasNamedValue = false;
      let hasPositionalValue = false;
      let cursor = index + 1;
      while (cursor < tokens.length && tokens[cursor]!.value !== ';') {
        operations += 1;
        const commandValue = tokens[cursor]!.value;
        const commandLower = commandValue.toLowerCase();
        if (commandLower === '-asplaintext') hasPlainText = true;
        if (commandLower === '-string' && hasFollowingValue(tokens, cursor + 1)) hasNamedValue = true;
        if (commandValue && !commandValue.startsWith('-')) hasPositionalValue = true;
        cursor += 1;
      }
      if (hasPlainText && (hasNamedValue || hasPositionalValue)) return { secretLike: true, operations };
      index = cursor;
    }
  }
  return { secretLike: false, operations };
}

function containsCredentialAssignment(value: string, conservativeIdentifiers: boolean): boolean {
  return inspectCredentialSyntax(value, conservativeIdentifiers).secretLike;
}

function isSecretLikeValue(value: string, inspectScriptIdentifiers: boolean, runStructural: boolean): boolean {
  return SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value))
    || containsCredentialAssignment(value, inspectScriptIdentifiers)
    || (runStructural && windowContainsHighEntropyToken(value));
}

function isSemanticIdentifierPath(path: string): boolean {
  const key = path.split('.').at(-1)?.toLowerCase();
  return key === 'fieldkey' || key === 'name';
}

function safePathComponent(component: string): string {
  const sanitized = component.replace(/[^A-Za-z0-9_$-]/gu, '_');
  return (sanitized || '_').slice(0, 64);
}

function appendObjectPath(path: string, key: string): string {
  const component = safePathComponent(key);
  return (path ? `${path}.${component}` : component).slice(0, MAX_FIELD_PATH_LENGTH);
}

function appendArrayPath(path: string, index: number): string {
  return `${path}[${index}]`.slice(0, MAX_FIELD_PATH_LENGTH);
}

export type DefinitionInspectionResult =
  | { safe: true }
  | { safe: false; reason: 'secret_detected'; fieldPaths: string[] };

export function inspectDefinitionForSecrets(
  definition: unknown,
  resource?: PartnerExportResource,
): DefinitionInspectionResult {
  const fieldPaths: string[] = [];
  const seenPaths = new Set<string>();
  const ancestors = new Set<object>();
  let visited = 0;
  let traversalStopped = false;

  const addPath = (path: string) => {
    const bounded = (path || '_').slice(0, MAX_FIELD_PATH_LENGTH);
    if (fieldPaths.length < MAX_FIELD_PATHS && !seenPaths.has(bounded)) {
      seenPaths.add(bounded);
      fieldPaths.push(bounded);
    }
  };

  const canDereferenceChild = (path: string, depth: number): boolean => {
    if (depth > MAX_DEPTH || visited >= MAX_VISITED_VALUES) {
      addPath(path);
      traversalStopped = true;
      return false;
    }
    return true;
  };

  const visit = (value: unknown, path: string, depth: number, trustedRevision = false): void => {
    if (traversalStopped) return;
    visited += 1;
    if (depth > MAX_DEPTH || visited > MAX_VISITED_VALUES) {
      addPath(path);
      traversalStopped = true;
      return;
    }
    if (typeof value === 'string') {
      if (value.length > PARTNER_EXPORT_MAX_INSPECTABLE_STRING_LENGTH) {
        addPath(path);
        traversalStopped = true;
        return;
      }
      const runStructural = resource === undefined || shouldRunStructuralLayer(resource, path);
      if (!(trustedRevision && SHA256_PATTERN.test(value)) && (
        isSecretLikeValue(value, path.split('.').at(-1)?.toLowerCase() === 'content', runStructural)
        || (isSemanticIdentifierPath(path) && isSecretSemanticIdentifier(value))
      )) addPath(path);
      return;
    }
    if (!value || typeof value !== 'object') return;
    if (ancestors.has(value)) {
      addPath(path);
      traversalStopped = true;
      return;
    }
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index += 1) {
          if (traversalStopped) break;
          const childPath = appendArrayPath(path, index);
          const childDepth = depth + 1;
          if (!canDereferenceChild(childPath, childDepth)) break;
          visit(value[index], childPath, childDepth);
        }
        return;
      }
      const record = value as Record<string, unknown>;
      for (const key in record) {
        if (traversalStopped) break;
        if (!Object.hasOwn(record, key)) continue;
        const childPath = appendObjectPath(path, key);
        if (isForbiddenFieldName(key)) addPath(childPath);
        const childDepth = depth + 1;
        if (!canDereferenceChild(childPath, childDepth)) break;
        const child = record[key];
        visit(child, childPath, childDepth, childPath === 'revision');
      }
    } finally {
      ancestors.delete(value);
    }
  };

  visit(definition, '', 0);
  return fieldPaths.length === 0
    ? { safe: true }
    : { safe: false, reason: 'secret_detected', fieldPaths };
}

export interface PartnerExportBlockedIdentity {
  resource: PartnerExportResource;
  id: string;
  orgId: string;
}

export function buildSafeBlockedRecord(
  identity: PartnerExportBlockedIdentity,
  inspection: DefinitionInspectionResult,
): PartnerExportBlockedRecord {
  if (inspection.safe) throw new TypeError('A safe definition cannot produce blocked metadata.');
  return partnerExportBlockedRecordSchema.parse({
    resource: identity.resource,
    id: identity.id,
    orgId: identity.orgId,
    reason: inspection.reason,
    fieldPaths: inspection.fieldPaths.slice(0, MAX_FIELD_PATHS),
  });
}

export function safelyExportDefinition<T>(
  identity: PartnerExportBlockedIdentity,
  definition: T,
): { safe: true; definition: T } | { safe: false; blocked: PartnerExportBlockedRecord } {
  const inspection = inspectDefinitionForSecrets(definition, identity.resource);
  if (inspection.safe) return { safe: true, definition };
  return { safe: false, blocked: buildSafeBlockedRecord(identity, inspection) };
}

/** Stands where text was masked. It must pass this file's own checks, also in a field named `content`. */
export const PARTNER_EXPORT_MASK = '[masked by Breeze]';

const LINK_ORIGIN_PATTERN = /https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?=[/?#])/iu;
const HTTP_PATTERN = /https?:\/\//iu;
const HOST_PATTERN = /^https?:\/\/((?:[a-z0-9-]+\.)+[a-z]{2,})(?::\d{1,5})?$/iu;
// A key that ends in base64 text, and a piece of such text with the punctuation after it.
const BASE64_END_PATTERN = /(?<![A-Za-z0-9+/_=-])[A-Za-z0-9+/_=-]{32,}$/u;
const BASE64_PIECE_PATTERN = /^([A-Za-z0-9+/_=-]+)[.,;:!?)\]}']*$/u;
const PLAIN_WORD_PATTERN = /^(?:[A-Z]?[a-z]+|[A-Z]+)$/u;
/** The line lengths of PEM and MIME, which also give a block away whose line breaks became spaces. */
const BASE64_LINE_LENGTHS = new Set([64, 76]);

// What stands around a line without being part of it: `-`, `1.`, `|`, `a)`, and a short remark such as `(continued)`.
const LINE_MARKER_PATTERN = /^(?:[^\p{L}\p{N}]{1,3}|\(?(?:\d{1,3}|[a-z])[.)]:?)$/iu;
const REMARK_PATTERN = /^\([^()]+\)[.,:;]?$/u;
const SIMPLE_PART_PATTERN = /^(?:(?:[A-Z]?[a-z]+|[A-Z]+)\d{0,8}|\d+)$/u;

interface TextRun { text: string; start: number; end: number; masked: boolean }

/** Words, numbers and names such as `Server01` or `PC-0042`; a random piece of a key mixes letters and digits or cases. */
function readsLikeWords(text: string): boolean {
  return text.split(/[^\p{L}\p{N}]+/u).filter(Boolean).every((part) => SIMPLE_PART_PATTERN.test(part) || !/^[A-Za-z0-9]+$/u.test(part));
}

const isLineMarker = (text: string) => LINE_MARKER_PATTERN.test(text) || (REMARK_PATTERN.test(text) && readsLikeWords(text));

/**
 * The scheme and host of a link, when they may stay: what was flagged stands
 * behind them, and every part of the host reads like a word. Random text in a
 * host can be the start of the secret.
 */
function linkOriginToKeep(text: string): string | null {
  const match = LINK_ORIGIN_PATTERN.exec(text);
  const host = match && HOST_PATTERN.exec(match[0])?.[1];
  return match && host && readsLikeWords(host) && !windowContainsHighEntropyToken(match[0])
    && windowContainsHighEntropyToken(text.slice(match.index + match[0].length)) ? match[0] : null;
}

/**
 * Masks the rest of a wrapped secret in the lines next to a masked one, up and
 * down, up to the first line where nothing is masked. List markers and remarks
 * around a line do not count as part of it.
 *
 * - A line of one run is masked, whatever it looks like: the pieces of a
 *   secret can be short or read like a word. The first line of a block may have
 *   a label in front of its run.
 * - In a line of several runs, and across a blank line, the runs are masked
 *   that do not read like words. A masked link alone does not do that.
 */
function maskNeighbouringLines(value: string, runs: TextRun[]): void {
  // Lines hold words (split at spaces), words hold runs (split at quotes and angle brackets too).
  const all: TextRun[][][] = [];
  const blankBefore: boolean[] = [];
  let position = 0;
  for (const run of runs) {
    const gap = value.slice(position, run.start);
    position = run.end;
    const breaks = gap.match(/\r\n|\r|\n/gu)?.length ?? 0;
    if (all.length === 0 || breaks > 0) {
      all.push([[run]]);
      blankBefore.push(breaks > 1);
    } else if (/\s/u.test(gap)) all.at(-1)!.push([run]);
    else all.at(-1)!.at(-1)!.push(run);
  }
  // A line of markers only, such as `---`, ends a block like a blank line.
  const lines: TextRun[][][] = [];
  const blankLineBefore: boolean[] = [];
  let blank = false;
  for (const [index, words] of all.entries()) {
    blank ||= blankBefore[index]!;
    const content = words.filter((word) => word.some((run) => !isLineMarker(run.text)));
    if (content.length > 0) {
      lines.push(content);
      blankLineBefore.push(blank);
    }
    blank = content.length === 0;
  }

  const isMasked = (word: TextRun[]) => word.some((run) => run.masked);
  const mask = (word: TextRun[]) => { for (const run of word) run.masked = true; };
  const maskPieces = (line: TextRun[][], neighbour: TextRun[][]) => {
    if (!neighbour.some((word) => word.some((run) => run.masked && !HTTP_PATTERN.test(run.text)))) return;
    for (const word of line) {
      if (word.some((run) => !HTTP_PATTERN.test(run.text) && !readsLikeWords(run.text))) mask(word);
    }
  };

  for (let index = 1; index < lines.length; index += 1) {
    const above = lines[index - 1]!;
    if (!blankLineBefore[index] && lines[index]!.length === 1 && isMasked(above.at(-1)!)) mask(lines[index]![0]!);
    maskPieces(lines[index]!, above);
  }
  for (let index = lines.length - 2; index >= 0; index -= 1) {
    const words = lines[index]!;
    const below = lines[index + 1]!;
    if (!blankLineBefore[index + 1] && isMasked(below[0]!)) {
      const last = words.at(-1)!;
      const labelled = /[:=]$/u.test(words.at(-2)?.at(-1)?.text ?? '') || BASE64_END_PATTERN.test(last.at(-1)!.text);
      if (words.length === 1 || labelled) mask(last);
    }
    maskPieces(words, below);
  }
}

/**
 * Masks the rest of a wrapped base64 block whose line breaks became spaces or
 * blank lines. Ordinary words can follow there too, so here the length and the
 * look of a piece decide.
 */
function maskSpacedBlocks(value: string, allRuns: TextRun[]): void {
  const runs = allRuns.filter((run) => !isLineMarker(run.text));
  const gap = (index: number) => value.slice(runs[index]!.end, runs[index + 1]?.start ?? value.length);
  const endsLine = (index: number) => index === runs.length - 1 || /[\r\n]/u.test(gap(index));
  const joined = (index: number, ...lengths: number[]) => !/[<"`]/u.test(gap(index))
    && (/[\r\n]/u.test(gap(index)) || lengths.some((length) => BASE64_LINE_LENGTHS.has(length)));

  // Down: full lines, then one shorter line, which ends the block.
  for (let index = 0; index + 1 < runs.length; index += 1) {
    if (!runs[index]!.masked || LINK_ORIGIN_PATTERN.test(runs[index]!.text)) continue;
    const lineLength = BASE64_END_PATTERN.exec(runs[index]!.text)?.[0].length ?? 0;
    const next = runs[index + 1]!;
    const piece = BASE64_PIECE_PATTERN.exec(next.text)?.[1];
    if (lineLength === 0 || next.masked || !piece || piece.length > lineLength || PLAIN_WORD_PATTERN.test(piece)) continue;
    if (joined(index, lineLength) && (endsLine(index + 1) || BASE64_LINE_LENGTHS.has(lineLength))) next.masked = true;
  }
  // Up: long pieces only. The first one can be shorter than the next, when a label stood in front of it.
  for (let index = runs.length - 2; index >= 0; index -= 1) {
    const lineLength = BASE64_END_PATTERN.exec(runs[index]!.text)?.[0].length ?? 0;
    const below = BASE64_PIECE_PATTERN.exec(runs[index + 1]!.text)?.[1];
    if (runs[index + 1]!.masked && below && lineLength > 0 && joined(index, lineLength, below.length)) runs[index]!.masked = true;
  }
}

/**
 * Whether the mask would take away a credential word whose value stays. The
 * checks of the masked record look for that word, so without it they would let
 * the value out. Inside a flagged run the value goes with the word, except when
 * the run ends in the assignment.
 */
function masksCredentialLabel(runs: TextRun[], flagged: ReadonlySet<TextRun>): boolean {
  return runs.some((run) => run.masked && (flagged.has(run)
    ? isSecretSemanticIdentifier(/([A-Za-z][A-Za-z0-9_.-]*)['*_]*[:=]['*_]*$/u.exec(run.text.slice(-200))?.[1] ?? '')
    : inspectScriptCredentialIdentifiers(run.text).secretLike));
}

/**
 * Replace every run of text that the structural check flags (#15102). The
 * whole run up to the next space, quote or angle bracket goes, not only the
 * flagged characters, so no piece of a secret with other characters in it
 * stays behind. Of a link, a readable host stays: it says where the link led.
 * A text in which the mask would hide the label of a password comes back as it
 * is, so its record stays withheld.
 */
export function maskSecretLikeText(value: string): string {
  if (value.length > PARTNER_EXPORT_MAX_INSPECTABLE_STRING_LENGTH) return value;
  const runs: TextRun[] = [...value.matchAll(/[^\s<>"`]+/gu)].map((match) => ({
    text: match[0], start: match.index, end: match.index + match[0].length, masked: windowContainsHighEntropyToken(match[0]),
  }));
  const flagged = new Set(runs.filter((run) => run.masked));
  if (flagged.size === 0) return value;
  maskSpacedBlocks(value, runs);
  maskNeighbouringLines(value, runs);
  // The list markers between two masked pieces go with them, so that one mask stands for the block.
  let previous: number | null = null;
  for (const [index, run] of runs.entries()) {
    if (isLineMarker(run.text) && !run.masked) continue;
    if (run.masked && previous !== null && !linkOriginToKeep(runs[previous]!.text)) {
      for (let between = previous + 1; between < index; between += 1) runs[between]!.masked = true;
    }
    previous = run.masked ? index : null;
  }
  if (masksCredentialLabel(runs, flagged)) return value;

  let result = '';
  let position = 0;
  let previousWasBlock = false;
  for (const run of runs) {
    const between = value.slice(position, run.start);
    position = run.end;
    if (!run.masked) {
      result += between + run.text;
      previousWasBlock = false;
      continue;
    }
    const origin = linkOriginToKeep(run.text);
    if (origin) {
      result += `${between}${origin}/${PARTNER_EXPORT_MASK}`;
      previousWasBlock = false;
    } else {
      // One mask for the lines of one block.
      if (!(previousWasBlock && /^[\s>]*$/u.test(between))) result += between + PARTNER_EXPORT_MASK;
      previousWasBlock = true;
    }
  }
  return result + value.slice(position);
}

/**
 * Like {@link safelyExportDefinition}, but a record that is only stopped by
 * text in `maskableFields` is returned with that text masked and the fields
 * named in `maskedFields`. The masked record goes through every check again:
 * a known key format, a credential assignment or a match in any other field
 * still blocks the whole record. So does a text that the mask made too long for
 * `schema`: the response would fail on it. `revision` is computed over what is
 * returned.
 */
export function safelyExportMaskedDefinition<T extends { revision: string; maskedFields?: string[] }>(
  identity: PartnerExportBlockedIdentity,
  definition: T,
  maskableFields: ReadonlyArray<keyof T & string>,
  schema: { safeParse(value: unknown): { success: boolean } },
): ReturnType<typeof safelyExportDefinition<T>> {
  const original = safelyExportDefinition(identity, definition);
  if (original.safe) return original;

  const { revision: _revision, ...content } = definition;
  const masked: Record<string, unknown> = content;
  const maskedFields: string[] = [];
  for (const field of maskableFields) {
    const value = masked[field];
    if (typeof value !== 'string') continue;
    const text = maskSecretLikeText(value);
    if (text === value) continue;
    masked[field] = text;
    maskedFields.push(field);
  }
  if (maskedFields.length === 0) return original;

  masked.maskedFields = maskedFields;
  const result = safelyExportDefinition(identity, { ...masked, revision: computePartnerExportRevision(masked) } as unknown as T);
  return result.safe && schema.safeParse(result.definition).success ? result : original;
}
