import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #13359: the server-generated Linux installer must replace the agent binary
// without ever leaving the host with no running agent. These tests run the
// REAL generated script with bash against a temporary prefix: the script's
// absolute install paths are rewritten to point inside a temp dir, a local
// HTTP server stands in for the Breeze API, and PATH shims stand in for
// systemctl, id, uname and the group tools. Nothing outside the temp dir is
// written, and the test refuses to run if the rewrite missed a system path.

vi.mock('../../services/installerBuilder', () => ({
  fetchVerifiedMacosPkg: vi.fn(),
  fetchVerifiedHelperInstaller: vi.fn(),
}));

vi.mock('../../services/s3Storage', () => ({
  isS3Configured: vi.fn(() => false),
  getPresignedUrl: vi.fn(),
  getObjectStream: vi.fn(),
  isS3NotFound: () => false,
}));

vi.mock('../../services/binarySource', () => ({
  getBinarySource: vi.fn(() => 'local'),
  getGithubReleaseVersion: vi.fn(() => 'latest'),
  getGithubAgentUrl: vi.fn(),
  getGithubAgentPkgUrl: vi.fn(),
  getGithubHelperUrl: vi.fn(),
  getGithubUserHelperUrl: vi.fn(),
  getGithubWatchdogUrl: vi.fn(),
  getGithubBackupUrl: vi.fn(),
  getGithubRecoveryIsoUrl: vi.fn(),
  HELPER_FILENAMES: {
    linux: 'breeze-desktop-helper-linux-amd64',
    darwin: 'breeze-desktop-helper-darwin',
    windows: 'breeze-desktop-helper-windows.exe',
  },
}));

vi.mock('../../services', () => ({
  getRedis: vi.fn(() => ({})),
}));

vi.mock('../../services/rate-limit', () => ({
  rateLimiter: vi.fn(async () => ({ allowed: true, remaining: 19, resetAt: new Date() })),
}));

vi.mock('../../services/promotedAgentVersion', () => ({
  getPromotedComponentVersion: vi.fn(async () => null),
  getRegisteredComponentVersion: vi.fn(async () => null),
}));

import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { downloadRoutes } from './download';

const OLD_AGENT = '#!/bin/sh\n# OLD-AGENT\nexit 0\n';
const NEW_AGENT = [
  '#!/bin/sh',
  '# NEW-AGENT',
  'case "$1" in',
  '  version) echo "Breeze Agent v0.200.0" ;;',
  '  enroll) echo "enroll" >> "$FIXTURE_CALLS"; exit "${FIXTURE_ENROLL_RC:-0}" ;;',
  'esac',
  'exit 0',
  '',
].join('\n');
const OLD_BACKUP = '#!/bin/sh\n# OLD-BACKUP\n';
const NEW_BACKUP = '#!/bin/sh\n# NEW-BACKUP\n';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

// Absolute paths the Linux branch writes to. Each must be present in the
// generated script so the rewrite below is known to have taken effect.
const SYSTEM_PATHS = ['/usr/local/bin', '/etc/systemd/system', '/etc/breeze', '/var/lib/breeze'] as const;

function linuxSection(script: string): string {
  const start = script.indexOf('# ----- Linux: download binary directly -----');
  expect(start).toBeGreaterThan(-1);
  return script.slice(start);
}

interface RunResult {
  code: number;
  output: string;
  calls: string[];
}

describe('install.sh (Linux) replaces the agent binary without stranding the host (#13359)', () => {
  let tmp: string;
  let prefix: string;
  let installDir: string;
  let shimDir: string;
  let callsFile: string;
  let scratchTmp: string;
  let scriptFile: string;
  let server: Server;
  let port: number;
  let failAgentDownload: boolean;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'breeze-install-linux-'));
    prefix = join(tmp, 'root');
    installDir = join(prefix, 'usr/local/bin');
    shimDir = join(tmp, 'shims');
    callsFile = join(tmp, 'calls');
    scratchTmp = join(tmp, 'tmp');
    mkdirSync(scratchTmp);
    for (const p of SYSTEM_PATHS) mkdirSync(join(prefix, p), { recursive: true });
    mkdirSync(shimDir);
    writeFileSync(callsFile, '');
    failAgentDownload = false;

    // Rewrite the script's absolute paths into the temp prefix.
    const res = await downloadRoutes.request('/install.sh');
    expect(res.status).toBe(200);
    let script = await res.text();
    for (const p of SYSTEM_PATHS) {
      expect(script, `generated script references ${p}`).toContain(p);
      script = script.split(p).join(join(prefix, p));
    }
    // Safety: after the rewrite, nothing in the Linux branch may still point
    // at a real system location.
    const linux = linuxSection(script).split(prefix).join('<PREFIX>');
    const unprefixed = /(^|[^>\w])\/(etc|var|usr)\//;
    const stray = linux.split('\n').filter((l) => !l.trim().startsWith('#') && unprefixed.test(l));
    expect(stray, 'unrewritten system path in the Linux branch').toEqual([]);
    scriptFile = join(tmp, 'install.sh');
    writeFileSync(scriptFile, script);

    const shims: Record<string, string> = {
      id: 'echo 0',
      uname: '[ "$1" = "-s" ] && echo Linux || echo x86_64',
      groupadd: 'exit 0',
      getent: 'exit 0',
      restorecon: 'exit 0',
      // Logs each call with the bytes of the installed agent at that moment,
      // so tests can assert what was on disk when the service was touched.
      systemctl: [
        'bin="$(sed -n 2p "$FIXTURE_BIN" 2>/dev/null || echo MISSING)"',
        'printf "systemctl %s | %s\\n" "$*" "$bin" >> "$FIXTURE_CALLS"',
        'case "$1" in',
        '  is-active) exit "${FIXTURE_ACTIVE_RC:-3}" ;;',
        '  restart|start) exit "${FIXTURE_START_RC:-0}" ;;',
        'esac',
        'exit 0',
      ].join('\n'),
    };
    // Optional failure injection for cp/mv (simulating a full disk or a
    // failed rename); otherwise they defer to the real tools.
    const realCp = execFileSync('bash', ['-c', 'command -v cp']).toString().trim();
    const realMv = execFileSync('bash', ['-c', 'command -v mv']).toString().trim();
    shims.cp = [
      'if [ -n "${FIXTURE_FAIL_CP:-}" ]; then echo "cp: No space left on device" >&2; exit 1; fi',
      // A copy that "succeeds" but is short/corrupt (silent truncation).
      `if [ -n "\${FIXTURE_CORRUPT_CP:-}" ]; then ${realCp} "$@" || exit 1; for last in "$@"; do :; done; printf 'x' >> "$last"; exit 0; fi`,
      `exec ${realCp} "$@"`,
    ].join('\n');
    shims.mv = [
      'for last in "$@"; do :; done',
      `if [ -n "\${FIXTURE_FAIL_MV_TO:-}" ] && [ "$last" = "$FIXTURE_FAIL_MV_TO" ]; then echo "mv: injected failure" >&2; exit 1; fi`,
      `exec ${realMv} "$@"`,
    ].join('\n');
    for (const [name, body] of Object.entries(shims)) {
      writeFileSync(join(shimDir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }

    server = createServer((req, res) => {
      const url = req.url ?? '';
      if (url.startsWith('/api/v1/agent-versions/latest')) {
        const checksum = url.includes('component=backup') ? sha256(NEW_BACKUP) : sha256(NEW_AGENT);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: '0.200.0', checksum }));
        return;
      }
      if (url === '/api/v1/agents/download/linux/amd64') {
        if (failAgentDownload) {
          res.writeHead(500).end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(NEW_AGENT);
        return;
      }
      if (url === '/api/v1/agents/download/backup/linux/amd64') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(NEW_BACKUP);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tmp, { recursive: true, force: true });
  });

  const agentPath = () => join(installDir, 'breeze-agent');
  const backupPath = () => join(installDir, 'breeze-backup');

  function seedExistingInstall(): void {
    writeFileSync(agentPath(), OLD_AGENT, { mode: 0o755 });
    writeFileSync(backupPath(), OLD_BACKUP, { mode: 0o755 });
  }

  function run(env: Record<string, string> = {}): Promise<RunResult> {
    return new Promise((resolve) => {
      execFile(
        'bash',
        [scriptFile, '--server', `http://127.0.0.1:${port}`, '--token', 'tok'],
        {
          env: {
            ...process.env,
            PATH: `${shimDir}:${process.env.PATH}`,
            no_proxy: '*',
            NO_PROXY: '*',
            FIXTURE_CALLS: callsFile,
            FIXTURE_BIN: agentPath(),
            // The script's own downloads land here, so leaks are visible.
            TMPDIR: scratchTmp,
            ...env,
          },
          timeout: 60_000,
        },
        (err, stdout, stderr) => {
          const code = err && typeof err.code === 'number' ? err.code : err ? 1 : 0;
          const calls = readFileSync(callsFile, 'utf8').split('\n').filter(Boolean);
          resolve({ code, output: `${stdout}${stderr}`, calls });
        },
      );
    });
  }

  // Leftover staged copies would be hidden dotfiles beside the targets.
  const strayFiles = () => readdirSync(installDir).filter((f) => f !== 'breeze-agent' && f !== 'breeze-backup');
  const serviceCalls = (calls: string[], verb: string) =>
    calls.filter((c) => c.startsWith(`systemctl ${verb} breeze-agent `));

  it('upgrades a running agent: never stops it, renames the new binary in, then restarts once', async () => {
    seedExistingInstall();
    const r = await run({ FIXTURE_ACTIVE_RC: '0' });

    expect(r.code, r.output).toBe(0);
    expect(readFileSync(agentPath(), 'utf8')).toBe(NEW_AGENT);
    expect(statSync(agentPath()).mode & 0o777).toBe(0o755);
    expect(readFileSync(backupPath(), 'utf8')).toBe(NEW_BACKUP);
    expect(strayFiles()).toEqual([]);
    // Every download and metadata temp file is cleaned up on success.
    expect(readdirSync(scratchTmp)).toEqual([]);

    expect(serviceCalls(r.calls, 'stop')).toEqual([]);
    expect(serviceCalls(r.calls, 'start')).toEqual([]);
    const restarts = serviceCalls(r.calls, 'restart');
    expect(restarts).toHaveLength(1);
    // The new binary was already in place when the service was restarted.
    expect(restarts[0]).toContain('# NEW-AGENT');
    // And the restart is the last thing done to the agent service.
    const agentCalls = r.calls.filter((c) => /^systemctl \S+ breeze-agent /.test(c));
    expect(agentCalls[agentCalls.length - 1]).toBe(restarts[0]);
    // The rewritten unit is loaded before the restart that uses it.
    const reloadAt = r.calls.findIndex((c) => c.startsWith('systemctl daemon-reload'));
    expect(reloadAt).toBeGreaterThan(-1);
    expect(reloadAt).toBeLessThan(r.calls.indexOf(restarts[0]!));
  });

  it('starts a fresh install with the same single restart', async () => {
    const r = await run();

    expect(r.code, r.output).toBe(0);
    expect(readFileSync(agentPath(), 'utf8')).toBe(NEW_AGENT);
    expect(serviceCalls(r.calls, 'restart')).toHaveLength(1);
    expect(strayFiles()).toEqual([]);
    expect(existsSync(join(prefix, 'etc/systemd/system/breeze-agent.service'))).toBe(true);
  });

  it('changes nothing when the download fails', async () => {
    seedExistingInstall();
    failAgentDownload = true;
    const r = await run({ FIXTURE_ACTIVE_RC: '0' });

    expect(r.code).not.toBe(0);
    expect(r.output).toContain('Failed to download agent binary');
    expect(readFileSync(agentPath(), 'utf8')).toBe(OLD_AGENT);
    expect(serviceCalls(r.calls, 'stop')).toEqual([]);
    expect(serviceCalls(r.calls, 'restart')).toEqual([]);
    expect(strayFiles()).toEqual([]);
    expect(readdirSync(scratchTmp)).toEqual([]);
  });

  it('changes nothing when the staged copy does not match the checksum (silent truncation)', async () => {
    seedExistingInstall();
    const r = await run({ FIXTURE_ACTIVE_RC: '0', FIXTURE_CORRUPT_CP: '1' });

    expect(r.code).not.toBe(0);
    expect(r.output).toContain('does not match the release checksum');
    expect(r.output).toContain('Nothing was changed');
    expect(readFileSync(agentPath(), 'utf8')).toBe(OLD_AGENT);
    expect(serviceCalls(r.calls, 'stop')).toEqual([]);
    expect(serviceCalls(r.calls, 'restart')).toEqual([]);
    expect(strayFiles()).toEqual([]);
  });

  it('changes nothing and keeps the old agent running when staging the binary fails (disk full)', async () => {
    seedExistingInstall();
    const r = await run({ FIXTURE_ACTIVE_RC: '0', FIXTURE_FAIL_CP: '1' });

    expect(r.code).not.toBe(0);
    expect(r.output).toContain('Nothing was changed');
    expect(readFileSync(agentPath(), 'utf8')).toBe(OLD_AGENT);
    expect(readFileSync(backupPath(), 'utf8')).toBe(OLD_BACKUP);
    expect(serviceCalls(r.calls, 'stop')).toEqual([]);
    expect(serviceCalls(r.calls, 'restart')).toEqual([]);
    expect(r.calls.some((c) => c.startsWith('systemctl daemon-reload'))).toBe(false);
    expect(r.calls).not.toContain('enroll');
    expect(strayFiles()).toEqual([]);
  });

  it('changes nothing and keeps the old agent running when the rename into place fails', async () => {
    seedExistingInstall();
    const r = await run({ FIXTURE_ACTIVE_RC: '0', FIXTURE_FAIL_MV_TO: agentPath() });

    expect(r.code).not.toBe(0);
    expect(r.output).toContain('Nothing was changed');
    expect(readFileSync(agentPath(), 'utf8')).toBe(OLD_AGENT);
    expect(serviceCalls(r.calls, 'stop')).toEqual([]);
    expect(serviceCalls(r.calls, 'restart')).toEqual([]);
    expect(strayFiles()).toEqual([]);
  });

  it('leaves the old agent running (not stopped) when enrollment fails after the rename', async () => {
    seedExistingInstall();
    const r = await run({ FIXTURE_ACTIVE_RC: '0', FIXTURE_ENROLL_RC: '1' });

    expect(r.code).not.toBe(0);
    expect(r.output).toContain('Enrollment failed');
    expect(readFileSync(agentPath(), 'utf8')).toBe(NEW_AGENT);
    expect(serviceCalls(r.calls, 'stop')).toEqual([]);
    expect(serviceCalls(r.calls, 'restart')).toEqual([]);
    expect(strayFiles()).toEqual([]);
  });

  it('exits non-zero with recovery instructions when the agent does not start', async () => {
    seedExistingInstall();
    const r = await run({ FIXTURE_ACTIVE_RC: '0', FIXTURE_START_RC: '1' });

    expect(r.code).not.toBe(0);
    expect(r.output).toContain('sudo systemctl start breeze-agent');
    expect(r.output).toContain('journalctl -u breeze-agent');
    expect(r.output).not.toContain('installation complete');
    expect(readFileSync(agentPath(), 'utf8')).toBe(NEW_AGENT);
  });

  it('keeps the old breeze-backup and still installs the agent when the backup rename fails', async () => {
    seedExistingInstall();
    const r = await run({ FIXTURE_ACTIVE_RC: '0', FIXTURE_FAIL_MV_TO: backupPath() });

    expect(r.code, r.output).toBe(0);
    expect(r.output).toContain('breeze-backup helper could not be installed');
    expect(readFileSync(agentPath(), 'utf8')).toBe(NEW_AGENT);
    expect(readFileSync(backupPath(), 'utf8')).toBe(OLD_BACKUP);
    expect(strayFiles()).toEqual([]);
  });

  it('never stops the agent anywhere in the Linux branch', async () => {
    const res = await downloadRoutes.request('/install.sh');
    const linux = linuxSection(await res.text());
    expect(linux).not.toMatch(/systemctl stop breeze-agent/);
  });
});
