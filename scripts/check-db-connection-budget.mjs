#!/usr/bin/env node
// Postgres connection budget for a compose project (#13656 W5p).
//
//   node scripts/check-db-connection-budget.mjs [--enforce] [options] [compose args...]
//
//   node scripts/check-db-connection-budget.mjs --env-file .env -f docker-compose.yml
//   node scripts/check-db-connection-budget.mjs --env-file deploy/.env \
//     -f deploy/docker-compose.prod.yml --max-connections 200 --enforce
//
// Renders the project with `docker compose <compose args> config --format json`
// (or reads a rendered config with `--config-json <path|->`) and applies the
// budget rule from the API scale-out plan:
//
//   Σ over processes (P + s)  +  overlap  ≤  0.8 × max_connections
//
//   P        DB_POOL_MAX of the service (default 30, the rule in
//            apps/api/src/db/poolSize.ts). A process opens at most P request
//            connections.
//   s        side connections per process: health probe, wedged-backend
//            reclaimer, read-only session recovery, policy predicate pass.
//            --side-connections, default 4. It is a planning allowance, not a
//            measured peak; raise it when a lab run measures more. The
//            audit-admin pool (AUDIT_ADMIN_DATABASE_URL set) adds 2.
//   overlap  (P + s) of the process replaced first during a rolling deploy.
//            `auto` (default): none with one API process (compose stops a
//            container before it starts its replacement); with two or more
//            API processes, the larger of the API and worker overlaps.
//            --overlap none|api|worker|max forces one.
//
// It also checks the EFFECTIVE interactive reserve of every console-serving
// process (BREEZE_ROLE api or all): it fails one whose DB_POOL_MAX is below 10,
// or whose reserve R is below 2, counting an explicit DB_POOL_INTERACTIVE_RESERVE
// the way the API does (apps/api/src/db/poolAdmission.ts: an explicit value
// overrides the default, an out-of-range one falls back to it, and R = 0 also
// removes the pre-auth cap). A worker always runs R = 0 and is not checked.
//
// max_connections comes from the postgres service's `-c max_connections=N`
// (the Postgres default, 100, when it sets none). A project without a postgres
// service (an external database, as in deploy/docker-compose.prod.yml) needs
// --max-connections; the API's breeze_db_connection_budget_ratio metric is the
// runtime check there.
//
// Exit codes: 0 when the budget holds, or when it fails without --enforce
// (warn mode, the default); 1 when it fails with --enforce; 2 on a usage or
// render error.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const POSTGRES_DEFAULT_MAX_CONNECTIONS = 100;
export const DEFAULT_DB_POOL_MAX = 30;
export const DEFAULT_SIDE_CONNECTIONS = 4;
export const AUDIT_ADMIN_SIDE_CONNECTIONS = 2;
/** The budget may use 80 % of max_connections. */
export const BUDGET_NUMERATOR = 4;
export const BUDGET_DENOMINATOR = 5;
/** A console-serving process needs this pool size and reserve (plan, "Sizing rule"). */
export const MIN_CONSOLE_POOL = 10;
export const MIN_CONSOLE_RESERVE = 2;

const OVERLAP_MODES = new Set(['auto', 'none', 'api', 'worker', 'max']);
const CONSOLE_ROLES = new Set(['api', 'all']);

/** Same parse as getDbPoolMax(): an unset, non-numeric or non-positive value means 30. */
export function poolSizeFrom(raw) {
  const value = Number.parseInt(String(raw ?? ''), 10);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_DB_POOL_MAX;
}

// Mirrors of apps/api/src/db/poolAdmission.ts. poolAdmission.test.ts compares
// them with the real functions, so they cannot drift.
export function nestedReserveFor(permits) {
  return permits >= 3 ? 1 : 0;
}
export function interactiveReserveFor(permits) {
  if (permits >= 10) return Math.max(2, Math.round(0.2 * permits));
  if (permits >= 5) return 1;
  return 0;
}

/**
 * The reserve R a process actually runs with, as resolvePoolLaneConfig()
 * resolves it, and its pre-auth cap (null when R = 0: no cap).
 */
export function effectiveInteractiveReserve(pool, reserveRaw, role) {
  if (role === 'worker') return { reserve: 0, preAuthCap: null, explicit: false, warning: null };
  const nested = nestedReserveFor(pool);
  const max = Math.max(0, pool - nested - 1);
  const fallback = Math.min(interactiveReserveFor(pool), max);
  const raw = String(reserveRaw ?? '').trim();
  let reserve = fallback;
  let explicit = false;
  let warning = null;
  if (raw !== '') {
    const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    if (Number.isSafeInteger(value) && value <= max) {
      reserve = value;
      explicit = true;
    } else {
      warning = `DB_POOL_INTERACTIVE_RESERVE="${raw}" is not an integer in [0, ${max}] for DB_POOL_MAX ${pool}; `
        + `the API uses the default ${fallback} and logs a warning`;
    }
  }
  return { reserve, preAuthCap: reserve === 0 ? null : Math.max(1, Math.floor(reserve / 2)), explicit, warning };
}

/**
 * max_connections from a postgres command (list or string). The last setting
 * wins, as in Postgres. No setting means the Postgres default (100); a value
 * that is not a positive integer returns null (unknown).
 */
export function parseMaxConnections(command) {
  const tokens = Array.isArray(command)
    ? command.map(String)
    : String(command ?? '').trim().split(/\s+/).filter(Boolean);
  let found;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    let match;
    if ((token === '-c' || token === '--config') && i + 1 < tokens.length) {
      match = /^max[_-]connections=(.*)$/.exec(tokens[i + 1]);
      if (match) i += 1;
    } else if (token === '-N' && i + 1 < tokens.length) {
      match = [token, tokens[i + 1]];
      i += 1;
    } else {
      match = /^(?:-c|--)max[_-]connections=(.*)$/.exec(token);
    }
    if (match) found = match[1];
  }
  if (found === undefined) return POSTGRES_DEFAULT_MAX_CONNECTIONS;
  return /^\d+$/.test(found.trim()) && Number(found) > 0 ? Number(found) : null;
}

function environmentOf(service) {
  const env = service?.environment;
  if (!env) return {};
  if (Array.isArray(env)) {
    return Object.fromEntries(env.map((entry) => {
      const index = String(entry).indexOf('=');
      return index === -1 ? [entry, ''] : [entry.slice(0, index), entry.slice(index + 1)];
    }));
  }
  return env;
}

/** deploy.replicas, else scale, else 1. NaN when set to something that is not a count. */
function replicasOf(service) {
  const value = service?.deploy?.replicas ?? service?.scale;
  if (value === undefined || value === null) return 1;
  const count = typeof value === 'number' ? value : (/^\s*\d+\s*$/.test(String(value)) ? Number(value) : Number.NaN);
  return Number.isSafeInteger(count) && count >= 0 ? count : Number.NaN;
}

/**
 * The API processes of a rendered compose config (`docker compose config
 * --format json`): every service with BREEZE_ROLE or DB_POOL_MAX in its
 * environment, which is how the shared `x-api-env` anchor marks them.
 * Services of an inactive profile are not in the rendered config.
 */
export function processesFromComposeConfig(config) {
  const services = config?.services ?? {};
  const processes = [];
  for (const [name, service] of Object.entries(services)) {
    const env = environmentOf(service);
    if (!Object.hasOwn(env, 'BREEZE_ROLE') && !Object.hasOwn(env, 'DB_POOL_MAX')) continue;
    // As breezeRole() in apps/api/src/config/env.ts: empty or unknown is `all`.
    const rawRole = String(env.BREEZE_ROLE ?? '').trim().toLowerCase();
    const role = rawRole === 'api' || rawRole === 'worker' ? rawRole : 'all';
    processes.push({
      service: name,
      role,
      pool: poolSizeFrom(env.DB_POOL_MAX),
      replicas: replicasOf(service),
      auditAdmin: String(env.AUDIT_ADMIN_DATABASE_URL ?? '').trim() !== '',
      reserveRaw: String(env.DB_POOL_INTERACTIVE_RESERVE ?? ''),
    });
  }
  const postgres = services.postgres;
  return { processes, maxConnections: postgres ? parseMaxConnections(postgres.command) : null };
}

/** Smallest max_connections whose 80 % holds `connections`. */
function neededFor(connections) {
  return Math.ceil((connections * BUDGET_DENOMINATOR) / BUDGET_NUMERATOR);
}

/**
 * Applies the budget rule and the effective-reserve check.
 * `needed` holds the smallest max_connections for each overlap choice;
 * `required` is the one `overlap` selects.
 */
export function evaluateBudget(processes, {
  maxConnections,
  sideConnections = DEFAULT_SIDE_CONNECTIONS,
  overlap = 'auto',
} = {}) {
  if (!OVERLAP_MODES.has(overlap)) throw new Error(`unknown overlap mode: ${overlap}`);
  if (!Number.isSafeInteger(sideConnections) || sideConnections < 0) {
    throw new Error(`side connections must be a non-negative integer, got ${sideConnections}`);
  }
  const failures = [];
  const warnings = [];
  const rows = [];
  let sum = 0;
  let apiOverlap = 0;
  let workerOverlap = 0;
  let consoleProcesses = 0;

  for (const proc of processes) {
    if (!Number.isSafeInteger(proc.replicas)) {
      failures.push(`${proc.service}: its replica count (deploy.replicas or scale) is not a non-negative integer.`);
      continue;
    }
    const side = sideConnections + (proc.auditAdmin ? AUDIT_ADMIN_SIDE_CONNECTIONS : 0);
    const perProcess = proc.pool + side;
    const consoleServing = CONSOLE_ROLES.has(proc.role);
    sum += perProcess * proc.replicas;
    if (proc.replicas > 0) {
      if (consoleServing) apiOverlap = Math.max(apiOverlap, perProcess);
      else workerOverlap = Math.max(workerOverlap, perProcess);
    }
    const lanes = effectiveInteractiveReserve(proc.pool, proc.reserveRaw, proc.role);
    rows.push({ ...proc, side, perProcess, ...lanes });
    if (!consoleServing) continue;
    consoleProcesses += proc.replicas;
    if (lanes.warning) warnings.push(`${proc.service}: ${lanes.warning}`);
    if (proc.pool < MIN_CONSOLE_POOL) {
      failures.push(
        `${proc.service}: DB_POOL_MAX=${proc.pool} is below ${MIN_CONSOLE_POOL} on a console-serving `
        + `process (BREEZE_ROLE=${proc.role}): reserve ${lanes.reserve}, pre-auth cap `
        + `${lanes.preAuthCap ?? 'none'}. A sign-in and a page load cannot both be admitted under agent load.`,
      );
    } else if (lanes.reserve < MIN_CONSOLE_RESERVE) {
      failures.push(
        `${proc.service}: DB_POOL_INTERACTIVE_RESERVE=${String(proc.reserveRaw).trim()} gives an `
        + `interactive reserve of ${lanes.reserve} (below ${MIN_CONSOLE_RESERVE}) on a console-serving process`
        + `${lanes.reserve === 0 ? ', and 0 also removes the pre-auth cap' : ''}.`,
      );
    }
  }

  // Nothing to check is not a pass: a wrong -f, an inactive profile or a
  // renamed variable would otherwise print PASS for an empty project.
  if (!processes.some((proc) => Number.isSafeInteger(proc.replicas) && proc.replicas > 0)) {
    failures.push('no API or worker process found (no running service sets BREEZE_ROLE or DB_POOL_MAX); check the compose files and profiles.');
  }

  const overlapMode = overlap === 'auto' ? (consoleProcesses >= 2 ? 'max' : 'none') : overlap;
  const overlaps = { none: 0, api: apiOverlap, worker: workerOverlap, max: Math.max(apiOverlap, workerOverlap) };
  const needed = {
    none: neededFor(sum),
    api: neededFor(sum + apiOverlap),
    worker: neededFor(sum + workerOverlap),
    max: neededFor(sum + overlaps.max),
  };
  const required = needed[overlapMode];

  if (maxConnections === null || maxConnections === undefined || !Number.isFinite(maxConnections)) {
    failures.push(
      'max_connections is unknown: the project has no postgres service, or its max_connections is not an integer. '
      + 'Pass --max-connections with the value of your database.',
    );
  } else if (required > maxConnections) {
    failures.push(
      `connection budget exceeded: Σ (P + s) ${sum} + overlap ${overlaps[overlapMode]} (${overlapMode}) needs `
      + `max_connections >= ${required}, but it is ${maxConnections}. Raise POSTGRES_MAX_CONNECTIONS, lower `
      + 'DB_POOL_MAX on some service (never below 10 on a console-serving one), or put a pooler in front of Postgres.',
    );
  }

  return {
    ok: failures.length === 0,
    rows,
    sum,
    overlapMode,
    overlap: overlaps[overlapMode],
    overlaps,
    needed,
    required,
    maxConnections: maxConnections ?? null,
    failures,
    warnings,
  };
}

export function renderComposeConfig(composeArgs, { cwd = process.cwd(), env = process.env } = {}) {
  const output = execFileSync('docker', ['compose', ...composeArgs, 'config', '--format', 'json'], {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(output);
}

function formatReport(result) {
  const lines = [];
  const header = ['service', 'role', 'n', 'P', 's', 'P+s', 'R', 'pre-auth cap'];
  const table = result.rows.map((row) => [
    row.service, row.role, row.replicas, row.pool, row.side, row.perProcess,
    row.reserve, row.preAuthCap ?? '-',
  ].map(String));
  const widths = header.map((h, i) => Math.max(h.length, ...table.map((r) => r[i].length)));
  const fmt = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
  lines.push(fmt(header), ...table.map(fmt), '');
  lines.push(`Σ (P + s): ${result.sum}`);
  lines.push(`overlap: api ${result.overlaps.api}, worker ${result.overlaps.worker}; applied: ${result.overlapMode} (${result.overlap})`);
  lines.push(`max_connections needed: no overlap ${result.needed.none}, API overlap ${result.needed.api}, `
    + `worker overlap ${result.needed.worker}; required ${result.required}`);
  lines.push(`max_connections: ${result.maxConnections ?? 'unknown'}`);
  return lines.join('\n');
}

function parseArgs(argv) {
  const options = { enforce: false, sideConnections: DEFAULT_SIDE_CONNECTIONS, overlap: 'auto', maxConnections: undefined, configJson: undefined, json: false };
  const composeArgs = [];
  const value = (flag, i) => {
    if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`);
    return argv[i + 1];
  };
  const integer = (flag, raw) => {
    if (!/^\d+$/.test(raw)) throw new Error(`${flag} must be a non-negative integer, got "${raw}"`);
    return Number(raw);
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--enforce') options.enforce = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--side-connections') { options.sideConnections = integer(arg, value(arg, i)); i += 1; }
    else if (arg === '--max-connections') { options.maxConnections = integer(arg, value(arg, i)); i += 1; }
    else if (arg === '--overlap') {
      options.overlap = value(arg, i);
      if (!OVERLAP_MODES.has(options.overlap)) throw new Error(`--overlap must be one of ${[...OVERLAP_MODES].join(', ')}`);
      i += 1;
    } else if (arg === '--config-json') { options.configJson = value(arg, i); i += 1; }
    else if (arg === '-h' || arg === '--help') options.help = true;
    else composeArgs.push(arg);
  }
  return { options, composeArgs };
}

const defaultIo = {
  stdout: (text) => process.stdout.write(`${text}\n`),
  stderr: (text) => process.stderr.write(`${text}\n`),
  readConfig: async (path) => (path === '-' ? readFileSync(0, 'utf8') : readFileSync(path, 'utf8')),
  render: renderComposeConfig,
};

export async function main(argv, io = {}) {
  const { stdout, stderr, readConfig, render } = { ...defaultIo, ...io };
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    stderr(`check-db-connection-budget: ${err.message}`);
    return 2;
  }
  const { options, composeArgs } = parsed;
  if (options.help) {
    stdout('usage: check-db-connection-budget.mjs [--enforce] [--side-connections N] [--max-connections N] '
      + '[--overlap auto|none|api|worker|max] [--config-json PATH|-] [--json] [docker compose args...]');
    return 0;
  }
  let config;
  try {
    config = options.configJson !== undefined
      ? JSON.parse(await readConfig(options.configJson))
      : render(composeArgs);
  } catch (err) {
    stderr(`check-db-connection-budget: could not read the compose config: ${err.stderr?.toString().trim() || err.message}`);
    return 2;
  }
  const { processes, maxConnections: detected } = processesFromComposeConfig(config);
  const result = evaluateBudget(processes, {
    maxConnections: options.maxConnections ?? detected,
    sideConnections: options.sideConnections,
    overlap: options.overlap,
  });
  if (options.json) stdout(JSON.stringify(result, null, 2));
  else stdout(formatReport(result));
  for (const warning of result.warnings) stderr(`WARN: ${warning}`);
  if (result.ok) {
    if (!options.json) stdout('PASS: the connection budget holds.');
    return 0;
  }
  const level = options.enforce ? 'FAIL' : 'WARN';
  for (const failure of result.failures) stderr(`${level}: ${failure}`);
  return options.enforce ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
