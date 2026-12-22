/**
 * The engine behind the `pattern` of a text custom field.
 *
 * It matches with RE2, whose running time grows linearly with the length of
 * the value whatever the pattern looks like. The library keeps every compiled
 * pattern in a WebAssembly heap of a fixed size, and gives a pattern's part of
 * it back only when that pattern is deleted. So this file:
 *
 *  - loads the library on first use, as a copy of its own;
 *  - deletes a compiled pattern when it leaves the small cache, and right after
 *    a check that only asks whether it compiles;
 *  - starts a new copy when the heap of the current one is used up.
 *
 * Nothing here throws. A pattern that cannot be used answers `null`, and the
 * caller decides what that means for the value.
 */
import { createRequire } from 'node:module';
import type { RE2 } from 're2-wasm';

/** What a new or changed pattern may be. A stored one may be larger. */
export const MAX_PATTERN_LENGTH = 500;
export const MAX_PATTERN_REPEAT = 255;
const MAX_COMPILED_PATTERNS = 20;

interface CompiledPattern {
  test(value: string): boolean;
  free(): void;
}
/** `null` for a pattern that is not valid; throws when the library itself fails. */
type Compile = (pattern: string) => CompiledPattern | null;
interface Wrapper {
  capturingGroupNames(): unknown;
  delete(): void;
}

let library: Compile | null = null;
/** Least recently used first. `null` marks a pattern that cannot be used. */
const compiledPatterns = new Map<string, CompiledPattern | null>();

// The group names would be read into objects of the heap that nobody deletes,
// and they are not needed for a yes or no.
const NO_GROUP_NAMES = { keys: () => ({ size: () => 0 }) };

function loadLibrary(): Compile {
  const load = createRequire(typeof __filename === 'string' ? __filename : import.meta.url);
  // A copy apart from the module cache: this heap can be replaced without
  // touching a pattern that belongs to another user of the library.
  const entry = load.resolve('re2-wasm');
  const root = entry.slice(0, entry.lastIndexOf('re2-wasm') + 're2-wasm'.length);
  const kept = Object.entries(load.cache).filter(([file]) => file.startsWith(root));
  for (const [file] of kept) delete load.cache[file];
  let Base: typeof RE2;
  try {
    Base = (load('re2-wasm') as { RE2: typeof RE2 }).RE2;
  } finally {
    for (const file of Object.keys(load.cache)) if (file.startsWith(root)) delete load.cache[file];
    for (const [file, module] of kept) load.cache[file] = module;
  }

  return (pattern) => {
    let wrapper: Wrapper | null = null;
    // The constructor assigns `wrapper` and then throws for an invalid pattern,
    // which leaves the caller nothing to delete. The setter keeps it.
    class Pattern extends Base {}
    Object.defineProperty(Pattern.prototype, 'wrapper', {
      get: () => wrapper,
      set: (value: Wrapper) => {
        value.capturingGroupNames = () => NO_GROUP_NAMES;
        wrapper = value;
      },
    });
    const free = () => {
      wrapper?.delete();
      wrapper = null;
    };
    try {
      const re = new Pattern(pattern, 'gu');
      return {
        test: (value) => {
          re.lastIndex = 0;
          return re.test(value);
        },
        free,
      };
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      free();
      return null;
    }
  };
}

/** Forget the copy of the library, and with it every pattern compiled in it. */
function dropLibrary() {
  library = null;
  for (const [pattern, compiled] of compiledPatterns) if (compiled) compiledPatterns.delete(pattern);
}

/**
 * Runs `use`, or answers null when the library fails. Other patterns may have
 * taken the memory `use` needed: then it runs once more with a new copy.
 */
function withLibrary<T>(use: (compile: Compile) => T): T | null {
  for (let attempt = 0; attempt < 2; attempt++) {
    const shared = [...compiledPatterns.values()].some((compiled) => compiled !== null);
    try {
      return use((library ??= loadLibrary()));
    } catch (error) {
      dropLibrary();
      console.error('[custom-fields] the pattern library failed and is loaded again', {
        error: error instanceof Error ? error.message : String(error),
      });
      if (!shared) break;
    }
  }
  return null;
}

function remember(pattern: string, compiled: CompiledPattern | null) {
  compiledPatterns.delete(pattern);
  compiledPatterns.set(pattern, compiled);
  if (compiledPatterns.size <= MAX_COMPILED_PATTERNS) return;
  const [oldest, evicted] = compiledPatterns.entries().next().value!;
  compiledPatterns.delete(oldest);
  evicted?.free();
}

/** Whether `value` matches, or null when it could not be checked. */
export function matchesPattern(pattern: string, value: string): boolean | null {
  if (compiledPatterns.get(pattern) === null) {
    remember(pattern, null);
    return null;
  }
  let usable = false;
  const matched = withLibrary((compile) => {
    usable = false;
    const compiled = compiledPatterns.get(pattern) ?? compile(pattern);
    remember(pattern, compiled);
    usable = compiled !== null;
    return compiled ? compiled.test(value) : null;
  });
  // A failed match says something about this value, a failed compile about the pattern.
  if (matched === null && !usable) remember(pattern, null);
  return matched;
}

/**
 * Whether the pattern compiles. Keeps nothing of it. `too_costly` is one that
 * used up the memory of the library; finding that out holds up the process.
 */
export function checkPattern(pattern: string): 'usable' | 'invalid' | 'too_costly' {
  const valid = withLibrary((compile) => {
    const compiled = compile(pattern);
    compiled?.free();
    return compiled !== null;
  });
  return valid === null ? 'too_costly' : valid ? 'usable' : 'invalid';
}

/** Whether a pattern is longer, or repeats more often, than a new rule may. */
export function isPatternTooLarge(pattern: string): boolean {
  if (pattern.length > MAX_PATTERN_LENGTH) return true;
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '\\') {
      i++;
      // \p{Greek} and \x{100} are no repeat counts.
      if (/[pPxu]/.test(pattern[i] ?? '') && pattern[i + 1] === '{') i = Math.max(i, pattern.indexOf('}', i));
    } else if (inClass) {
      if (char === ']') inClass = false;
    } else if (char === '[') {
      inClass = true;
      if (pattern[i + 1] === '^') i++;
      // A bracket that comes first is a character of the class.
      if (pattern[i + 1] === ']') i++;
    } else if (char === '{') {
      const counts = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i));
      if (counts && [counts[1], counts[2]].some((count) => Number(count || 0) > MAX_PATTERN_REPEAT)) return true;
    }
  }
  return false;
}
