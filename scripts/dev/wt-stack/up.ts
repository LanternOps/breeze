// scripts/dev/wt-stack/up.ts
// The `wt-stack up` sequence, with its side effects injected so the ordering
// (#6443: WebAuthn pinning needs caddy's published port) is testable.
import type { StackDescriptor } from './descriptor';
import { ORG_USERS } from './orgUsers';

export interface UpDeps {
  writeEnvStack(worktreePath: string): void;
  composeUp(project: string, opts: { rebuild: boolean }): void;
  waitHealthy(project: string, services: string[], timeoutMs: number): void;
  seedDatabase(project: string): void;
  seedOrgUsers(project: string): void;
  publishedPort(project: string, service: string, containerPort: number): number;
  pinWebAuthnForStack(
    worktreePath: string,
    baseUrl: string,
    deps: { recreateApi: () => void; waitApiHealthy: () => void },
  ): boolean;
  recreateService(project: string, service: string): void;
  containerName(project: string, service: string): string;
  writeDescriptor(worktreePath: string, d: StackDescriptor): void;
}

export const HEALTH_SERVICES = ['postgres', 'redis', 'api', 'web', 'portal', 'caddy'];

export function upStack(
  opts: {
    worktreePath: string; project: string; rebuild: boolean; admin: StackDescriptor['admin'];
    /** #8718 — the BREEZE_WT_CADDY_PORT pin, when set. */
    pinnedCaddyPort?: number | null;
    /** #13687 — also seed the organization-scope sign-ins. */
    orgUsers?: boolean;
  },
  deps: UpDeps,
): StackDescriptor {
  const { worktreePath, project } = opts;
  deps.writeEnvStack(worktreePath);
  deps.composeUp(project, { rebuild: opts.rebuild });
  deps.waitHealthy(project, HEALTH_SERVICES, 5 * 60_000);
  deps.seedDatabase(project);
  if (opts.orgUsers) deps.seedOrgUsers(project);
  const caddyPort = deps.publishedPort(project, 'caddy', 80);
  const pinned = opts.pinnedCaddyPort ?? null;
  if (pinned !== null && pinned !== caddyPort) {
    throw new Error(`BREEZE_WT_CADDY_PORT=${pinned} was requested but caddy published port ${caddyPort}. Is the compose override missing the pin? (The stack is up; .breeze-stack.json was not refreshed.)`);
  }
  const baseUrl = `http://localhost:${caddyPort}`;
  // #6443 — the passkey origin/RP ID are only knowable once caddy's random
  // port is published; pin them and recreate api so it re-reads the env files.
  deps.pinWebAuthnForStack(worktreePath, baseUrl, {
    recreateApi: () => deps.recreateService(project, 'api'),
    waitApiHealthy: () => deps.waitHealthy(project, ['api'], 5 * 60_000),
  });
  const descriptor: StackDescriptor = {
    project,
    baseUrl,
    apiUrl: `${baseUrl}/api`,
    portalUrl: `${baseUrl}/portal`,
    webPort: caddyPort,
    caddyPortPinned: pinned !== null,
    pgContainer: deps.containerName(project, 'postgres'),
    redisContainer: deps.containerName(project, 'redis'),
    admin: opts.admin,
    ...(opts.orgUsers ? { orgUsers: ORG_USERS } : {}),
  };
  deps.writeDescriptor(worktreePath, descriptor);
  return descriptor;
}
