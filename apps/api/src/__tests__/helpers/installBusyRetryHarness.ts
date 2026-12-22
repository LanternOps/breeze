/**
 * Runs the busy-retry download helper of a generated install script against
 * a scripted sequence of HTTP answers, with the network and the clock stubbed:
 * `curl` / `Invoke-WebRequest` answer from the plan, `sleep` / `Start-Sleep`
 * only record how long they were asked to wait.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** One answer: HTTP status and the Retry-After value, if any. */
export interface PlannedAnswer {
  status: number;
  retryAfter?: string;
}

export interface BusyRetryRun {
  /** Status the helper printed (shell) or `ok` / the error message (PowerShell). */
  result: string;
  calls: number;
  sleeps: number[];
  stderr: string;
}

/** Extracts `name() { ... }` (shell) from a script; the body ends at a `}` in column 0. */
export function extractShellFunction(script: string, name: string): string {
  const m = script.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}$`, 'm'));
  if (!m) throw new Error(`script does not define ${name}()`);
  return m[0];
}

export function runShellBusyRetry(fn: string, plan: PlannedAnswer[]): BusyRetryRun {
  const dir = mkdtempSync(join(tmpdir(), 'breeze-busy-sh-'));
  try {
    writeFileSync(join(dir, 'plan'), plan.map((a) => `${a.status} ${a.retryAfter ?? '-'}`).join('\n') + '\n');
    writeFileSync(
      join(dir, 'curl'),
      `#!/bin/bash
n=$(( $(cat "$STATE/count" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STATE/count"
line="$(sed -n "\${n}p" "$STATE/plan")"; code="\${line%% *}"; ra="\${line#* }"
hdr=/dev/null; out=/dev/null
while [[ $# -gt 0 ]]; do case "$1" in -D) hdr="$2"; shift 2;; -o) out="$2"; shift 2;; -w) shift 2;; *) shift;; esac; done
{ printf 'HTTP/1.1 %s X\\r\\n' "$code"; if [[ "$ra" != "-" ]]; then printf 'Retry-After: %s\\r\\n' "$ra"; fi; printf '\\r\\n'; } > "$hdr"
if [[ "$code" == 200 ]]; then echo body > "$out"; fi
printf '%s' "$code"
[[ "$code" == 200 ]] || exit 22
`,
      { mode: 0o755 },
    );
    writeFileSync(join(dir, 'sleep'), `#!/bin/bash\necho "$1" >> "$STATE/sleeps"\n`, { mode: 0o755 });
    const harness = `set -euo pipefail\n${fn}\ncode="$(fetch_with_busy_retry 'http://server.test/file' "$STATE/out" || true)"\nprintf 'RESULT %s\\n' "$code"\n`;
    const r = spawnSync('bash', ['-c', harness], {
      env: { ...process.env, STATE: dir, PATH: `${dir}:${process.env.PATH ?? '/usr/bin:/bin'}` },
      encoding: 'utf8',
    });
    const result = /RESULT (.*)/.exec(r.stdout)?.[1] ?? `exit ${r.status}`;
    const count = existsSync(join(dir, 'count')) ? Number(readFileSync(join(dir, 'count'), 'utf8').trim()) : 0;
    const sleeps = existsSync(join(dir, 'sleeps'))
      ? readFileSync(join(dir, 'sleeps'), 'utf8').trim().split('\n').map(Number)
      : [];
    return { result, calls: count, sleeps, stderr: r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const hasPwsh = (() => {
  try {
    return spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0;
  } catch {
    return false;
  }
})();

/** Extracts the nested `function Name(...) { ... }` (PowerShell) at the given indentation. */
export function extractPowerShellFunction(script: string, name: string, indent = '    '): string {
  const m = script.match(new RegExp(`^${indent}function ${name}\\b[\\s\\S]*?^${indent}\\}$`, 'm'));
  if (!m) throw new Error(`script does not define function ${name}`);
  return m[0];
}

/**
 * `shape`: `pwsh7` throws the HttpResponseException PowerShell 7 raises;
 * `ps51` throws an exception whose Response has a numeric StatusCode and a
 * WebHeaderCollection, as Windows PowerShell 5.1's WebException does.
 */
export function runPowerShellBusyRetry(
  fn: string,
  plan: PlannedAnswer[],
  shape: 'pwsh7' | 'ps51',
): BusyRetryRun {
  const dir = mkdtempSync(join(tmpdir(), 'breeze-busy-ps-'));
  try {
    const planPs = plan
      .map((a) => `@{ Status = ${a.status}; RetryAfter = ${a.retryAfter === undefined ? '$null' : `'${a.retryAfter}'`} }`)
      .join(', ');
    const script = `
$ErrorActionPreference = 'Stop'
# The web cmdlets' module defines HttpResponseException; load it explicitly
# (the stubs below shadow its Invoke-WebRequest).
Import-Module Microsoft.PowerShell.Utility
Add-Type -AssemblyName System.Net.Http
class FakeWebResponse { [int]$StatusCode; [object]$Headers }
class FakeWebException : System.Exception {
    [object]$Response
    FakeWebException([string]$m, [object]$r) : base($m) { $this.Response = $r }
}
$script:plan = @(${planPs})
$script:calls = 0
$script:sleeps = @()
function Invoke-WebRequest {
    param($Uri, $OutFile, [switch]$UseBasicParsing, $UserAgent)
    $script:calls++
    $a = $script:plan[$script:calls - 1]
    if ($a.Status -eq 200) { Set-Content -Path $OutFile -Value 'body'; return }
    if ('${shape}' -eq 'pwsh7') {
        $msg = [System.Net.Http.HttpResponseMessage]::new([System.Net.HttpStatusCode]$a.Status)
        if ($a.RetryAfter) {
            $msg.Headers.RetryAfter = [System.Net.Http.Headers.RetryConditionHeaderValue]::new([TimeSpan]::FromSeconds([double]$a.RetryAfter))
        }
        throw [Microsoft.PowerShell.Commands.HttpResponseException]::new("Response status code does not indicate success: $($a.Status).", $msg)
    }
    $h = [System.Net.WebHeaderCollection]::new()
    if ($a.RetryAfter) { $h.Add('Retry-After', $a.RetryAfter) }
    throw [FakeWebException]::new("The remote server returned an error: ($($a.Status)).", [FakeWebResponse]@{ StatusCode = $a.Status; Headers = $h })
}
function Start-Sleep { param([int]$Seconds) $script:sleeps += $Seconds }
function Write-Warning { param($Message) [Console]::Error.WriteLine("WARNING: $Message") }
${fn}
try {
    Save-BreezeDownload -Uri 'http://server.test/file' -OutFile (Join-Path '${dir}' 'out')
    'RESULT ok'
} catch {
    "RESULT $($_.Exception.Message)"
}
"CALLS $script:calls"
"SLEEPS $($script:sleeps -join ',')"
`;
    const file = join(dir, 'run.ps1');
    writeFileSync(file, script);
    const stdout = execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', file], { encoding: 'utf8' });
    const result = /RESULT (.*)/.exec(stdout)?.[1] ?? '';
    const calls = Number(/CALLS (\d+)/.exec(stdout)?.[1] ?? '0');
    const sleepsRaw = /SLEEPS (.*)/.exec(stdout)?.[1]?.trim() ?? '';
    return { result, calls, sleeps: sleepsRaw ? sleepsRaw.split(',').map(Number) : [], stderr: '' };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
