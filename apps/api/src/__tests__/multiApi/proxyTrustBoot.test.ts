/**
 * The trusted-proxy list with several API processes (#13656 W5b), against the
 * real stack: the list each running process booted with is the address its
 * proxy really has, and a process whose list is wrong or missing refuses to
 * start instead of warning.
 *
 * The refusal cases start one-off containers of the stack's own image, with the
 * environment of the running `api-2`, on the stack's network. Their database
 * and Redis addresses point nowhere, so even a process that boots touches no
 * shared state. Each case differs from its control only in the variables it names.
 */
import { execFileSync, spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { docker } from './stack';

const API_2_CONTAINER_NAME = 'breeze-multi-api-2';
const PROXY_CONTAINER = 'breeze-multi-api-caddy';
/** Refusal happens in config validation, before any connection: seconds, not a boot. */
const REFUSAL_WINDOW_MS = 40_000;
/** A control must pass config validation; the window it is watched for. */
const CONTROL_WINDOW_MS = 12_000;

interface Inspected {
  Config: { Image: string; Env: string[] };
  NetworkSettings: { Networks: Record<string, { IPAddress: string }> };
}

function inspect(container: string): Inspected {
  return (JSON.parse(docker('inspect', container)) as Inspected[])[0]!;
}

function envOf(container: string): Record<string, string> {
  return Object.fromEntries(inspect(container).Config.Env.map((line) => {
    const at = line.indexOf('=');
    return [line.slice(0, at), line.slice(at + 1)] as const;
  }));
}

/** The proxy's address on the stack's network, as the API processes see it. */
function proxyAddress(): string {
  const networks = Object.values(inspect(PROXY_CONTAINER).NetworkSettings.Networks);
  const address = networks[0]?.IPAddress;
  if (!address) throw new Error(`${PROXY_CONTAINER} has no address on the stack's network`);
  return address;
}

interface Outcome { exitCode: number | null; log: string; stoppedByTest: boolean }

/**
 * Runs one process of the stack's image with `overrides` on its environment
 * (`null` removes a variable). Resolves when it exits, or when `windowMs` has
 * passed and the test stops it.
 */
async function runOneOff(
  overrides: Record<string, string | null>,
  windowMs: number,
  networkOverride?: string,
): Promise<Outcome> {
  const source = inspect(API_2_CONTAINER_NAME);
  const network = networkOverride ?? Object.keys(source.NetworkSettings.Networks)[0]!;
  const env: Record<string, string> = {
    ...envOf(API_2_CONTAINER_NAME),
    // Nothing a one-off starts may reach the stack's database or Redis.
    DATABASE_URL: 'postgresql://breeze:none@127.0.0.1:1/breeze',
    DATABASE_URL_APP: 'postgresql://breeze_app:none@127.0.0.1:1/breeze',
    REDIS_URL: 'redis://127.0.0.1:1',
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) delete env[key]; else env[key] = value;
  }
  const name = `breeze-multi-api-proxytrust-${process.pid}-${Date.now()}`;
  const args = ['run', '--rm', '--name', name, '--network', network];
  for (const [key, value] of Object.entries(env)) args.push('-e', `${key}=${value}`);
  args.push(source.Config.Image);

  return new Promise<Outcome>((resolve) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    let stoppedByTest = false;
    child.stdout.on('data', (chunk: Buffer) => { log += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { log += chunk.toString(); });
    const timer = setTimeout(() => {
      stoppedByTest = true;
      try { docker('stop', '-t', '2', name); } catch { /* already gone */ }
    }, windowMs);
    child.on('close', (exitCode) => { clearTimeout(timer); resolve({ exitCode, log, stoppedByTest }); });
  });
}

describe('the trusted-proxy list with two real API processes (#13656 W5b)', () => {
  it('each running process booted with the address its proxy really has', () => {
    const pin = `${proxyAddress()}/32`;
    for (const container of ['breeze-multi-api-1', API_2_CONTAINER_NAME]) {
      expect(envOf(container).TRUSTED_PROXY_CIDRS, container).toBe(pin);
      // The whole log, boot included: it is long, and the warning would be at its start.
      const log = execFileSync('docker', ['logs', container], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
      expect(log, `${container} warned about its proxy list`).not.toContain('[proxy-trust]');
    }
  });

  it('control: the stack\'s own list gets past the proxy-trust check', async () => {
    const outcome = await runOneOff({}, CONTROL_WINDOW_MS);
    // It ran: a container that never started (image, name clash) has no log or exits 125.
    expect(outcome.exitCode).not.toBe(125);
    expect(outcome.log.length).toBeGreaterThan(0);
    expect(outcome.log).not.toContain('[proxy-trust]');
    // It got past configuration: it was still starting (or failed on the database that is not there), not refused.
    expect(outcome.log).not.toContain('CONFIGURATION VALIDATION FAILED');
  }, REFUSAL_WINDOW_MS + 30_000);

  it('a list that names an address on no attached network refuses to start', async () => {
    const outcome = await runOneOff({ TRUSTED_PROXY_CIDRS: '198.51.100.7/32' }, REFUSAL_WINDOW_MS);
    expect(outcome.stoppedByTest, `still running after ${REFUSAL_WINDOW_MS} ms:\n${outcome.log}`).toBe(false);
    expect(outcome.exitCode).not.toBe(0);
    expect(outcome.log).toContain('[proxy-trust]');
    expect(outcome.log).toContain('198.51.100.7/32');
    expect(outcome.log).toContain('refuses to start');
  }, REFUSAL_WINDOW_MS + 30_000);

  it('no list at all is refused by production configuration validation, before the proxy-trust check', async () => {
    const outcome = await runOneOff({ TRUSTED_PROXY_CIDRS: null }, REFUSAL_WINDOW_MS);
    expect(outcome.stoppedByTest, `still running after ${REFUSAL_WINDOW_MS} ms:\n${outcome.log}`).toBe(false);
    expect(outcome.exitCode).not.toBe(0);
    // In production the schema refuses first; it is not the proxy-trust check under test.
    expect(outcome.log).toContain('non-empty CIDR list');
    expect(outcome.log).not.toContain('[proxy-trust]');
  }, REFUSAL_WINDOW_MS + 30_000);

  it('no list at all, past the production schema, is refused by the proxy-trust check', async () => {
    const outcome = await runOneOff({ TRUSTED_PROXY_CIDRS: null, NODE_ENV: 'development' }, REFUSAL_WINDOW_MS);
    expect(outcome.stoppedByTest, `still running after ${REFUSAL_WINDOW_MS} ms:\n${outcome.log}`).toBe(false);
    expect(outcome.exitCode).not.toBe(0);
    expect(outcome.log).toContain('[proxy-trust] TRUSTED_PROXY_CIDRS is missing');
  }, REFUSAL_WINDOW_MS + 30_000);

  it('a pin that cannot be checked because no network is attached refuses to start', async () => {
    const outcome = await runOneOff({}, REFUSAL_WINDOW_MS, 'none');
    expect(outcome.stoppedByTest, `still running after ${REFUSAL_WINDOW_MS} ms:\n${outcome.log}`).toBe(false);
    expect(outcome.exitCode).not.toBe(0);
    expect(outcome.log).toContain('[proxy-trust]');
    expect(outcome.log).toContain('no attached subnets');
    expect(outcome.log).toContain('TRUST_PROXY_HEADERS=false');
  }, REFUSAL_WINDOW_MS + 30_000);

  it('with no slots the same stale list is only a warning: the process still starts', async () => {
    const outcome = await runOneOff({
      TRUSTED_PROXY_CIDRS: '198.51.100.7/32',
      BREEZE_API_SLOTS: null,
      BREEZE_AI_SLOT: null,
      BREEZE_INSTANCE_SLOT: null,
      BREEZE_ROLE: 'all',
    }, CONTROL_WINDOW_MS);
    expect(outcome.log).toContain('[proxy-trust]');
    expect(outcome.log).not.toContain('refuses to start');
    expect(outcome.log).not.toContain('CONFIGURATION VALIDATION FAILED');
  }, REFUSAL_WINDOW_MS + 30_000);
});
