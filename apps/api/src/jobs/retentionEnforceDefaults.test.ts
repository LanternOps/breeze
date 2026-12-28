/**
 * Which retention jobs delete by default. Exactly five operational-telemetry
 * flags default to enforce; every other `retentionEnforceFromEnv` call must
 * default to report-only. Deletion cannot be undone, so this scans every call
 * site in the API source rather than trusting each job's own test: a new or
 * edited job that ships `true` fails here until it is added on purpose.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

import { RETENTION_ENFORCE_BY_DEFAULT_FLAGS } from '../config/validate';

const SRC = join(__dirname, '..');

const EXPECTED_ENFORCE_BY_DEFAULT = [
  'AGENT_HEALTH_OBSERVATION_RETENTION_ENFORCE',
  'FILESYSTEM_SNAPSHOT_RETENTION_ENFORCE',
  // #13202: BitLocker restart event receipts only dedupe the agent's resends.
  'RESTART_BITLOCKER_EVENT_RECEIPT_RETENTION_ENFORCE',
  'SOFTWARE_INVENTORY_OBSERVATION_RETENTION_ENFORCE',
  'USER_NOTIFICATION_READ_RETENTION_ENFORCE',
];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === 'node_modules' || name === '__tests__') continue;
      out.push(...sourceFiles(path));
    } else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts')) {
      out.push(path);
    }
  }
  return out;
}

interface Call { file: string; name: string; codeDefault: string }

/** Resolve a name argument: a string literal, or a same-file `const X = '...'`. */
function resolveName(arg: string, text: string): string {
  const literal = /^'([A-Z0-9_]+)'$/.exec(arg);
  if (literal) return literal[1]!;
  const constant = new RegExp(`const\\s+${arg}\\s*=\\s*'([A-Z0-9_]+)'`).exec(text);
  return constant ? constant[1]! : `<unresolved ${arg}>`;
}

function collectCalls(): Call[] {
  const calls: Call[] = [];
  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, 'utf8');
    if (!text.includes('retentionEnforceFromEnv(')) continue;
    // Call sites only: skip the definition and mentions inside comments.
    const re = /(?<!function\s)retentionEnforceFromEnv\(\s*([^,()]+?)\s*,\s*([^,()]+?)\s*,\s*([^,()]+?)\s*\)/g;
    for (const m of text.matchAll(re)) {
      const lineStart = text.lastIndexOf('\n', m.index) + 1;
      const prefix = text.slice(lineStart, m.index).trim();
      if (prefix.startsWith('*') || prefix.startsWith('//')) continue;
      if (m[1] === 'logPrefix') continue; // the definition's own parameter list
      calls.push({ file: relative(SRC, file), name: resolveName(m[2]!, text), codeDefault: m[3]! });
    }
  }
  return calls;
}

describe('retention enforce defaults (every call site)', () => {
  const calls = collectCalls();

  it('finds the whole set of gated retention flags (not a vacuous scan)', () => {
    expect(calls.length).toBeGreaterThanOrEqual(24);
    expect(calls.filter((c) => c.name.startsWith('<unresolved'))).toEqual([]);
  });

  it('every call site passes a literal true or false code default', () => {
    expect(calls.filter((c) => c.codeDefault !== 'true' && c.codeDefault !== 'false')).toEqual([]);
  });

  it('only the five operational-telemetry flags enforce by default; every other flag is report-only', () => {
    const enforcing = calls.filter((c) => c.codeDefault === 'true').map((c) => c.name).sort();
    expect(enforcing).toEqual(EXPECTED_ENFORCE_BY_DEFAULT);
    const reportOnly = calls.filter((c) => c.codeDefault === 'false').map((c) => c.name);
    for (const name of EXPECTED_ENFORCE_BY_DEFAULT) expect(reportOnly).not.toContain(name);
  });

  it('the boot warning in validate.ts names exactly the flags the code enforces by default', () => {
    expect([...RETENTION_ENFORCE_BY_DEFAULT_FLAGS].sort()).toEqual(EXPECTED_ENFORCE_BY_DEFAULT);
  });
});
