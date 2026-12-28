import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import {
  agentAcceptsServedEdition,
  agentBinaryUpdateDispatchRefusal,
  AGENT_BINARY_UPDATE_COMMAND_TYPES,
  effectiveWatchdogEdition,
} from './agentEditionCompat';

const ORIGINAL_EDITION = process.env.BINARY_EDITION;

afterEach(() => {
  if (ORIGINAL_EDITION === undefined) delete process.env.BINARY_EDITION;
  else process.env.BINARY_EDITION = ORIGINAL_EDITION;
});

// #4093 — the dispatch-side counterpart of the heartbeat's offer gate. The
// predicate itself (agentAcceptsServedEdition) is covered in
// routes/agents/helpers.agentUpdatePolicy.test.ts; these cover the wrapper
// that decides whether a COMMAND may be dispatched.
describe('agentBinaryUpdateDispatchRefusal (#4093)', () => {
  const strandedDevice = {
    agentEdition: null,
    agentVersion: '0.105.1',
    watchdogVersion: '0.105.1',
  };

  beforeEach(() => {
    process.env.BINARY_EDITION = 'hosted';
  });

  it('is inert for every command type that does not download a binary', () => {
    for (const type of ['restart_agent', 'run_script', 'reboot', 'dev_update']) {
      expect(
        agentBinaryUpdateDispatchRefusal({
          commandType: type,
          targetRole: 'watchdog',
          device: strandedDevice,
        }),
      ).toBeNull();
    }
  });

  it('covers exactly the two agent-binary update command types', () => {
    expect([...AGENT_BINARY_UPDATE_COMMAND_TYPES].sort()).toEqual([
      'update_agent',
      'update_watchdog',
    ]);
  });

  it('refuses a stranded self-host build on a hosted control plane', () => {
    const reason = agentBinaryUpdateDispatchRefusal({
      commandType: 'update_agent',
      targetRole: 'watchdog',
      device: strandedDevice,
    });
    expect(reason).toMatch(/withheld/i);
    // The reason must name the observed facts the operator needs, not just
    // "refused" — this string is what lands in the AI tool's per-device error.
    expect(reason).toContain('version=0.105.1');
    expect(reason).toContain('edition=none');
  });

  it('allows a build that reports its edition', () => {
    expect(
      agentBinaryUpdateDispatchRefusal({
        commandType: 'update_agent',
        targetRole: 'watchdog',
        device: { agentEdition: 'self-host', agentVersion: '0.108.0', watchdogVersion: '0.108.0' },
      }),
    ).toBeNull();
  });

  it('reads the version band off the WATCHDOG, the binary that downloads', () => {
    // Main agent inside the check band, watchdog below it → allowed.
    expect(
      agentBinaryUpdateDispatchRefusal({
        commandType: 'update_agent',
        targetRole: 'watchdog',
        device: { agentEdition: null, agentVersion: '0.106.0', watchdogVersion: '0.104.0' },
      }),
    ).toBeNull();
    // The reverse → refused.
    expect(
      agentBinaryUpdateDispatchRefusal({
        commandType: 'update_agent',
        targetRole: 'watchdog',
        device: { agentEdition: null, agentVersion: '0.104.0', watchdogVersion: '0.106.0' },
      }),
    ).toMatch(/withheld/i);
  });

  it('falls back to the agent version only when no watchdog version was ever reported', () => {
    expect(
      agentBinaryUpdateDispatchRefusal({
        commandType: 'update_agent',
        targetRole: 'watchdog',
        device: { agentEdition: null, agentVersion: '0.104.0', watchdogVersion: null },
      }),
    ).toBeNull();
    expect(
      agentBinaryUpdateDispatchRefusal({
        commandType: 'update_agent',
        targetRole: 'watchdog',
        device: { agentEdition: null, agentVersion: '0.105.1', watchdogVersion: null },
      }),
    ).toMatch(/withheld/i);
  });

  it('refuses a dispatch that does not target the watchdog', () => {
    expect(
      agentBinaryUpdateDispatchRefusal({
        commandType: 'update_agent',
        targetRole: 'agent',
        device: { agentEdition: 'hosted', agentVersion: '0.108.0', watchdogVersion: '0.108.0' },
      }),
    ).toMatch(/targetRole 'watchdog'/);
  });

  it('refuses a self-host artifact aimed at a hosted-edition build', () => {
    process.env.BINARY_EDITION = 'self-host';
    expect(
      agentBinaryUpdateDispatchRefusal({
        commandType: 'update_watchdog',
        targetRole: 'watchdog',
        device: { agentEdition: 'hosted', agentVersion: '0.108.0', watchdogVersion: '0.108.0' },
      }),
    ).toMatch(/withheld/i);
    // …and still allows the same server's own edition.
    expect(
      agentBinaryUpdateDispatchRefusal({
        commandType: 'update_watchdog',
        targetRole: 'watchdog',
        device: { agentEdition: 'self-host', agentVersion: '0.108.0', watchdogVersion: '0.108.0' },
      }),
    ).toBeNull();
  });

  // #4297 — the watchdog's OWN reported edition (devices.watchdog_edition)
  // decides; the main agent's edition is only the fallback for a watchdog that
  // has not reported one for its installed build.
  it("prefers the watchdog's own reported edition over the main-agent proxy", () => {
    // Main agent silent inside the check band (proxy alone would refuse), but
    // the watchdog — the binary that downloads — reported its edition.
    expect(
      agentBinaryUpdateDispatchRefusal({
        commandType: 'update_agent',
        targetRole: 'watchdog',
        device: {
          agentEdition: null,
          agentVersion: '0.105.1',
          watchdogVersion: '0.108.0',
          watchdogEdition: 'self-host',
        },
      }),
    ).toBeNull();

    // Self-host server: the main agent reports self-host (proxy alone would
    // allow), but the watchdog reports hosted, and hosted builds hard-refuse
    // self-host artifacts.
    process.env.BINARY_EDITION = 'self-host';
    const reason = agentBinaryUpdateDispatchRefusal({
      commandType: 'update_watchdog',
      targetRole: 'watchdog',
      device: {
        agentEdition: 'self-host',
        agentVersion: '0.108.0',
        watchdogVersion: '0.108.0',
        watchdogEdition: 'hosted',
      },
    });
    expect(reason).toMatch(/withheld/i);
    expect(reason).toContain('edition=hosted');
  });

  it('falls back to the main-agent edition when the watchdog has not reported one', () => {
    process.env.BINARY_EDITION = 'self-host';
    expect(
      agentBinaryUpdateDispatchRefusal({
        commandType: 'update_watchdog',
        targetRole: 'watchdog',
        device: {
          agentEdition: 'hosted',
          agentVersion: '0.108.0',
          watchdogVersion: '0.108.0',
          watchdogEdition: null,
        },
      }),
    ).toMatch(/withheld/i);
  });

  it('agrees with the raw predicate on the fail-closed unparseable case', () => {
    expect(agentAcceptsServedEdition({ reportedEdition: null, agentVersion: 'dev-abc' })).toBe(false);
    expect(
      agentBinaryUpdateDispatchRefusal({
        commandType: 'update_agent',
        targetRole: 'watchdog',
        device: { agentEdition: null, agentVersion: 'dev-abc', watchdogVersion: 'dev-abc' },
      }),
    ).toMatch(/withheld/i);
  });
});

describe('effectiveWatchdogEdition (#4297)', () => {
  it("returns the watchdog's own reported edition when it has one", () => {
    expect(effectiveWatchdogEdition({ watchdogEdition: 'hosted', agentEdition: 'self-host' })).toBe('hosted');
    expect(effectiveWatchdogEdition({ watchdogEdition: 'self-host', agentEdition: null })).toBe('self-host');
  });

  it('falls back to the main-agent edition when the watchdog has not reported', () => {
    expect(effectiveWatchdogEdition({ watchdogEdition: null, agentEdition: 'self-host' })).toBe('self-host');
    expect(effectiveWatchdogEdition({ agentEdition: 'hosted' })).toBe('hosted');
  });

  it('is null when neither binary has reported', () => {
    expect(effectiveWatchdogEdition({ watchdogEdition: null, agentEdition: null })).toBeNull();
    expect(effectiveWatchdogEdition({})).toBeNull();
  });
});

// ============================================================
// Dispatch-site registry (#4093)
// ============================================================
//
// The gate above only helps if every dispatcher goes through it. Two runtime
// guards already exist — `executeCommand` evaluates the gate and `queueCommand`
// refuses these types outright — but a hand-rolled `db.insert(deviceCommands)`
// would evade both. Any such file has to NAME the command type, so this scan
// pins the set of files allowed to mention one.
//
// This is deliberately a static contract, not a code-review convention: the
// same class of "new call site forgot the registration" bug has shipped
// repeatedly in this repo and review has never been what caught it.
describe('agent-binary update command types are only named at known sites (#4093)', () => {
  // apps/api — the server (src/) and the operator scripts, which insert
  // device_commands rows of their own (scripts/recover-stuck-agents.ts) — plus
  // ee/, whose built-in extensions compile into the same API image and could
  // grow a dispatch path of their own.
  //
  // LIMITATION, so a future reader does not over-trust this: it matches the
  // literal command-type strings. A dispatcher that reached them indirectly
  // (e.g. spreading AGENT_BINARY_UPDATE_COMMAND_TYPES) would slip past. The
  // runtime guards are the real enforcement — executeCommand evaluates the
  // gate and queueCommand refuses these types; this scan exists to catch the
  // remaining hole, a hand-rolled db.insert(deviceCommands).
  const REPO_ROOT = join(__dirname, '..', '..', '..', '..');
  const API_ROOT = join(__dirname, '..', '..');
  const SCAN_ROOTS = [
    join(API_ROOT, 'src'),
    join(API_ROOT, 'scripts'),
    join(REPO_ROOT, 'ee'),
  ].filter((dir) => existsSync(dir));

  // Every file that may mention 'update_agent' / 'update_watchdog'.
  // Adding a file here means: you are dispatching an agent-binary update, so
  // route it through executeCommand(..., { targetRole: 'watchdog' }) — that is
  // the only path that applies agentBinaryUpdateDispatchRefusal.
  const ALLOWED = new Set([
    'apps/api/src/services/agentEditionCompat.ts', // the gate itself
    'apps/api/src/services/aiToolsAgentMgmt.ts', // trigger_agent_upgrade — the one dispatcher
    'apps/api/src/services/partnerTrust.ts', // partner trust probation allowlist classifies these as lifecycle; it never dispatches them
    // #5128: the fail-closed offline-policy registry must classify EVERY
    // command type or it throws at dispatch. Classification only — the file
    // holds two string lists and never inserts a device_commands row or calls
    // a dispatcher. Both types are pinned to the `live` class there, which is
    // the class that refuses to queue for an offline device.
    'apps/api/src/services/commandOfflinePolicy.ts',
    // #8167 W03: `update_agent` here is the normalized EDR VENDOR action key
    // (@breeze/shared EDR_ENDPOINT_ACTIONS) — a request to the EDR console to
    // update ITS agent. Neither file builds a Breeze device command; the only
    // EDR send path is adapter.performAction.
    'apps/api/src/services/edrProviders/types.ts',
    'apps/api/src/services/edrProviders/actions.ts',
    // #10091 (network-isolation W1c): claim-time revalidation only READS queued
    // update/update_agent rows to refuse a below-floor agent target while an
    // isolation episode is unresolved. It never builds or dispatches one.
    'apps/api/src/services/commandClaimEligibility.ts',
    // #10919: the same claim-time check, moved here. Only inspects queued update rows for the
    // isolation upgrade floor; never builds, inserts or dispatches a command.
    'apps/api/src/services/networkIsolation/upgradeFloor.ts',
    // #12169: the minimum-OS gate only READS an update / update_agent /
    // update_watchdog row's type and payload to refuse a build above the
    // device's macOS floor, at dispatch (commandQueue) and claim time
    // (commandClaimEligibility). It never builds, inserts or dispatches one.
    'apps/api/src/services/agentOsFloorCommands.ts',
    // #14621: the reconcile policy registry lists every command type to
    // classify it (these are `leave`). It never builds or dispatches one.
    'apps/api/src/services/commandReconcilePolicy.ts',
  ]);

  function walk(dir: string, out: string[] = []): string[] {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === '__tests__') continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full, out);
      else if (entry.endsWith('.ts') && !entry.includes('.test.')) out.push(full);
    }
    return out;
  }

  // Generous timeout: this reads every .ts file under apps/api, which is a
  // couple of thousand synchronous reads and can exceed the 5s default when
  // the suite runs alongside others.
  it('only the gate and the known dispatcher name update_agent / update_watchdog', () => {
    const files = SCAN_ROOTS.flatMap((root) => walk(root));
    const offenders = files
      .filter((file) => /\bupdate_(agent|watchdog)\b/.test(readFileSync(file, 'utf8')))
      .map((file) => file.slice(REPO_ROOT.length + 1))
      .filter((rel) => !ALLOWED.has(rel))
      .sort();

    // Guard the guard: an empty scan would make this vacuously green.
    expect(files.length).toBeGreaterThan(100);

    expect(
      offenders,
      'A new file names an agent-binary update command type. Dispatch it through ' +
        "executeCommand(deviceId, type, payload, { targetRole: 'watchdog' }) so the " +
        'artifact-edition gate (#4093/#4072) applies, then add the file to ALLOWED here. ' +
        'A raw db.insert(deviceCommands) bypasses the gate and can strand devices.',
    ).toEqual([]);
  }, 60_000);
});
