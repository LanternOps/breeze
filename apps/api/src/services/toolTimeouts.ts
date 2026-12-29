/**
 * Tool-execution timeouts, extracted from aiAgentSdkTools.ts so the durable
 * release worker (jobs/intentReleaseWorker.ts) can bound tool execution WITHOUT
 * importing the chat-session dependency graph. Single source of truth: the
 * inline chat path and the durable worker use the same timeouts.
 */
const TOOL_EXECUTION_TIMEOUT_MS = 60_000; // 60s default safety timeout

/**
 * Per-tool timeout overrides for tools that legitimately need more (or less) time.
 * Tools not listed here use TOOL_EXECUTION_TIMEOUT_MS (60s).
 */
const TOOL_TIMEOUT_OVERRIDES: Record<string, number> = {
  // Command execution — waits for agent round-trip
  execute_command: 120_000,
  run_script: 120_000,
  // Disk operations — can scan large filesystems
  analyze_disk_usage: 90_000,
  disk_cleanup: 90_000,
  // OS-native cleaners (Disk Cleanup v2 §5.3). `run` dispatches and returns
  // immediately (the run row carries its own stored deadline; `status` applies
  // it), and `list` waits at most 60 s before answering `pending` — so the
  // outer guard sits just above that wait, like disk_cleanup's. It must NOT
  // be the run ceiling: the SDK holds a per-tool DB context for the whole
  // call (#1105).
  system_cleanup: 90_000,
  // A cpu profile samples for 30 s and the handler waits 60 s for it.
  capture_agent_pprof: 90_000,
  // Security scans — multi-step agent operations
  security_scan: 120_000,
  apply_cis_remediation: 120_000,
  // Patching — downloads + installs
  manage_patches: 180_000,
  // Network discovery — port scanning is slow
  network_discovery: 120_000,
  // Desktop / vision — WebRTC negotiation + capture + (for analyze_screen) a
  // model vision pass. #3091: these were 30_000, the only three entries in this
  // table that LOWERED the budget below the 60s default — so the slowest tools
  // here got less time than an unlisted one. `analyze_screen` duly timed out on
  // prod at 30s while ordinary `execute_command` round-trips to the same device
  // in the same window were taking 40s to 6min. They do an agent round-trip like
  // `execute_command` and then more, so they get at least its budget.
  //
  // The timeout covers execution only: `withToolTimeout` wraps the `executeTool`
  // call in `aiAgentSdkTools.ts`, and approval resolution happens earlier in the
  // handler — so approval latency never ate into the 30s, and raising this is a
  // real increase in execution budget rather than a wider window for waiting.
  take_screenshot: 120_000,
  analyze_screen: 120_000,
  computer_control: 120_000,
  // Report generation — aggregates across many devices
  generate_report: 90_000,
  // Execution plane W04 — a workspace step's own timeout is clamped to
  // `analysisMaxStepTimeoutSeconds` (600s ceiling) inside WorkspaceService;
  // this outer guard must sit ABOVE it or it would cancel a legitimate step
  // at 60s, orphaning a sandbox process the run is still paying for.
  workspace_run: 660_000,
  // Tool Catalog W06 (#5221): a human-approved fleet release dispatches up to
  // 500 devices (batches of 5, each a DB transaction plus an agent send). It
  // only dispatches — it never waits for the scripts — and it stops at the run
  // fence once the run is terminal, so this bounds when the worker gives up.
  run_script_on_targets: 600_000,
  // Staging and collecting stream up to 64 MiB per file through the worker.
  workspace_stage: 180_000,
  workspace_collect: 180_000,
};

/** The longest any single tool call may run before its caller gives up. */
export const MAX_TOOL_TIMEOUT_MS = Math.max(TOOL_EXECUTION_TIMEOUT_MS, ...Object.values(TOOL_TIMEOUT_OVERRIDES));

export function getToolTimeout(toolName: string): number {
  return TOOL_TIMEOUT_OVERRIDES[toolName] ?? TOOL_EXECUTION_TIMEOUT_MS;
}

/**
 * Rejects with a timeout error after `ms` if `promise` hasn't settled. Does NOT
 * cancel the underlying work (JS promises aren't cancelable) — same semantics as
 * the inline chat path's withTimeout; it bounds when the CALLER gives up.
 */
export function withToolTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Tool execution timed out after ${ms}ms: ${label}`)), ms);
    promise.then(
      (val) => { clearTimeout(timer); resolve(val); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}
