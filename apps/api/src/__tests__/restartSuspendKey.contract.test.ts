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
  // self_uninstall with { removeConfig: true }: the drain's first hand-off,
  // and the re-delivery of a failed device-remove hand-off (#12714).
  'apps/api/src/services/deviceUninstallDrain.ts': 2,
  'apps/api/src/services/tenantOffboarding.ts': 1, // self_uninstall with { removeConfig: true }
  'apps/api/src/services/wakeOnLan.ts': 1, // wake_on_lan relay payload built from device MACs
  'apps/api/scripts/recover-stuck-agents.ts': 1, // operator recovery command with a fixed marker payload
  'apps/api/scripts/device-list-query-benchmark.ts': 1, // synthetic install_patches history for the benchmark's own seeded devices; fixed payload
};

/**
 * #13202 — the server-only marker (`device_commands.bitlocker_suspend`, the
 * `bitlockerSuspend` column / queueCommand option / claim candidate field).
 * Only these files may name it, so no route schema, validator, AI tool or
 * other caller can map an input onto it. Scanned in the API roots above and
 * in `packages/shared/src` (where route input schemas live).
 */
const MARKER_ALLOWED: Record<string, string> = {
  'apps/api/src/db/schema/devices.ts': 'the column',
  'apps/api/src/services/commandQueue.ts': 'the queueCommand option and its insert',
  'apps/api/src/services/dispatchDeviceCommand.ts': 'prepareDeviceCommand passes the option on the decision',
  'apps/api/src/routes/mobile.ts': 'the mobile reboot\'s raw insert, on the decision',
  'apps/api/src/services/restartBitLocker.ts': 'the decision (documentation only)',
  'apps/api/src/services/restartSuspendFence.ts': 'the claim-time rule',
  'apps/api/src/services/commandClaimEligibility.ts': 'the claim candidate field',
  'apps/api/src/services/commandDispatch.ts': 'the push claim reads the column',
  'apps/api/src/services/aiDispatch.ts': 'aiQueueCommand omits the option from its type and drops it (never sets it)',
};

/** The only places that SET the marker, each on the decision's say-so. */
const MARKER_SETTERS: Record<string, string> = {
  'apps/api/src/services/commandQueue.ts': 'its own insert, from the option',
  'apps/api/src/services/dispatchDeviceCommand.ts': 'prepareDeviceCommand, from decideRestartBitLocker',
  'apps/api/src/routes/mobile.ts': 'runNonScriptQuickAction, from decideRestartBitLocker',
};

/**
 * #13203 — the operator's per-restart choice (`bitLockerChoice`). Every
 * listed file names the field; a stale-entry test below fails when one stops.
 */
const CHOICE_ALLOWED: Record<string, string> = {
  'apps/api/src/routes/devices/commands.ts': 'the console reboot route',
  'apps/api/src/routes/devices/schemas.ts': 'the console command body schema',
  'apps/api/src/routes/devices/forceReboot.ts': 'the console force-reboot route',
  'apps/api/src/routes/devices/bitLockerChoiceGuard.ts': 'the route-side shared guard',
  'apps/api/src/openapi.ts': 'the published request schema',
  'apps/api/src/services/dispatchDeviceCommand.ts': 'the dispatch seam consumes it',
  'apps/api/src/services/aiDispatch.ts': 'the AI lane omits it and drops it',
};

const CHOICE_WORD = /(?<![A-Za-z0-9_])bitLockerChoice(?![A-Za-z0-9_])/;

const MARKER_WORD =/(?<![A-Za-z0-9_])(?:bitlockerSuspend|bitlocker_suspend)(?![A-Za-z0-9_])/;
const MARKER_SET = /\bbitlockerSuspend\s*:\s*true\b/;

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

const sharedFiles = walk(join(REPO, 'packages/shared/src')).map((file) => ({
  rel: relative(REPO, file).replaceAll('\\', '/'),
  text: readFileSync(file, 'utf8'),
}));

/** The body of a top-level function: from its declaration to the first closing brace in column 0. */
function functionBody(text: string, fn: string): string | null {
  const start = text.search(new RegExp(`\\bfunction ${fn}\\(`));
  if (start < 0) return null;
  const end = text.indexOf('\n}\n', start);
  return text.slice(start, end < 0 ? undefined : end);
}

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

  it('#13202: the server-only marker is named only in the allowlisted files', () => {
    const offenders = [...files, ...sharedFiles]
      .filter((f) => MARKER_WORD.test(f.text) && !(f.rel in MARKER_ALLOWED))
      .map((f) => f.rel);
    expect(
      offenders,
      'bitlocker_suspend is set only by the restart decision; no route, validator or tool may name it',
    ).toEqual([]);
    const stale = Object.keys(MARKER_ALLOWED).filter((rel) => !MARKER_WORD.test(files.find((f) => f.rel === rel)?.text ?? ''));
    expect(stale).toEqual([]);
  });

  it('#13202: the marker is set only on the decision path', () => {
    const setters = [...files, ...sharedFiles].filter((f) => MARKER_SET.test(f.text)).map((f) => f.rel).sort();
    expect(setters).toEqual(Object.keys(MARKER_SETTERS).sort());

    // Inside the functions that ask the decision, not elsewhere in their files.
    for (const [file, fn] of [
      ['apps/api/src/services/dispatchDeviceCommand.ts', 'prepareDeviceCommand'],
      ['apps/api/src/routes/mobile.ts', 'runNonScriptQuickAction'],
    ] as const) {
      const text = files.find((f) => f.rel === file)?.text ?? '';
      const body = functionBody(text, fn) ?? '';
      expect(body, `${file}: ${fn} sets the marker`).toMatch(MARKER_SET);
      expect(body, `${file}: ${fn} asks the decision`).toMatch(/\bdecideRestartBitLocker\(/);
      const outside = text.replace(body, '');
      expect(MARKER_SET.test(outside), `${file}: the marker is set outside ${fn}`).toBe(false);
    }
  });

  // #13202 review: the AI's bare queue lane neither types nor forwards the
  // option (the runtime half is in services/aiDispatch.test.ts).
  it('#13202: aiQueueCommand omits bitlockerSuspend from its options', () => {
    const text = files.find((f) => f.rel === 'apps/api/src/services/aiDispatch.ts')?.text ?? '';
    const body = functionBody(text, 'aiQueueCommand') ?? '';
    expect(text).toMatch(/options: Omit<Parameters<typeof queueCommand>\[4\] & object, 'aiOrigin' \| 'bitlockerSuspend' \| 'preread'>/);
    expect(body).toMatch(/bitlockerSuspend: _serverOnly, \.\.\.forwarded/);
  });

  // #13203: the per-restart operator choice is a console decision. Only the
  // console restart routes, their schemas, the dispatch seam and the decision
  // may name the field, so no AI tool, worker or other lane can carry it.
  // Case-sensitive, so `RestartBitLockerChoice` / `isRestartBitLockerChoice`
  // (the shared type and guard) do not match: the lookbehind rejects a
  // preceding letter.
  it('only the console restart routes, their schemas, the dispatch seam and the decision name bitLockerChoice', () => {
    const offenders = [...files, ...sharedFiles]
      .filter((f) => CHOICE_WORD.test(f.text) && !(f.rel in CHOICE_ALLOWED))
      .map((f) => f.rel);
    expect(
      offenders,
      'bitLockerChoice is an operator decision on the console restart routes; no other lane may name it',
    ).toEqual([]);
  });

  it('has no stale choice allowlist entries', () => {
    const stale = Object.keys(CHOICE_ALLOWED).filter(
      (rel) => !CHOICE_WORD.test([...files, ...sharedFiles].find((f) => f.rel === rel)?.text ?? ''),
    );
    expect(stale).toEqual([]);
  });

  it('has no stale key allowlist entries', () => {
    const stale = Object.keys(KEY_ALLOWED).filter((rel) => !KEY_WORD.test(files.find((f) => f.rel === rel)?.text ?? ''));
    expect(stale).toEqual([]);
  });
});
