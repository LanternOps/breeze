/**
 * Contract (#12956 W03a, A10; plan D4, D5; wave map C7 "Proof"):
 * `ai_agent_fix_watches.wisp_proof_command_id` has exactly one writer, the
 * proof read's record step in `services/wisp/serviceProof.ts`, and that
 * writer reads the hold window before it writes.
 *
 * The database guard (`ai_agent_fix_watches_wisp_proof_guard`) checks that
 * the id names a `get_service` row for the watch's device created after the
 * reservation, but it cannot check that the hold window was clean when the
 * proof was recorded. Once retention has removed the window's rows, credit
 * rests on that record-time check alone (D5). This scan keeps a second writer,
 * one that would skip the check, from appearing.
 *
 *  - What it collects, in every non-test file of apps/api/src except the
 *    Drizzle schema: a raw `wisp_proof_command_id =` (an assignment, or an
 *    equality a reader would write; neither belongs anywhere else), a raw
 *    `INSERT INTO ai_agent_fix_watches` whose column list names the column,
 *    and a Drizzle `wispProofCommandId:` object key (`.set({...})` or
 *    `.values({...})`). Readers write `IS NULL` / `IS NOT NULL`, or read the
 *    column through `aiAgentFixWatches.wispProofCommandId`.
 *  - When it fails: a write site sits anywhere but the record step; the
 *    record step no longer writes (stale); its write no longer follows its
 *    `readWispHoldWindow` call; or the scan read almost nothing.
 *
 * Known residual: a write through a column name built at run time (a generic
 * row copier) is not seen.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const WRITER_FILE = 'services/wisp/serviceProof.ts';

const RAW_WRITE = /\bwisp_proof_command_id\s*=(?!=)/;
const RAW_INSERT = /INSERT\s+INTO\s+ai_agent_fix_watches\b[^;]*?\bwisp_proof_command_id\b/i;
const DRIZZLE_WRITE = /\bwispProofCommandId\s*:/;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === 'node_modules' || name === '__tests__') continue;
      out.push(...sourceFiles(path));
    } else if (name.endsWith('.ts') && !name.endsWith('.d.ts') && !/\.(test|spec)\.ts$/.test(name)) {
      out.push(path);
    }
  }
  return out;
}

function isCode(line: string): boolean {
  return !/^\s*(\*|\/\/|\/\*)/.test(line);
}

const FILES = sourceFiles(SRC_ROOT)
  .map((file) => {
    const text = readFileSync(file, 'utf8');
    return { rel: relative(SRC_ROOT, file).split(sep).join('/'), text, lines: text.split('\n') };
  })
  .filter(({ rel }) => !rel.startsWith('db/schema/'));

/** Code lines (1-based) of `rel` that write the column. */
function writeLines(lines: string[]): number[] {
  const out: number[] = [];
  lines.forEach((line, i) => {
    if (isCode(line) && (RAW_WRITE.test(line) || DRIZZLE_WRITE.test(line))) out.push(i + 1);
  });
  return out;
}

describe('wisp_proof_command_id has one writer, which checks the hold window first (#12956 W03a, A10)', () => {
  it('the scan read the source tree', () => {
    expect(FILES.length).toBeGreaterThan(500);
  });

  it('the record step is the only write site', () => {
    const sites = FILES
      .map(({ rel, lines, text }) => ({ rel, count: writeLines(lines).length + (RAW_INSERT.test(text) ? 1 : 0) }))
      .filter(({ count }) => count > 0);
    expect(sites).toEqual([{ rel: WRITER_FILE, count: 1 }]);
  });

  it('the write is inside the record step, after its hold-window read', () => {
    const writer = FILES.find(({ rel }) => rel === WRITER_FILE);
    expect(writer).toBeDefined();
    const lines = writer!.lines;
    const start = lines.findIndex((line) => /^async function record\(/.test(line));
    expect(start).toBeGreaterThanOrEqual(0);
    const length = lines.slice(start + 1).findIndex((line) => /^}/.test(line));
    expect(length).toBeGreaterThan(0);
    const body = lines.slice(start, start + 1 + length);
    const window = body.findIndex((line) => isCode(line) && /\breadWispHoldWindow\(/.test(line));
    const [write] = writeLines(body);
    expect(window).toBeGreaterThanOrEqual(0);
    expect(write).toBeDefined();
    expect(write! - 1).toBeGreaterThan(window);
  });
});
