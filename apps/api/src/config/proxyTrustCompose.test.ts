import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load, YAML11_SCHEMA } from 'js-yaml';
import { describe, expect, it } from 'vitest';

// apps/api/src/config -> repo root is 4 levels up.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const COMPOSE_PATH = path.join(REPO_ROOT, 'docker-compose.yml');
const ENV_EXAMPLE_PATH = path.join(REPO_ROOT, '.env.example');
const PROD_COMPOSE_PATH = path.join(REPO_ROOT, 'deploy', 'docker-compose.prod.yml');
const CADDYFILE_PROD_PATH = path.join(REPO_ROOT, 'docker', 'Caddyfile.prod');

interface ComposeNetworkAttachment {
  ipv4_address?: string;
}

interface ComposeService {
  environment?: Record<string, string> | string[];
  networks?: string[] | Record<string, ComposeNetworkAttachment | null>;
}

interface ComposeNetworkDefinition {
  ipam?: { config?: Array<{ subnet?: string }> };
}

interface ComposeFile {
  services: Record<string, ComposeService>;
  networks: Record<string, ComposeNetworkDefinition>;
}

function loadCompose(composePath: string = COMPOSE_PATH): ComposeFile {
  const raw = readFileSync(composePath, 'utf8');
  // The api/worker services merge a shared `x-api-env` anchor via the YAML
  // merge key (`environment: { <<: *api-env, ... }`, wave 3.5d-b #4086) —
  // js-yaml's default schema does not expand `<<` into the target mapping's
  // keys (it leaves a literal `'<<'` key pointing at the aliased object), so
  // reads via `service.environment[key]` below would silently miss every
  // key that lives only in the shared anchor. YAML11_SCHEMA restores merge-key
  // resolution, matching what `docker compose config` itself does.
  return load(raw, { schema: YAML11_SCHEMA }) as ComposeFile;
}

/**
 * docker-compose `${VAR}` / `${VAR:-default}` interpolation is invisible to
 * js-yaml — it just hands back the literal string. Resolve it the same way
 * Compose would when the shell env var is unset, which is exactly the
 * out-of-the-box `docker compose up` scenario this suite locks down.
 */
function resolveDefault(rawValue: string | undefined): string | undefined {
  if (rawValue === undefined) return undefined;
  let value = rawValue.trim();
  // Collapse innermost-first so nested defaults resolve the way Compose
  // resolves them, e.g. `${TRUSTED_PROXY_CIDRS:-${BREEZE_CADDY_IP:-1.2.3.4}/32}`
  // -> `1.2.3.4/32`. The inner pattern excludes `${}` so it can only match a
  // fallback that has no further interpolation left inside it.
  // Both `:-` (unset or empty) and `-` (unset only) fall back when unset.
  const innermostWithDefault = /\$\{[A-Za-z0-9_]+:?-([^${}]*)\}/;
  while (innermostWithDefault.test(value)) {
    value = value.replace(innermostWithDefault, (_match, fallback: string) => fallback);
  }
  if (/^\$\{[A-Za-z0-9_]+\}$/.test(value)) return undefined; // no fallback -> unset
  return value; // plain literal, or a fully-resolved default
}

function getServiceEnv(service: ComposeService | undefined, key: string): string | undefined {
  const env = service?.environment;
  if (!env) return undefined;
  if (Array.isArray(env)) {
    const entry = env.find((line) => line.startsWith(`${key}=`));
    return entry === undefined ? undefined : entry.slice(key.length + 1);
  }
  return env[key];
}

function getPinnedIpv4(service: ComposeService | undefined): string | undefined {
  const networks = service?.networks;
  if (!networks || Array.isArray(networks)) return undefined;
  // The pin is parameterized (`${BREEZE_CADDY_IP:-...}`) to match
  // deploy/docker-compose.prod.yml, so resolve it to the out-of-the-box value.
  return resolveDefault(networks.breeze?.ipv4_address);
}

/**
 * Pure guard used by both the real-compose assertion below and a synthetic
 * red-path test, so we can prove the check itself actually fails on a bad
 * config rather than just happening to pass today because trust is off.
 */
function assertProxyTrustGuard(
  trustDefault: string | undefined,
  cidrsDefault: string | undefined,
  caddyIp: string | undefined,
): void {
  if (trustDefault !== 'true') return; // trust is opt-in; nothing to enforce
  if (!caddyIp) {
    throw new Error('TRUST_PROXY_HEADERS defaults to true but the caddy service has no pinned ipv4_address');
  }
  if (!cidrsDefault) {
    throw new Error('TRUST_PROXY_HEADERS defaults to true but TRUSTED_PROXY_CIDRS has no default (fails closed at best, spoofable at worst)');
  }
  const expected = `${caddyIp}/32`;
  if (cidrsDefault !== expected) {
    throw new Error(`TRUSTED_PROXY_CIDRS default "${cidrsDefault}" does not match the pinned caddy peer "${expected}"`);
  }
}

describe('bundled Caddy peer pinning + proxy-trust static contract (SR2-16)', () => {
  const compose = loadCompose();
  const caddy = compose.services.caddy;
  const api = compose.services.api;
  const network = compose.networks?.breeze;

  it('pins the caddy service to a static ipv4_address on a network with a declared subnet', () => {
    expect(caddy).toBeDefined();

    const ip = getPinnedIpv4(caddy);
    expect(ip, 'caddy service must declare networks.breeze.ipv4_address').toBeTruthy();
    // Must be a real dotted-quad, not a leftover interpolation expression.
    expect(ip).toMatch(/^\d{1,3}(\.\d{1,3}){3}$/);

    const subnets = (network?.ipam?.config ?? []).map((c) => c.subnet).filter(Boolean);
    expect(subnets.length, 'breeze network must declare an ipam subnet').toBeGreaterThan(0);
  });

  it('trusts proxy headers by default, matching deploy/docker-compose.prod.yml (SR2-16)', () => {
    // The bundled stack knows exactly where its proxy is because it pins the
    // address itself, so the API can derive real client IPs out of the box.
    // Operators fronting the API with their own proxy override
    // TRUSTED_PROXY_CIDRS; a CIDR matching nothing trusts nothing (fails closed).
    const resolved = resolveDefault(getServiceEnv(api, 'TRUST_PROXY_HEADERS'));
    expect(resolved).toBe('true');
  });

  it('resolves nested compose defaults so TRUSTED_PROXY_CIDRS follows BREEZE_CADDY_IP', () => {
    // Guards the resolver this suite depends on: if it silently returned the
    // raw `${...}` string, the pin assertion below would compare garbage.
    expect(resolveDefault('${TRUSTED_PROXY_CIDRS:-${BREEZE_CADDY_IP:-172.31.0.10}/32}')).toBe('172.31.0.10/32');
    expect(resolveDefault('${BREEZE_CADDY_IP:-172.31.0.10}')).toBe('172.31.0.10');
    expect(resolveDefault('${UNSET_WITH_NO_FALLBACK}')).toBeUndefined();
    expect(resolveDefault('${PORTAL_SSR_RELAY_HOSTS-portal}')).toBe('portal');
    expect(resolveDefault('plain-literal')).toBe('plain-literal');
  });

  it('guard-bites on the real compose file: TRUSTED_PROXY_CIDRS must pin to the caddy address', () => {
    const trustDefault = resolveDefault(getServiceEnv(api, 'TRUST_PROXY_HEADERS'));
    const cidrsDefault = resolveDefault(getServiceEnv(api, 'TRUSTED_PROXY_CIDRS'));
    const caddyIp = getPinnedIpv4(caddy);

    expect(() => assertProxyTrustGuard(trustDefault, cidrsDefault, caddyIp)).not.toThrow();
  });

  // #15346: Docker hands out the lowest free address, so a low one can go to another
  // container while Caddy is being replaced, and Caddy then does not start.
  it('.env.example gives new installs a high Caddy address, and trusts exactly that one', () => {
    const active = (key: string) => {
      const lines = readFileSync(ENV_EXAMPLE_PATH, 'utf8').split('\n').filter((line) => line.startsWith(`${key}=`));
      expect(lines, `${key} must be set once in .env.example`).toHaveLength(1);
      return lines[0]!.slice(key.length + 1).trim();
    };
    const ip = active('BREEZE_CADDY_IP');
    const subnet = resolveDefault(network?.ipam?.config?.[0]?.subnet)!;
    expect(subnet).toMatch(/\.0\/24$/);
    expect(ip.slice(0, ip.lastIndexOf('.') + 1)).toBe(subnet.replace(/0\/24$/, ''));
    expect(Number(ip.split('.')[3])).toBeGreaterThanOrEqual(200);
    expect(Number(ip.split('.')[3])).toBeLessThan(255);
    expect(active('TRUSTED_PROXY_CIDRS')).toBe(`${ip}/32`);
  });

  it('guard-bite sanity check: the guard itself fails on a trust-on-but-unpinned config (proves it is not a vacuous no-op)', () => {
    expect(() => assertProxyTrustGuard('true', undefined, '172.31.0.10')).toThrow(/no default/);
    expect(() => assertProxyTrustGuard('true', '10.0.0.1/32', '172.31.0.10')).toThrow(/does not match/);
    expect(() => assertProxyTrustGuard('true', '172.31.0.10/32', undefined)).toThrow(/no pinned ipv4_address/);
    // The one shape that should pass once trust ever defaults on:
    expect(() => assertProxyTrustGuard('true', '172.31.0.10/32', '172.31.0.10')).not.toThrow();
  });

  it('Caddyfile.prod still overwrites client_ip_headers at the edge', () => {
    const caddyfile = readFileSync(CADDYFILE_PROD_PATH, 'utf8');
    expect(caddyfile).toMatch(/client_ip_headers/);
  });

  // The portal relays the end client to the API under x-breeze-ssr-* names on
  // its server-side calls. The API honours them only on the internal service
  // hop, never from the proxy; stripping any client-supplied copy at the edge
  // keeps them from reaching the portal or the API at all.
  it('Caddyfile.prod strips client-supplied portal relay headers before every route', () => {
    const caddyfile = readFileSync(CADDYFILE_PROD_PATH, 'utf8');
    for (const name of SSR_RELAY_HEADER_NAMES) {
      expect(caddyfile).toMatch(new RegExp(`^\\s*request_header -${name}\\s*$`, 'mi'));
    }
  });
});

// The API accepts the portal's relayed client address only from the portal
// itself (PORTAL_SSR_RELAY_HOSTS). The shipped Compose files name the portal's
// service, which the API resolves to the portal container's current address.
describe.each([
  ['docker-compose.yml', COMPOSE_PATH],
  ['deploy/docker-compose.prod.yml', PROD_COMPOSE_PATH],
])('portal relay source in %s', (_name, composePath) => {
  const compose = loadCompose(composePath);

  it('names exactly the portal service in PORTAL_SSR_RELAY_HOSTS for the api', () => {
    expect(compose.services.portal, 'a portal service must exist').toBeDefined();
    const relay = resolveDefault(getServiceEnv(compose.services.api, 'PORTAL_SSR_RELAY_HOSTS'));
    expect(relay).toBe('portal');
  });

  it('does not name a range or a second source in PORTAL_SSR_RELAY_HOSTS', () => {
    const relay = resolveDefault(getServiceEnv(compose.services.api, 'PORTAL_SSR_RELAY_HOSTS')) ?? '';
    expect(relay).not.toMatch(/[/,]/);
  });
});

const SSR_RELAY_HEADER_NAMES = [
  'X-Breeze-Ssr-Peer',
  'X-Breeze-Ssr-X-Forwarded-For',
  'X-Breeze-Ssr-X-Real-Ip',
  'X-Breeze-Ssr-Cf-Connecting-Ip',
];
