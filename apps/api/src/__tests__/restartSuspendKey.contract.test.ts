/**
 * CONTRACT TEST — the BitLocker-suspend key stays server-only (#12321).
 *
 * An agent that understands `suspendBitLocker` on a restart command suspends
 * BitLocker before restarting. Only the server's own restart rules may put
 * that key on a command, never a route, API client, AI tool or fleet-finding
 * run. The fence lives in services/restartSuspendFence.ts and is applied at
 * every insert lane that takes a caller's payload, and again when a row is
 * handed to an agent.
 *
 * "Grep, don't judge": every place that inserts `device_commands` rows is
 * listed below with its exact number of insert statements, either as a fenced
 * lane or as a site whose payload the server builds. A new insert anywhere —
 * a new file, or one more insert in a listed file — fails this test until
 * someone reviews it and updates the count. The scan covers the API source,
 * the API's maintenance scripts and the `ee/` extensions compiled into the
 * API image.
 *
 * Plain unit test: reads the source tree.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, resolve } from 'path';

const REPO = resolve(import.meta.dirname, '../../../..');
const ROOTS = ['apps/api/src', 'apps/api/scripts', 'ee'];

/** The only files allowed to name the key, and why. */
const KEY_ALLOWED: Record<string, string> = {
  'apps/api/src/services/restartSuspendFence.ts': 'the key constant and the fence itself',
};

/** Insert lanes that take a caller's payload and apply the fence: path -> insert count. */
const FENCED_INSERTS: Record<string, number> = {
  // queueCommand and insertPreparedCommand each call the fence themselves; the
  // executeCommand precheck also refuses it first, with a clean result.
  'apps/api/src/services/commandQueue.ts': 2,
  // insertQueuedCommandInTransaction (fenced).
  'apps/api/src/services/commandQueueInsert.ts': 1,
  // The threshold scan is server-built; the continuation fallback copies the
  // earlier command's payload and is fenced before its raw insert.
  'apps/api/src/routes/agents/helpers.ts': 2,
};

/**
 * The functions that write a caller's payload, each of which must call the
 * fence in its own body — not merely somewhere in its file, where another
 * check that happens to run first would hide its removal (#13063 review).
 */
const FENCED_FUNCTIONS: Array<{ file: string; fn: string }> = [
  { file: 'apps/api/src/services/commandQueue.ts', fn: 'queueCommand' },
  { file: 'apps/api/src/services/commandQueue.ts', fn: 'insertPreparedCommand' },
  { file: 'apps/api/src/services/commandQueueInsert.ts', fn: 'insertQueuedCommandInTransaction' },
  { file: 'apps/api/src/services/dispatchDeviceCommand.ts', fn: 'prepareDeviceCommand' },
];

/** Insert sites whose payload the server builds itself: path -> insert count. */
const FIXED_PAYLOAD_INSERTS: Record<string, number> = {
  'apps/api/src/jobs/pamActuationWorker.ts': 1, // PAM actuation types, built from the approved grant
  'apps/api/src/routes/admin/abuse.ts': 1, // self_uninstall with { removeConfig: true }
  'apps/api/src/routes/devices/actuateElevation.ts': 1, // actuate_elevation built from the approved request
  'apps/api/src/routes/mobile.ts': 1, // reboot with the fixed payload { source: 'mobile' }
  'apps/api/src/services/desktopSessionStop.ts': 1, // desktop_stream_stop for a known session
  'apps/api/src/services/deviceUninstallDrain.ts': 1, // self_uninstall with { removeConfig: true }
  'apps/api/src/services/tenantOffboarding.ts': 1, // self_uninstall with { removeConfig: true }
  'apps/api/src/services/wakeOnLan.ts': 1, // wake_on_lan relay payload built from device MACs
  'apps/api/scripts/recover-stuck-agents.ts': 1, // operator recovery command with a fixed marker payload
  'apps/api/scripts/device-list-query-benchmark.ts': 1, // synthetic install_patches history for the benchmark's own seeded devices; fixed payload
};

// Case-insensitive, like the fence itself (#13063 review).
const KEY_WORD = /(?<![A-Za-z0-9_])suspendbitlocker(?![A-Za-z0-9_])/i;
/**
 * Drizzle inserts (`.insert(deviceCommands)`, `.insert(schema.deviceCommands)`)
 * and raw SQL (`INSERT INTO device_commands`, `"device_commands"`,
 * `public.device_commands`, `${deviceCommands}`).
 */
const INSERT = /\.insert\(\s*(?:[A-Za-z_$][\w$]*\.)*deviceCommands\s*\)|INSERT\s+INTO\s+(?:\$\{\s*(?:[A-Za-z_$][\w$]*\.)*deviceCommands\s*\}|(?:"?public"?\.)?"?device_commands"?\b)/gi;
/** An aliased import would hide inserts from the pattern above. */
const ALIASED_IMPORT = /\bdeviceCommands\s+as\s+[A-Za-z_$]/;

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__tests__' || name === '__snapshots__' || name === 'dist') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (full.endsWith('.ts') && !full.endsWith('.test.ts') && !full.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

const files = ROOTS.flatMap((root) => walk(join(REPO, root))).map((file) => ({
  rel: relative(REPO, file).replaceAll('\\', '/'),
  text: readFileSync(file, 'utf8'),
}));

function insertCount(text: string): number {
  return text.match(INSERT)?.length ?? 0;
}

describe('contract: suspendBitLocker is server-only (#12321)', () => {
  it('scans the API source', () => {
    expect(files.some((f) => f.rel === 'apps/api/src/services/restartSuspendFence.ts')).toBe(true);
  });

  it('is named only in the allowlisted files', () => {
    const offenders = files.filter((f) => KEY_WORD.test(f.text) && !(f.rel in KEY_ALLOWED)).map((f) => f.rel);
    expect(
      offenders,
      'import RESTART_SUSPEND_PAYLOAD_KEY from services/restartSuspendFence.ts instead of naming the key',
    ).toEqual([]);
  });

  it('every device_commands insert is a listed fenced lane or a listed server-built payload, with its exact count', () => {
    const expected: Record<string, number> = { ...FENCED_INSERTS, ...FIXED_PAYLOAD_INSERTS };
    const actual: Record<string, number> = {};
    for (const f of files) {
      const n = insertCount(f.text);
      if (n > 0) actual[f.rel] = n;
    }
    expect(
      actual,
      'a new device_commands insert must refuse suspendBitLocker (services/restartSuspendFence.ts) or build its '
        + 'payload server-side; review it, then list it here with its insert count',
    ).toEqual(expected);
  });

  it('every fenced function calls the fence in its own body', () => {
    const missing = FENCED_FUNCTIONS.filter(({ file, fn }) => {
      const text = files.find((f) => f.rel === file)?.text ?? '';
      const start = text.search(new RegExp(`\\bfunction ${fn}\\(`));
      if (start < 0) return true;
      // Top-level functions here end at the first closing brace in column 0.
      const end = text.indexOf('\n}\n', start);
      const body = text.slice(start, end < 0 ? undefined : end);
      return !/\b(?:assertNoRestartSuspendKey|payloadCarriesRestartSuspendKey)\(/.test(body);
    }).map(({ file, fn }) => `${file}: ${fn}`);
    expect(missing, 'a payload-writing function lost its own call to the suspendBitLocker fence').toEqual([]);
  });

  it('the fenced lanes still apply the fence', () => {
    const unfenced = Object.keys(FENCED_INSERTS).filter((rel) => {
      const text = files.find((f) => f.rel === rel)?.text ?? '';
      return !/\b(?:assertNoRestartSuspendKey|payloadCarriesRestartSuspendKey)\(/.test(text);
    });
    expect(unfenced).toEqual([]);
  });

  it('no file imports deviceCommands under an alias the insert scan would miss', () => {
    expect(files.filter((f) => ALIASED_IMPORT.test(f.text)).map((f) => f.rel)).toEqual([]);
  });

  it('has no stale key allowlist entries', () => {
    const stale = Object.keys(KEY_ALLOWED).filter((rel) => !KEY_WORD.test(files.find((f) => f.rel === rel)?.text ?? ''));
    expect(stale).toEqual([]);
  });
});
