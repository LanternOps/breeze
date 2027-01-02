package heartbeat

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"time"

	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

// backupHelperForwarder is what forwardToBackupHelper needs from the session
// broker (*sessionbroker.Broker in production).
type backupHelperForwarder interface {
	GetOrSpawnBackupHelper(binaryPath string) (*sessionbroker.Session, error)
	ForwardBackupCommand(commandID, commandType string, payload []byte, timeout time.Duration, async bool, queueAsync ...bool) (*ipc.Envelope, error)
}

// backupForwarder is the session broker, or the test override; nil when
// neither is set (never a nil *Broker wrapped in a non-nil interface).
func (h *Heartbeat) backupForwarder() backupHelperForwarder {
	if h.backupForwarderOverride != nil {
		return h.backupForwarderOverride
	}
	if h.sessionBroker == nil {
		return nil
	}
	return h.sessionBroker
}

// backupRunAsyncCapability is the server-advertised WS capability that gates
// the async backup_run flow (immediate {"started":true} ack over IPC, real
// result delivered later as an unsolicited backup_result envelope). Must
// match AGENT_WS_CAPABILITIES in apps/api/src/routes/agentWs.ts exactly — a
// separate task adds "backup_run_async" to that list server-side.
const backupRunAsyncCapability = "backup_run_async"

// backupQueueAsyncCapability gates the per-device execution queue protocol
// ({"queued":true} admission ack, "queued"/"starting" progress phases) for
// every queued workload type. Must also match AGENT_WS_CAPABILITIES.
const backupQueueAsyncCapability = "backup_queue_async"

// shouldForwardBackupRunAsync decides whether a given forwarded command
// should use the async ack/unsolicited-result flow. Only backup_run ever
// qualifies (backup_list/backup_stop/backup_restore keep their existing
// short-timeout synchronous round trip regardless of server capabilities),
// and only when the connected server has advertised support — an old server
// would otherwise parse the {"started":true} ack as a malformed terminal
// result. Pulled out as a pure function so the gating decision is testable
// without a live websocket/IPC connection.
func shouldForwardBackupRunAsync(cmdType string, hasAsyncCapability bool) bool {
	return cmdType == tools.CmdBackupRun && hasAsyncCapability
}

// backupResultToCommandResult maps the backup helper's IPC result onto the
// websocket CommandResult the server consumes.
//
// The failure arm deliberately carries Stdout. marshalBackupRunResult populates
// the job body even on a failed backup_run (#3027) so the run's VSS
// diagnostics, warning text and partial counters survive; discarding it here
// would simply move the loss one hop later, which is the bug class this issue
// is about. Status remains "failed" — NewErrorResult sets it, and the server
// keys the job's terminal status on exactly that (routes/agentWs.ts records
// `completed` only when `result.status === 'completed'`), so the body can never
// turn a failed run green. It only adds detail to a failure.
//
// D20-B: the success arm used to go through tools.NewSuccessResult, which
// json.Marshal's its `data any` argument. result.Stdout is ALREADY JSON text
// (the helper marshals it once, e.g. marshalBackupRunResult or the literal
// `{"queued":true}`/`{"started":true}` acks in cmd/breeze-backup/main.go), so
// running it through NewSuccessResult double-encoded it — a queue-admission
// ack landed server-side as the JSON STRING "{\"queued\":true}" rather than
// the object {"queued":true}, and a single JSON.parse on that (which is all
// routes/backup/mssql.ts and hyperv.ts spend) yields a string, not an object.
// That is the exact "expected object, received string" 500 proven live
// against agent 0.112.5. Both arms now carry Stdout RAW and identically —
// toWSCommandResult's stdout->Result reparse (heartbeat.go) already handles
// turning valid JSON text into a structured `Result` for either branch, and
// the server's own parseAgentJsonStdout tolerates a double-encoded body from
// an agent that hasn't picked up this fix yet.
//
// Pulled out as a pure function so this mapping is testable without a live
// websocket/IPC connection, matching shouldForwardBackupRunAsync above.
func backupResultToCommandResult(result backupipc.BackupCommandResult) tools.CommandResult {
	if !result.Success {
		failed := tools.NewErrorResult(fmt.Errorf("%s", result.Stderr), result.DurationMs)
		failed.Stdout = result.Stdout
		return failed
	}
	return tools.CommandResult{
		Status:     "completed",
		ExitCode:   0,
		Stdout:     result.Stdout,
		DurationMs: result.DurationMs,
	}
}

// forwardToBackupHelper sends a command to the backup binary via IPC and returns the result.
func forwardToBackupHelper(h *Heartbeat, cmd Command, timeout time.Duration) tools.CommandResult {
	return forwardToBackupHelperWithin(h, cmd, func() (time.Duration, *tools.CommandResult) { return timeout, nil })
}

// forwardToBackupHelperWithin is forwardToBackupHelper with the forward wait
// decided once the helper is up, immediately before the command is sent:
// forwardTimeout returns the wait (also the IPC request's TimeoutMs), or a
// result to answer with instead of sending the command at all.
func forwardToBackupHelperWithin(h *Heartbeat, cmd Command, forwardTimeout func() (time.Duration, *tools.CommandResult)) tools.CommandResult {
	start := time.Now()

	if deferred := h.seedDeferral(cmd); deferred != nil {
		return *deferred
	}
	broker := h.backupForwarder()
	if broker == nil {
		return tools.NewErrorResult(fmt.Errorf("session broker not available"), time.Since(start).Milliseconds())
	}

	_, err := broker.GetOrSpawnBackupHelper(h.backupBinaryPath)
	if err != nil {
		slog.Error("failed to get backup helper", "error", err.Error())
		return tools.NewErrorResult(fmt.Errorf("backup helper unavailable: %w", err), time.Since(start).Milliseconds())
	}

	payload, err := json.Marshal(cmd.Payload)
	if err != nil {
		return tools.NewErrorResult(fmt.Errorf("failed to marshal command payload: %w", err), time.Since(start).Milliseconds())
	}
	timeout, refused := forwardTimeout()
	if refused != nil {
		if refused.DurationMs <= 0 {
			refused.DurationMs = time.Since(start).Milliseconds()
		}
		return *refused
	}
	hasAsyncCapability := h.wsClient != nil && h.wsClient.HasServerCapability(backupRunAsyncCapability)
	queueAsync := h.wsClient != nil && h.wsClient.HasServerCapability(backupQueueAsyncCapability) &&
		backupipc.IsQueuedWorkload(cmd.Type)
	async := queueAsync || shouldForwardBackupRunAsync(cmd.Type, hasAsyncCapability)
	if cmd.needsSeedDrain() {
		// Recheck after spawn. Count the handoff until the broker owns the
		// run so an upgrade cannot see an empty helper between check and send.
		h.seedForwarding.Add(1)
		defer h.seedForwarding.Add(-1)
		if deferred := h.seedDeferral(cmd); deferred != nil {
			return *deferred
		}
		defer func() {
			if h.rebootMgr != nil && h.rebootMgr.RestartPending() {
				(rebootBackupGate{h}).StopSeedRuns(h.seedTime())
			}
		}()
	}
	env, err := broker.ForwardBackupCommand(cmd.ID, cmd.Type, payload, timeout, async, queueAsync)
	if err != nil {
		go h.clearBackupLeftovers() // the helper may have been killed
		return tools.NewErrorResult(fmt.Errorf("backup command failed: %w", err), time.Since(start).Milliseconds())
	}

	var result backupipc.BackupCommandResult
	if err := json.Unmarshal(env.Payload, &result); err != nil {
		return tools.NewErrorResult(fmt.Errorf("invalid backup result: %w", err), time.Since(start).Milliseconds())
	}

	return backupResultToCommandResult(result)
}
