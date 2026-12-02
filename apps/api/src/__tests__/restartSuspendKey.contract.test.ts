/**
 * CONTRACT TEST — the BitLocker-suspend key stays server-only (#12321).
 *
 * An agent that understands `suspendBitLocker` on a restart command suspends
 * BitLocker before restarting. Until the server-side rules exist, and after
 * they exist, no client may put that key on a command: only the server's own
 * restart decision may. The fence lives in services/restartSuspendFence.ts and
 * is applied at every insert lane that takes a caller's payload, and again when
 * a row is handed to an agent.
 *
 * This test fails when:
 *  - the key is named anywhere in the API outside the allowlist below, or
 *  - a new file inserts `device_commands` rows without either applying the
 *    fence or being listed as an insert site whose payload the server builds.
 *
 * Plain unit test: reads the source tree.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, resolve } from 'path';

const SRC = resolve(import.meta.dirname, '..');

/** The only API files allowed to name the key, and why. */
const KEY_ALLOWED: Record<string, string> = {
  'services/restartSuspendFence.ts': 'the key constant and the fence itself',
};

/**
 * Files that insert `device_commands` rows with a payload the server builds
 * itself (no caller-supplied keys), so they need no fence. Every other insert
 * site must apply the fence.
 */
const FIXED_PAYLOAD_INSERTS: Record<string, string> = {
  'jobs/pamActuationWorker.ts': 'PAM actuation types, payload built from the approved grant',
  'routes/admin/abuse.ts': 'self_uninstall with { removeConfig: true }',
  'routes/agents/helpers.ts': 'filesystem analysis payload built server-side',
  'routes/devices/actuateElevation.ts': 'actuate_elevation built from the approved request',
  'routes/mobile.ts': 'reboot with the fixed payload { source: "mobile" }',
  'services/desktopSessionStop.ts': 'desktop_stream_stop for a known session',
  'services/deviceUninstallDrain.ts': 'self_uninstall with { removeConfig: true }',
  'services/tenantOffboarding.ts': 'self_uninstall with { removeConfig: true }',
  'services/wakeOnLan.ts': 'wake_on_lan relay payload built from device MACs',
};

const KEY_WORD = /(?<![A-Za-z0-9_])suspendBitLocker(?![A-Za-z0-9_])/;
const INSERTS_COMMANDS = /\.insert\(\s*deviceCommands\s*\)|INSERT\s+INTO\s+(?:public\.)?device_commands\b/i;
const APPLIES_FENCE = /\b(?:payloadCarriesRestartSuspendKey|assertNoRestartSuspendKey)\b/;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__tests__' || name === '__snapshots__') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (full.endsWith('.ts') && !full.endsWith('.test.ts') && !full.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

const files = walk(SRC).map((file) => ({
  rel: relative(SRC, file).replaceAll('\\', '/'),
  text: readFileSync(file, 'utf8'),
}));

describe('contract: suspendBitLocker is server-only (#12321)', () => {
  it('is named only in the allowlisted API files', () => {
    const offenders = files
      .filter((f) => KEY_WORD.test(f.text) && !(f.rel in KEY_ALLOWED))
      .map((f) => f.rel);
    expect(
      offenders,
      'import RESTART_SUSPEND_PAYLOAD_KEY from services/restartSuspendFence.ts instead of naming the key',
    ).toEqual([]);
  });

  it('every file that inserts device_commands applies the fence or builds a fixed payload', () => {
    const unfenced = files
      .filter((f) => INSERTS_COMMANDS.test(f.text) && !APPLIES_FENCE.test(f.text) && !(f.rel in FIXED_PAYLOAD_INSERTS))
      .map((f) => f.rel);
    expect(
      unfenced,
      'a new device_commands insert lane must refuse suspendBitLocker (services/restartSuspendFence.ts), '
        + 'or be listed in FIXED_PAYLOAD_INSERTS with the reason its payload is server-built',
    ).toEqual([]);
  });

  it('has no stale allowlist entries', () => {
    const byRel = new Map(files.map((f) => [f.rel, f.text]));
    const staleKey = Object.keys(KEY_ALLOWED).filter((rel) => !KEY_WORD.test(byRel.get(rel) ?? ''));
    const staleInsert = Object.keys(FIXED_PAYLOAD_INSERTS).filter((rel) => !INSERTS_COMMANDS.test(byRel.get(rel) ?? ''));
    expect({ staleKey, staleInsert }).toEqual({ staleKey: [], staleInsert: [] });
  });
});
