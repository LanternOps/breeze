const EXCERPT_MAX_CHARS = 140;
const SCAN_CHARS = 4096;

/** Last non-empty line, read from the end so a large output is not split whole. */
function lastLine(text?: string | null): string {
  if (!text) return '';
  for (let size = SCAN_CHARS; ; size *= 8) {
    let from = Math.max(0, text.length - size);
    // Some outputs carry a literal "\n": never start between the two characters.
    if (from > 0 && text[from - 1] === '\\') from--;
    const lines = text.slice(from).replace(/\\r\\n|\\n/g, '\n').split(/\r?\n/);
    // The first line may have been cut, unless the scan reached the start.
    for (let i = lines.length - 1; i >= (from > 0 ? 1 : 0); i--) {
      const line = lines[i]!.trim();
      if (line) return line;
    }
    if (from === 0) return '';
  }
}

/**
 * One-line excerpt of a script run's output: the last non-empty stdout line
 * (scripts conventionally end with their summary), else the error message,
 * else the last non-empty stderr line. Empty string when the run produced
 * nothing.
 */
export function outputExcerpt(run: {
  stdout?: string | null;
  stderr?: string | null;
  errorMessage?: string | null;
}): string {
  const raw = lastLine(run.stdout) || run.errorMessage?.trim() || lastLine(run.stderr);
  if (raw.length <= EXCERPT_MAX_CHARS) return raw;
  return `${raw.slice(0, EXCERPT_MAX_CHARS - 1)}…`;
}
