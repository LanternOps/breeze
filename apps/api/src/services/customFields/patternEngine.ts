/**
 * The engine behind the `pattern` of a text custom field: RE2, whose running
 * time grows linearly with the length of the value whatever the pattern looks
 * like. The library starts its WebAssembly module, and a timer with it, when it
 * is loaded, so that happens on first use and not when this file is imported.
 */
import { createRequire } from 'node:module';
import type { RE2 } from 're2-wasm';

let library: typeof RE2 | null = null;

function loadLibrary(): typeof RE2 {
  const load = createRequire(typeof __filename === 'string' ? __filename : import.meta.url);
  return (load('re2-wasm') as { RE2: typeof RE2 }).RE2;
}

/**
 * Compiled patterns, kept because an import checks one definition's pattern
 * once per row. `null` marks a pattern the engine cannot compile.
 */
const compiledPatterns = new Map<string, RE2 | null>();
const MAX_COMPILED_PATTERNS = 200;

export function compiledPattern(pattern: string): RE2 | null {
  const cached = compiledPatterns.get(pattern);
  if (cached !== undefined) return cached;
  if (compiledPatterns.size >= MAX_COMPILED_PATTERNS) compiledPatterns.clear();
  let re: RE2 | null = null;
  try {
    re = new (library ??= loadLibrary())(pattern, 'gu');
  } catch {
    // Not a pattern this engine knows.
  }
  compiledPatterns.set(pattern, re);
  return re;
}
