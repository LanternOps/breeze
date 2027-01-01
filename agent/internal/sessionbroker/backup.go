package sessionbroker

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/logging"
)

// backupHelperSpawnTimeout bounds how long spawnBackupHelper waits for a
// freshly started helper to connect back over IPC before killing it. Package
// var, not a const, so tests can shrink it; production leaves it at 15s.
var backupHelperSpawnTimeout = 15 * time.Second

const (
	backupHelperDrainTime = 3 * time.Second
	backupHelperExitTime  = 1500 * time.Millisecond
	// backupHelperStopRoom is what must remain of the shutdown stage once the
	// helper is killed, for the rest of the teardown and for a slow timer.
	backupHelperStopRoom = 500 * time.Millisecond

	// BackupHelperStopTime is what StopBackupHelper needs of its stage, the
	// heartbeat stop (agent/internal/agentapp/shutdown_budget.go).
	BackupHelperStopTime = backupHelperDrainTime + backupHelperExitTime + backupHelperStopRoom
)

// backupHelperStopGrace bounds how long StopBackupHelper waits for in-flight
// backup runs to drain before it ends the helper's connection (D3).
// backupHelperStopExitGrace then bounds how long the helper has to end by
// itself before it is killed. On real Windows a helper with a large upload in
// flight and a shadow copy to release needed 0.4s. Package vars, not consts, so
// tests can shrink them.
var (
	backupHelperStopGrace     = backupHelperDrainTime
	backupHelperStopExitGrace = backupHelperExitTime
)

// backupHelperExitGrace bounds how long a helper whose IPC session dropped is
// given to finish exiting on its own before it is killed (see reapExiting).
// The helper closes its connection only after draining its log shipper, so in
// practice it has already exited; the grace exists for a hung helper. Package
// var so tests can shrink it.
var backupHelperExitGrace = 10 * time.Second

// backupHelperStopPollInterval is how often StopBackupHelper re-checks
// activeRuns while waiting out backupHelperStopGrace.
var backupHelperStopPollInterval = 100 * time.Millisecond

// Backup-role admission errors. The broker only ever grants the backup IPC
// scope to a process it spawned itself: an identity/root check alone is not
// enough, since an independently launched copy of the genuine,
// hash-allowlisted helper binary would also pass identity. Admission is
// bound to the exact kernel-verified peer PID captured when the agent's own
// spawnBackupHelper started the process (see backupSpawnReservation).
var (
	errBackupHelperNotReserved       = errors.New("backup helper was not spawned by the agent")
	errBackupHelperPeerMismatch      = errors.New("backup helper process does not match the agent reservation")
	errBackupHelperReservationUsed   = errors.New("backup helper process reservation was already used")
	errBackupHelperReservationFailed = errors.New("backup helper process reservation failed")
	errBackupHelperAlreadyConnected  = errors.New("backup helper already connected")
	errBackupHelperStopping          = errors.New("backup helper is stopping with the agent")
)

// backupHelperDiedError is the terminal error reported for a backup run whose
// helper process disappeared mid-run (#2998). It is a fixed string so support
// and the server can separate "the helper died" from a genuinely stalled
// upload — the stale-backup reaper's "no progress reported for 15 minutes"
// (apps/api/src/jobs/staleCommandReaper.ts) is what a run used to get instead,
// 15 minutes late and describing the wrong failure.
const backupHelperDiedError = "backup helper exited unexpectedly"

// backupHelperSessionClosedError leads the terminal error when the agent itself
// closed the backup helper's session (today only the keepalive does, see
// runKeepalive) with a run in flight. The helper did not exit on its own, and
// saying it did sent #11044 hunting for a crash; the session's close reason
// follows in parentheses. packages/shared backupFailureCategory.ts classifies
// it by this prefix, so the prefix is fixed.
const backupHelperSessionClosedError = "agent closed the backup helper session"

// backupStoppedByAgentError is the terminal error for a run that was executing
// when the agent itself stopped the backup helper (StopBackupHelper, from the
// agent's own shutdown: the service restart an agent update performs, a
// service stop, a system shutdown), or when the helper exited on a shutdown
// signal it announced first (backupHelperStoppingType). It is not a crash,
// and reporting it as backupHelperDiedError showed an ordinary restart as
// "Agent problem" (#13804). packages/shared backupFailureCategory.ts classifies it by its
// "backup stopped because the agent was updated or restarted" lead as
// cancelled / agent_restarted, so that lead is fixed.
const backupStoppedByAgentError = "backup stopped because the agent was updated or restarted; the next run continues from where this one stopped"

const seedStoppedForUpdateError = "backup stopped for an agent update"

// backupSessionEndedError is the terminal error for a run whose backup helper
// session ended mid-run: what the agent did when it closed the session itself,
// otherwise backupHelperDiedError.
func backupSessionEndedError(session *Session) string {
	if session != nil {
		if reason := session.CloseReason(); reason != "" {
			return backupHelperSessionClosedError + " (" + reason + ")"
		}
	}
	return backupHelperDiedError
}

// executingRunEndedError is the terminal error for a run that had started when
// its helper session ended. It is backupStoppedByAgentError when either side
// says the stop was a shutdown, so the report does not depend on which comes
// first on a reboot or service stop:
//   - stopping, the helper's StopBackupHelper flag read under bh.mu: the agent
//     itself is stopping the helper;
//   - the helper announced, on the same connection ahead of its exit, that it
//     is exiting on a shutdown signal (backupHelperStoppingType).
//
// A helper that is killed, crashes or is OOM-killed sends no notice, so with
// the agent still running it stays backupSessionEndedError.
func executingRunEndedError(session *Session, stopping bool) string {
	if stopping || (session != nil && session.backupHelperStopSignalled.Load()) {
		return backupStoppedByAgentError
	}
	return backupSessionEndedError(session)
}

// backupHelperStoppingType is the message breeze-backup sends on its IPC
// connection when it exits because it received a shutdown signal (SIGTERM or
// SIGINT; on Windows also the console close, logoff and shutdown events), so a
// system restart or service stop that reaches the helper before the agent's
// own StopBackupHelper is not reported as a crash (#13804). Duplicated as a
// literal for the same reason as backupRunCommandType below; it must stay in
// step with the helper's own literal in cmd/breeze-backup/main.go. An agent
// that predates it logs the message as an unknown type and ignores it.
const backupHelperStoppingType = "backup_helper_stopping"

// backupRunCommandType is the wire value of the backup command that runs a
// backup, duplicated here as a literal because internal/remote/tools (which
// declares CmdBackupRun) imports this package — taking the constant from there
// would be an import cycle. It must stay in step with tools.CmdBackupRun and
// with the helper's own literal in cmd/breeze-backup/main.go.
const backupRunCommandType = "backup_run"

// backupLog carries component=backup rather than component=sessionbroker so
// helper-death warnings land in the same shipped bucket as the rest of the
// backup subsystem (default log_shipping_level is warn).
var backupLog = logging.L("backup")

// backupHelperScopes defines allowed IPC scopes for the backup helper.
var backupHelperScopes = []string{"backup"}

// backupBinaryName returns the on-disk filename of the breeze-backup helper as
// installed alongside the agent. Unlike the Windows-only breeze-user-helper,
// the backup helper is built for every supported OS (see agent/Makefile), so
// the executable suffix must be applied conditionally: breeze-backup.exe on
// Windows, breeze-backup elsewhere. Taking goos as a parameter keeps this
// testable on every platform the agent builds on.
func backupBinaryName(goos string) string {
	if goos == "windows" {
		return "breeze-backup.exe"
	}
	return "breeze-backup"
}

// backupHelper tracks the backup helper process and session.
type backupHelper struct {
	mu      sync.Mutex
	session *Session
	process *os.Process
	// cmd is the exec.Cmd that started process, retained solely so the
	// helper can be reaped after a kill: os.Process alone exposes Wait, but
	// exec.Cmd.Wait additionally releases the Cmd's own resources. Nil for a
	// helper adopted from elsewhere (tests), in which case killAndReap falls
	// back to process.Wait.
	cmd *exec.Cmd
	// reapOnce makes the kill-and-reap of THIS child single-owner. Two kill
	// sites can legitimately reach the same process: spawnBackupHelper's
	// connect-timeout path holds its own cmd reference for the whole 15s
	// wait, during which an agent shutdown (StopBackupHelper) or a binary
	// swap (StopBackupHelperIfIdle) may kill and reap it and clear the
	// fields below. Without a shared once both paths would call Wait on the
	// same exec.Cmd concurrently, which is a data race inside os/exec, not
	// merely a redundant call. Created per spawned process; the spawning
	// goroutine keeps its own reference so it still reaps exactly once after
	// the fields have been cleared out from under it.
	reapOnce   *sync.Once
	binaryPath string

	// spawnDone is non-nil exactly while a spawn attempt for this helper is
	// in flight. The goroutine performing the spawn creates it and stores it
	// here under mu, then closes it under mu (after recording the outcome in
	// spawnErr) once the attempt returns, success or failure. A concurrent
	// caller that finds spawnDone already non-nil waits on it instead of
	// failing outright: a profile with `file` + `system_image` selections
	// dispatches one backup_run command per selection within milliseconds of
	// each other, and only one helper process must ever be spawned for that
	// burst. spawnErr is only meaningful once spawnDone is closed.
	spawnDone chan struct{}
	spawnErr  error

	// reservation binds backup-role admission to the exact process spawned by
	// the in-flight (or just-finished but not yet superseded) spawn attempt.
	// It is created alongside spawnDone and cleared in the same defer that
	// clears spawnDone/spawnErr, so reservation != nil implies a spawn
	// attempt owns this helper right now. See backupSpawnReservation and
	// claimBackupHelperAdmission.
	reservation *backupSpawnReservation

	// activeRuns holds every async backup_run this helper is executing, keyed
	// by command id. It is the gate on synthesizing a failure when the helper
	// dies (#2998), and it is a MAP rather than a single slot because
	// concurrent runs on one device are a normal shape, not a corner case: a
	// profile fan-out dispatches one job per selection and both `file` and
	// `system_image` resolve to commandType backup_run
	// (apps/api/src/jobs/backupWorker.ts), the agent dispatches commands from a
	// worker pool, and the helper runs each in its own goroutine
	// (cmd/breeze-backup/main.go). A single slot would let the second run
	// overwrite the first and leave the first stranded for the 15-minute
	// reaper — the very bug #2998 fixes.
	//
	// A run the helper admitted to its execution queue and has not started
	// (backupRunQueued) is not lost with the helper: when the session ends it
	// is re-sent to a fresh helper (#12193, backup_redispatch.go).
	//
	// Only the async flow is tracked. On the legacy synchronous path the
	// forwarder is still blocked in Session.SendCommand, which errors out when
	// the session closes and reports the failure itself — tracking it here too
	// would double-report the same command.
	activeRuns map[string]*backupRun

	// nextAdmission numbers tracked runs in the order they were forwarded, so
	// queued runs are re-sent to a fresh helper in their original queue order.
	nextAdmission uint64

	// stopping is set by StopBackupHelper (agent shutdown) and never cleared:
	// a helper session that ends after it is the agent's own teardown, so a
	// queued run is failed instead of being re-sent to a helper the agent
	// would have to spawn behind its own shutdown, and a started run is
	// reported as stopped by the agent, not as a crash (#13804).
	stopping bool
}

// backupSpawnReservation binds backup-role admission to the exact process the
// agent started. Peer PID comes from the kernel-owned pipe/socket credentials,
// not from the helper's authentication payload. ready closes after cmd.Start
// publishes that PID, preventing a fast child from losing a startup race.
type backupSpawnReservation struct {
	ready     chan struct{}
	pid       uint32
	startErr  error
	claimed   bool
	committed bool
	published bool
}

// backupRunState distinguishes a run whose forwarder is still blocked waiting
// for the helper's ack from one the helper has confirmed it is executing.
//
// The distinction is what makes helper-death reporting exactly-once. A run
// still awaiting its ack must NOT be reported by the death path, because its
// forwarder is about to return an error (Session.SendCommand fails when the
// session closes) and the heartbeat reports that failure itself. Only a
// confirmed-running command has nobody else left to report it.
type backupRunState int

const (
	// backupRunPendingAck: recorded before the request was sent, ack not yet seen.
	backupRunPendingAck backupRunState = iota
	// backupRunExecuting: the helper acked; the terminal result is still owed.
	backupRunExecuting
	// backupRunDoomed: the helper died while this run was still pending-ack.
	// The death path leaves this tombstone instead of reporting, because the
	// forwarder is the one that must fail the command; the forwarder consumes
	// the tombstone when it resumes.
	//
	// The doom signal has to be per-command, not per-session: "my entry is
	// gone" is ambiguous on its own — it also happens when the genuine
	// terminal result was delivered and the helper then exited normally, and
	// failing the command in THAT case would contradict a success the server
	// already recorded.
	backupRunDoomed
	// backupRunQueued: the helper acked {"queued":true} and has not reported
	// the run leaving its execution queue (a progress phase other than
	// "queued"). The run waits in the helper's in-process queue
	// (cmd/breeze-backup/execution_queue.go), so if the helper session ends
	// nothing has run yet and the run can be sent to a fresh helper (#12193).
	// Failing it as "backup helper exited unexpectedly" together with the
	// running run is what #11044 saw.
	backupRunQueued
	// backupRunRedispatching: the helper session ended while the run was
	// queued, and redispatchQueuedBackupRuns owns it until a fresh helper
	// admits it (or it is failed). It still counts as active, so a binary swap
	// or the watchdog does not treat the helper as idle in between.
	backupRunRedispatching
)

// backupRunTerminalError is a forward error that is the run's whole terminal
// failure, text included: the helper admitted the run and its session ended
// before the forwarder resumed. A re-dispatch reports it as is rather than as
// a run that a new helper never accepted.
type backupRunTerminalError struct{ msg string }

func (e *backupRunTerminalError) Error() string { return e.msg }

// backupRun is one tracked async backup workload.
type backupRun struct {
	seedSent  bool
	seedGrace time.Duration
	seedUntil time.Time
	state     backupRunState
	// started records that the helper reported the run left its execution
	// queue. Kept apart from state because the "starting" progress frame can
	// be dispatched by RecvLoop before the forwarder has resumed from the ack
	// and promoted the run out of backupRunPendingAck.
	started bool
	// req and timeout are what re-sending the run to a fresh helper needs.
	req     backupipc.BackupCommandRequest
	timeout time.Duration
	// redispatches counts how many times this run has been re-sent after its
	// helper session ended while it was queued.
	redispatches int
	// admitted orders runs by when they were forwarded.
	admitted uint64
	// stoppedForRestart records that the agent sent this run backup_stop
	// because it is about to restart the machine (StopBackupRunsForRestart,
	// #13812). Its end is then reported as stopped by the agent, not as a plain
	// cancel or a crash, and a queued run is not re-sent.
	stoppedForRestart bool
}

// GetOrSpawnBackupHelper returns the existing backup helper session or spawns a new one.
func (b *Broker) GetOrSpawnBackupHelper(binaryPath string) (*Session, error) {
	b.mu.RLock()
	bh := b.backup
	b.mu.RUnlock()

	if bh != nil {
		bh.mu.Lock()
		s := bh.session
		bh.mu.Unlock()
		if s != nil {
			return s, nil
		}
	}

	return b.spawnBackupHelper(binaryPath)
}

func (b *Broker) spawnBackupHelper(binaryPath string) (session *Session, err error) {
	b.mu.Lock()
	if b.backup == nil {
		b.backup = &backupHelper{binaryPath: binaryPath}
	}
	bh := b.backup
	b.mu.Unlock()

	bh.mu.Lock()
	if bh.session != nil {
		s := bh.session
		bh.mu.Unlock()
		return s, nil
	}
	if bh.stopping {
		// StopBackupHelper (agent shutdown) has begun: a helper started now
		// would outlive the kill it is about to do, or run behind it.
		bh.mu.Unlock()
		return nil, errBackupHelperStopping
	}
	if bh.spawnDone != nil {
		// A spawn for this helper is already in flight -- most commonly two
		// backup_run commands (one per profile selection) dispatched within
		// milliseconds of each other. Wait for that spawn to finish instead
		// of failing this caller outright; only one process is ever spawned
		// for the burst (see spawnDone doc comment on backupHelper).
		done := bh.spawnDone
		bh.mu.Unlock()
		return waitForBackupHelperSpawn(bh, done)
	}
	if bh.process != nil {
		// A predecessor child is still referenced but no session owns it:
		// it exited on its own (crash, panic, OOM-kill) or is alive but
		// disconnected. Publishing the new child below overwrites
		// process/cmd/reapOnce, after which nothing could ever reap the old
		// one, so kill it if it is still alive and reap it now (#5980).
		// killAndReapLocked does not block on the exit, and its reapOnce is
		// shared with any other site holding the same child.
		log.Warn("reaping stale backup helper before respawn", "pid", bh.process.Pid)
		bh.killAndReapLocked()
	}
	done := make(chan struct{})
	bh.spawnDone = done
	reservation := &backupSpawnReservation{ready: make(chan struct{})}
	bh.reservation = reservation
	bh.mu.Unlock()

	// Record this attempt's outcome (session, err -- the named returns) into
	// bh.spawnErr and signal every waiter by closing done, all under bh.mu so
	// a waiter that has just acquired bh.mu in waitForBackupHelperSpawn never
	// observes spawnErr before it is final. The admission reservation is
	// retired in the same critical section: if the process never reached the
	// point of publishing its PID (see below), publish the failure now so a
	// racing claimBackupHelperAdmission call unblocks immediately instead of
	// waiting out the full spawn timeout.
	defer func() {
		bh.mu.Lock()
		bh.spawnErr = err
		bh.spawnDone = nil
		close(done)
		if bh.reservation == reservation {
			if !reservation.published {
				reservation.startErr = err
				reservation.published = true
				close(reservation.ready)
			}
			bh.reservation = nil
		}
		bh.mu.Unlock()
	}()

	// Resolve binary path
	path := binaryPath
	if path == "" {
		self, resolveErr := os.Executable()
		if resolveErr != nil {
			return nil, fmt.Errorf("failed to find self path: %w", resolveErr)
		}
		dir := filepath.Dir(self)
		path = filepath.Join(dir, backupBinaryName(runtime.GOOS))
	}

	if _, statErr := os.Stat(path); statErr != nil {
		return nil, fmt.Errorf("backup binary not found at %s: %w", path, statErr)
	}

	log.Info("spawning backup helper", "path", path, "socket", b.socketPath)
	// breeze-backup reaches the backup server through the scope:"breeze"
	// permit, so it stays in the agent cgroup; it places its own children
	// with procspawn.EnableInAgentCgroup.
	//procspawn:exempt Breeze backup binary needs the agent's management-plane permit
	cmd := exec.Command(path, "--socket", b.socketPath)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if startErr := cmd.Start(); startErr != nil {
		return nil, fmt.Errorf("failed to spawn backup helper: %w", startErr)
	}

	bh.mu.Lock()
	bh.process = cmd.Process
	bh.cmd = cmd
	reapOnce := &sync.Once{}
	bh.reapOnce = reapOnce
	reservation.pid = uint32(cmd.Process.Pid)
	reservation.published = true
	close(reservation.ready)
	bh.mu.Unlock()

	// Wait for the helper to connect via IPC
	deadline := time.Now().Add(backupHelperSpawnTimeout)
	for time.Now().Before(deadline) {
		bh.mu.Lock()
		s := bh.session
		bh.mu.Unlock()
		if s != nil {
			log.Info("backup helper connected", "pid", cmd.Process.Pid)
			return s, nil
		}
		time.Sleep(200 * time.Millisecond)
	}

	log.Warn("backup helper did not connect, killing it", "pid", cmd.Process.Pid, "timeout", backupHelperSpawnTimeout)
	bh.mu.Lock()
	if bh.process != cmd.Process {
		// A Stop path already cleared (and very likely already reaped) this
		// child while we were waiting. reapOnce is the one shared with that
		// path, so this call is a no-op rather than a second concurrent
		// Wait on the same exec.Cmd.
		bh.mu.Unlock()
		killAndReap(reapOnce, cmd, cmd.Process)
		return nil, fmt.Errorf("backup helper failed to connect within %v", backupHelperSpawnTimeout)
	}
	bh.killAndReapLocked()
	bh.mu.Unlock()
	return nil, fmt.Errorf("backup helper failed to connect within %v", backupHelperSpawnTimeout)
}

// waitForBackupHelperSpawn blocks until the in-flight spawn represented by
// done completes, bounded by backupHelperSpawnTimeout, then reports that
// spawn's outcome: the session it produced, or an error describing why it
// didn't. It must not hold bh.mu (or any mutex) while selecting on done --
// the spawning goroutine needs bh.mu to record its own outcome and close
// done.
func waitForBackupHelperSpawn(bh *backupHelper, done chan struct{}) (*Session, error) {
	select {
	case <-done:
		bh.mu.Lock()
		s := bh.session
		spawnErr := bh.spawnErr
		bh.mu.Unlock()
		if s != nil {
			return s, nil
		}
		if spawnErr != nil {
			return nil, fmt.Errorf("concurrent backup helper spawn failed: %w", spawnErr)
		}
		return nil, fmt.Errorf("concurrent backup helper spawn failed")
	case <-time.After(backupHelperSpawnTimeout):
		return nil, fmt.Errorf("timed out waiting for concurrent backup helper spawn")
	}
}

// claimBackupHelperAdmission consumes the single-use reservation for the exact
// kernel-verified peer PID. An independently launched copy of the genuine,
// hash-allowlisted helper has a different PID and cannot claim backup scope.
//
// reservation != nil is only meaningful while a spawn attempt for this helper
// is in flight (bh.spawnDone != nil) -- both are cleared together in
// spawnBackupHelper's defer -- so the two are checked together throughout.
func (b *Broker) claimBackupHelperAdmission(pid uint32) (*backupSpawnReservation, error) {
	b.mu.RLock()
	bh := b.backup
	b.mu.RUnlock()
	if bh == nil {
		return nil, errBackupHelperNotReserved
	}

	bh.mu.Lock()
	reservation := bh.reservation
	if reservation == nil || bh.spawnDone == nil {
		bh.mu.Unlock()
		return nil, errBackupHelperNotReserved
	}
	ready := reservation.ready
	bh.mu.Unlock()

	select {
	case <-ready:
	case <-time.After(backupHelperSpawnTimeout):
		return nil, errBackupHelperReservationFailed
	}

	bh.mu.Lock()
	defer bh.mu.Unlock()
	if bh.reservation != reservation || bh.spawnDone == nil {
		return nil, errBackupHelperNotReserved
	}
	if reservation.startErr != nil || reservation.pid == 0 || bh.process == nil {
		return nil, errBackupHelperReservationFailed
	}
	if reservation.pid != pid || uint32(bh.process.Pid) != pid {
		return nil, errBackupHelperPeerMismatch
	}
	if reservation.claimed {
		return nil, errBackupHelperReservationUsed
	}
	reservation.claimed = true
	return reservation, nil
}

// SetBackupSession is called by the broker's connection handler when a backup helper authenticates.
func (b *Broker) SetBackupSession(s *Session) {
	b.mu.Lock()
	if b.backup == nil {
		b.backup = &backupHelper{}
	}
	bh := b.backup
	b.mu.Unlock()

	bh.mu.Lock()
	bh.session = s
	bh.mu.Unlock()
}

// ClearBackupSession removes the backup session (called on disconnect), but
// only when session still owns the singleton -- reporting whether it did so.
// A delayed disconnect from a superseded helper must not clear a newer
// owner's session out from under it.
//
// When it does clear, it also reaps the helper process that session belonged
// to (see reapExiting: wait first, and kill only a helper still running after
// backupHelperExitGrace). A backup helper's connection drops when the helper
// exits -- on its own (idle timeout, crash, panic, OOM-kill) or after one of
// the agent's own kill sites -- and nothing else ever waits on a self-exited
// child, so without this it stays a zombie (#5980). The process is only touched when the
// session's kernel-verified peer PID matches the tracked child; admission
// binds the two (claimBackupHelperAdmission), so a mismatch means the
// process is not this session's and is left for the respawn-time reap.
func (b *Broker) ClearBackupSession(session *Session) bool {
	b.mu.RLock()
	bh := b.backup
	b.mu.RUnlock()
	if bh == nil {
		return false
	}

	bh.mu.Lock()
	defer bh.mu.Unlock()
	if bh.session != session {
		return false
	}
	bh.session = nil
	if bh.process != nil && session != nil && session.PID > 0 && bh.process.Pid == session.PID {
		log.Info("reaping disconnected backup helper", "pid", bh.process.Pid, "sessionId", session.SessionID)
		session.backupHelperExited = bh.reapDisconnectedLocked()
	} else if bh.process != nil && session != nil {
		// Admission binds the owning session to the tracked child, so this
		// should not happen. The process is left for the respawn-time or
		// shutdown reap; log it so an unreaped helper is traceable.
		log.Warn("backup helper session pid does not match tracked process, deferring reap",
			"trackedPid", bh.process.Pid, "sessionPid", session.PID, "sessionId", session.SessionID)
	}
	return true
}

// StopBackupHelper ends the backup helper process. It is the SCM/graceful-
// stop path (agent shutdown), distinct from StopBackupHelperIfIdle (binary
// swap, which defers instead of killing).
//
// If a backup run is still in flight it waits up to backupHelperStopGrace
// for activeRuns to drain -- most runs finish and report their own terminal
// result (noteBackupRunResult) well inside that window. Before this,
// StopBackupHelper killed unconditionally: on a real Windows Server 2022 host
// mid-10k-file backup, that silently failed the job at 9,751/10,046 files with
// nothing warning that runs were still active (D3).
//
// A run still active then is logged at WARN and loses its connection. That is
// what the helper takes for the end of the agent: it cancels its runs, puts
// their state on disk and exits. A kill looks like a crash to the next run, and
// a backup in parts sets a file aside after three of those. So only a helper
// that is still there after backupHelperStopExitGrace is killed. The end of the
// session reports the run (reportBackupHelperDeath), as it does after a kill.
func (b *Broker) StopBackupHelper() {
	b.StopBackupHelperBefore(time.Time{})
}

// StopBackupHelperBefore is StopBackupHelper inside a shutdown stage that is
// over at end. What came before in the stage shortens the wait for the runs,
// not the time in which the helper can end by itself: a kill that comes too
// early costs a file its try, and a helper without an agent ends anyway.
func (b *Broker) StopBackupHelperBefore(end time.Time) {
	b.mu.Lock()
	bh := b.backup
	b.mu.Unlock()
	if bh == nil {
		return
	}

	bh.mu.Lock()
	bh.stopping = true
	bh.mu.Unlock()

	deadline := time.Now().Add(backupHelperStopGrace)
	if !end.IsZero() {
		if latest := end.Add(-backupHelperStopRoom - backupHelperStopExitGrace); latest.Before(deadline) {
			deadline = latest
		}
	}
	for {
		bh.mu.Lock()
		active := len(bh.activeRuns)
		if active == 0 || !time.Now().Before(deadline) {
			break
		}
		bh.mu.Unlock()
		time.Sleep(backupHelperStopPollInterval)
	}

	active, session := len(bh.activeRuns), bh.session
	if active > 0 {
		log.Warn("stopping backup helper with runs in flight", "count", active)
	}
	if active == 0 || session == nil {
		// No tracked run has state to put away, or the helper is not even
		// connected. Commands that are not tracked end here as they always did.
		if bh.process != nil {
			log.Info("stopping backup helper", "pid", bh.process.Pid)
			bh.killAndReapLocked()
		}
		bh.session = nil
		bh.mu.Unlock()
		return
	}
	// Take the process before the connection ends. The disconnect then finds a
	// session that is no longer the broker's and leaves the reap to this call.
	proc, cmd, once := bh.takeProcessLocked()
	bh.session = nil
	bh.mu.Unlock()

	// Not under bh.mu: the disconnect needs it to report the runs. The reaper
	// goes first, so a slow close cannot put off the kill.
	exited := reapExiting(once, cmd, proc, backupHelperStopExitGrace)
	if err := session.Close(); err != nil {
		log.Debug("closing the backup helper session failed", "error", err.Error())
	}
	select {
	case <-exited:
	case <-time.After(backupHelperStopExitGrace + backupHelperStopRoom/2):
		// Killed, but the OS has not let go of it.
		log.Warn("backup helper has not exited yet")
	}
}

// killAndReapLocked kills the resident backup helper process and reaps it,
// then clears the process/cmd/reapOnce fields. The caller must hold bh.mu.
func (bh *backupHelper) killAndReapLocked() {
	proc, cmd, once := bh.takeProcessLocked()
	killAndReap(once, cmd, proc)
}

// reapDisconnectedLocked reaps the resident backup helper process after its
// session disconnected, then clears the process/cmd/reapOnce fields. Unlike
// killAndReapLocked it waits before killing (see reapExiting). The caller
// must hold bh.mu. The returned channel closes once the process is gone.
func (bh *backupHelper) reapDisconnectedLocked() <-chan struct{} {
	proc, cmd, once := bh.takeProcessLocked()
	return reapExiting(once, cmd, proc, backupHelperExitGrace)
}

// takeProcessLocked detaches the resident helper process from bh, returning
// what a reap needs. The caller must hold bh.mu.
func (bh *backupHelper) takeProcessLocked() (*os.Process, *exec.Cmd, *sync.Once) {
	proc, cmd, once := bh.process, bh.cmd, bh.reapOnce
	bh.process = nil
	bh.cmd = nil
	bh.reapOnce = nil
	if once == nil {
		// Helper adopted without going through spawnBackupHelper (tests):
		// nothing else can hold a reference to it, so a fresh once is
		// equivalent to the spawned case.
		once = &sync.Once{}
	}
	return proc, cmd, once
}

// killAndReap kills a backup helper child and waits on it in the background
// so the OS releases its process-table entry. Without the wait the killed
// child stays a zombie for the whole lifetime of the (long-running) agent on
// POSIX, and repeated spawn-timeout / binary-swap / shutdown cycles leak
// PID-table entries (#5420).
//
// once makes this single-owner: whichever kill site gets there first kills
// and reaps, and any other site holding the same child is a no-op (see
// backupHelper.reapOnce -- a second concurrent exec.Cmd.Wait is a data race,
// not just a redundant call). The wait itself runs in its own goroutine
// because Kill is asynchronous and callers hold bh.mu (StopBackupHelperIfIdle
// holds it for its whole body), so they must not block on the child's exit.
func killAndReap(once *sync.Once, cmd *exec.Cmd, proc *os.Process) {
	if once == nil || proc == nil {
		return
	}
	once.Do(func() {
		// A kill that fails for any reason other than "already exited" means
		// the helper may still be running and holding the backup IPC socket:
		// the wait below then blocks until it eventually exits, so this log
		// line is the only signal an operator gets.
		if err := proc.Kill(); err != nil && !errors.Is(err, os.ErrProcessDone) {
			log.Warn("failed to kill backup helper", "pid", proc.Pid, "error", err.Error())
		}
		go func() {
			reportReap(cmd, proc, waitBackupHelper(cmd, proc))
		}()
	})
}

// reapExiting reaps a backup helper whose IPC session has already dropped. A
// disconnect almost always means the helper is exiting on its own -- its
// 30-minute idle timeout (cmd/breeze-backup/main.go commandLoop) or a crash
// -- so it waits first rather than killing: a kill would race the helper's
// own shutdown, and on Windows TerminateProcess on an already-exited child
// fails, which would log a spurious "failed to kill" warning on every idle
// cycle. Only a helper still running after grace (disconnected but hung) is
// killed; nothing else will ever do so once its fields have been cleared.
//
// once is shared with every other kill site for the same child, exactly as
// in killAndReap. Nothing here blocks the caller, which holds bh.mu.
//
// The returned channel closes once the process has been waited on, so a
// caller can make sure it is gone before starting work it must not overlap
// (redispatchQueuedBackupRuns). When another kill site already owns the reap
// (the once has fired) it is closed at once: that site killed the process.
func reapExiting(once *sync.Once, cmd *exec.Cmd, proc *os.Process, grace time.Duration) <-chan struct{} {
	exited := make(chan struct{})
	if once == nil || proc == nil {
		close(exited)
		return exited
	}
	owned := false
	once.Do(func() {
		owned = true
		go func() {
			defer close(exited)
			waited := make(chan error, 1)
			go func() { waited <- waitBackupHelper(cmd, proc) }()
			var err error
			select {
			case err = <-waited:
			case <-time.After(grace):
				log.Warn("disconnected backup helper still running, killing it", "pid", proc.Pid, "grace", grace)
				// Killing while Wait is in flight is the pattern
				// exec.CommandContext itself uses; os.Process makes it safe.
				if killErr := proc.Kill(); killErr != nil && !errors.Is(killErr, os.ErrProcessDone) {
					log.Warn("failed to kill backup helper", "pid", proc.Pid, "error", killErr.Error())
				}
				err = <-waited
			}
			reportReap(cmd, proc, err)
		}()
	})
	if !owned {
		close(exited)
	}
	return exited
}

// waitBackupHelper waits on a helper child so the OS releases its
// process-table entry, preferring exec.Cmd.Wait (which also releases the
// Cmd's own resources) when the Cmd is known.
func waitBackupHelper(cmd *exec.Cmd, proc *os.Process) error {
	if cmd != nil {
		return cmd.Wait()
	}
	_, err := proc.Wait()
	return err
}

// reportReap logs a failed reap and fires the test observation hook.
func reportReap(cmd *exec.Cmd, proc *os.Process, err error) {
	// A killed child always reports a non-zero exit (*exec.ExitError,
	// "signal: killed"), and a crashed one a non-zero status -- both are
	// expected. Anything else means the reap itself failed and the zombie
	// #5420 / #5980 are about may still be there, so it must not be
	// swallowed.
	var exitErr *exec.ExitError
	if err != nil && !errors.As(err, &exitErr) {
		log.Warn("failed to reap backup helper", "pid", proc.Pid, "error", err.Error())
	}
	if hook := backupHelperReapedHook.Load(); hook != nil {
		(*hook)(cmd, proc)
	}
}

// backupHelperReapedHook is a test-only observation point. It fires from the
// reaping goroutine once the killed helper has actually been waited on, which
// is what lets a test prove the child was reaped rather than left a zombie.
// Production never sets it.
var backupHelperReapedHook atomic.Pointer[func(*exec.Cmd, *os.Process)]

// ActiveBackupRunCount returns the number of backup_run commands the backup
// helper is currently tracking (see activeRuns on backupHelper) -- pending-
// ack, executing, and doomed entries all count, since the caller only needs
// "is something in flight for this helper right now". It is nil-safe: a
// broker that has never spawned a backup helper returns 0, so
// sendWatchdogStateSync (heartbeat) can call it unconditionally on every
// tick without a nil check of its own.
func (b *Broker) ActiveBackupRunCount() int {
	b.mu.RLock()
	bh := b.backup
	b.mu.RUnlock()
	if bh == nil {
		return 0
	}
	bh.mu.Lock()
	defer bh.mu.Unlock()
	return len(bh.activeRuns)
}

// StopBackupHelperIfIdle stops any resident backup helper process IF no
// backup run is currently in flight, reporting whether it did so (true) or
// deferred because a run is active (false). Used by the agent's backup-binary
// delivery paths (upgrade swap, reconcile) before replacing the on-disk
// breeze-backup binary: swapping the file out from under a job that's
// mid-upload would corrupt or kill it. The check-and-stop happens atomically
// under bh.mu, so a run cannot start in the gap between "no active runs" and
// "kill the process".
//
// A nil/never-spawned helper (nothing to stop) also returns true — there is
// nothing in the way of the swap.
func (b *Broker) StopBackupHelperIfIdle() bool {
	return b.StopBackupHelperIfIdleOrExpiredSeeds(time.Time{})
}

// StopBackupHelperIfIdleOrExpiredSeeds additionally permits seeds whose
// publication deadline has elapsed. A zero time retains the strict idle veto.
func (b *Broker) StopBackupHelperIfIdleOrExpiredSeeds(now time.Time) bool {
	b.mu.Lock()
	bh := b.backup
	b.mu.Unlock()
	if bh == nil {
		return true
	}

	bh.mu.Lock()
	defer bh.mu.Unlock()
	if len(bh.activeRuns) > 0 {
		if now.IsZero() {
			return false
		}
		for _, run := range bh.activeRuns {
			if run.seedGrace == 0 || run.seedUntil.IsZero() || now.Before(run.seedUntil) {
				return false
			}
		}
		// Keep the existing exactly-once owners. The old RecvLoop delivers
		// buffered results before its death report, even if a new helper
		// connects first. Redispatches still need the live registry's guard.
		if bh.session != nil {
			bh.session.retiredSeeds = bh.activeRuns
			bh.activeRuns = make(map[string]*backupRun)
			for id, run := range bh.session.retiredSeeds {
				if run.state == backupRunRedispatching {
					bh.activeRuns[id] = run
					delete(bh.session.retiredSeeds, id)
				}
			}
		}
	}
	if bh.process != nil {
		log.Info("stopping idle backup helper for binary swap", "pid", bh.process.Pid)
		bh.killAndReapLocked()
	}
	bh.session = nil
	return true
}

// ForwardBackupCommand sends a command to the backup helper and waits for the
// result. async, when true, tells the helper this is a backup_run request
// that should be acked immediately ({"started":true}) with the real result
// following later as an unsolicited backup_result envelope — callers must
// only set it when the connected server has advertised the backup_run_async
// capability (see websocket.Client.HasServerCapability), since an old server
// would otherwise parse the ack as a malformed terminal result.
func (b *Broker) ForwardBackupCommand(commandID, commandType string, payload []byte, timeout time.Duration, async bool, queueAsync ...bool) (*ipc.Envelope, error) {
	b.mu.RLock()
	bh := b.backup
	b.mu.RUnlock()

	var session *Session
	if bh != nil {
		bh.mu.Lock()
		session = bh.session
		bh.mu.Unlock()
	}

	if session == nil {
		return nil, fmt.Errorf("backup helper not connected")
	}

	req := backupipc.BackupCommandRequest{
		CommandID:   commandID,
		CommandType: commandType,
		Payload:     payload,
		TimeoutMs:   timeout.Milliseconds(),
		Async:       async,
		QueueAsync:  len(queueAsync) > 0 && queueAsync[0],
	}

	tracked := async && (commandType == backupRunCommandType || req.QueueAsync) && bh != nil
	if !tracked && seedGrace(req) == 0 {
		if commandType == "backup_restore" {
			wait, err := session.startCommandWithRestore(commandID, backupipc.TypeBackupCommand, req, &restoreWait{})
			if err != nil {
				return nil, err
			}
			return wait(timeout)
		}
		if isCancelableBackupVerification(commandType) {
			return forwardCancelableBackupVerification(session, req, timeout)
		}
		return session.SendCommand(commandID, backupipc.TypeBackupCommand, req, timeout)
	}

	return b.forwardTrackedBackupRun(bh, session, req, timeout, 0)
}

// forwardTrackedBackupRun sends an async backup workload to session and tracks
// it until its terminal result, the helper's death, or a failed admission.
// redispatches is how many times the run has already been re-sent after its
// helper session ended while it was queued (0 for a first dispatch).
// A synchronous seed stays pending until its single reply. The forwarder
// owns that reply even on disconnect and never promotes it to executing.
func (b *Broker) forwardTrackedBackupRun(bh *backupHelper, session *Session, req backupipc.BackupCommandRequest, timeout time.Duration, redispatches int) (*ipc.Envelope, error) {
	commandID := req.CommandID

	// Record BEFORE sending, not after. The helper's terminal result is
	// delivered by the RecvLoop goroutine and can land before this goroutine
	// resumes from SendCommand — recording afterwards would re-add a command
	// that already finished, and the next disconnect would then fail an
	// already-completed job (#2998 review). Recording first means every
	// dispatch of this command id is ordered after the entry exists.
	grace := seedGrace(req)
	bh.mu.Lock()
	// A caller may have fetched the old session just before the atomic stop.
	if session.retiredSeeds != nil && redispatches == 0 {
		bh.mu.Unlock()
		return nil, fmt.Errorf("backup helper not connected")
	}
	// Maintenance may have stopped a queued seed during helper respawn.
	// Do not replace its stop mark with a fresh admission.
	if redispatches > 0 && grace > 0 {
		if prior := bh.activeRuns[commandID]; prior != nil && !prior.seedUntil.IsZero() {
			delete(bh.activeRuns, commandID)
			bh.mu.Unlock()
			return nil, &backupRunTerminalError{msg: queuedRunLostFailure(session, true)}
		}
	}
	if bh.activeRuns == nil {
		bh.activeRuns = make(map[string]*backupRun)
	}
	bh.nextAdmission++
	run := &backupRun{
		state:        backupRunPendingAck,
		seedGrace:    grace,
		req:          req,
		timeout:      timeout,
		redispatches: redispatches,
		admitted:     bh.nextAdmission,
	}
	// Keep the admission's registry through the ack, even if an expired
	// seed drain retires this session in the meantime.
	runs := bh.activeRuns
	runs[commandID] = run
	bh.mu.Unlock()

	var env *ipc.Envelope
	var err error
	if grace > 0 {
		env, err = bh.sendSeedRun(session, run)
	} else {
		env, err = session.SendCommand(commandID, backupipc.TypeBackupCommand, req, timeout)
	}
	admitted, started := backupRunAdmission(env)

	// Nothing started: drop the entry. The forwarder's own error/failed-ack
	// return is what reports this command's failure, so the death path must
	// not report it a second time.
	// A synchronous seed owns its only reply even if its result body
	// happens to contain a started or queued field.
	if err != nil || !admitted || !req.Async {
		bh.mu.Lock()
		if runs[commandID] == run {
			delete(runs, commandID)
		}
		bh.mu.Unlock()
		// The agent closed the session while this forward awaited its ack
		// (the keepalive, #11044): say so, rather than the bare "session
		// closed" SendCommand returns, which classifies as nothing.
		if err != nil && session.CloseReason() != "" {
			return env, fmt.Errorf("%s: %w", backupSessionEndedError(session), err)
		}
		return env, err
	}

	// The helper confirmed the run. What happened to the entry in the meantime
	// decides who owns this command's outcome:
	//
	//   - gone: the terminal result already arrived (a run that finished or
	//     failed in microseconds) and the server has been told. Re-adding the
	//     id would strand a false failure for the next disconnect, and
	//     returning an error here would contradict a result already recorded.
	//     Stay silent.
	//   - doomed: the helper died while this run was still pending-ack. The
	//     death path deliberately did not report it, so this call must fail it.
	//   - otherwise: promote to executing, or to queued when the helper only
	//     admitted it to its execution queue and has not started it; the
	//     death path owns it from here.
	//
	// Those three answers are what make helper-death reporting exactly-once in
	// every interleaving of this goroutine and the RecvLoop goroutine.
	bh.mu.Lock()
	switch {
	case runs[commandID] != run:
		bh.mu.Unlock()
		return env, nil
	case run.state == backupRunDoomed && !started && !run.started:
		// The helper admitted the run to its queue, then its session ended
		// before this goroutine resumed: the run never started, exactly as a
		// queued run the death path finds (#12193). Same rules: re-send it
		// within the bound, otherwise it never started.
		if !bh.stopping && !run.stoppedForRestart && run.seedUntil.IsZero() && run.redispatches < maxBackupRunRedispatches {
			run.state = backupRunRedispatching
			bh.mu.Unlock()
			go b.redispatchQueuedBackupRuns(session, []string{commandID})
			return env, nil
		}
		delete(runs, commandID)
		stopping := bh.stopping || run.stoppedForRestart || !run.seedUntil.IsZero()
		bh.mu.Unlock()
		return env, &backupRunTerminalError{msg: queuedRunLostFailure(session, stopping)}
	case run.state == backupRunDoomed:
		delete(runs, commandID)
		stopping := bh.stopping || run.stoppedForRestart
		update := !run.seedUntil.IsZero() && !run.stoppedForRestart
		bh.mu.Unlock()
		if update {
			return env, &backupRunTerminalError{msg: seedStoppedForUpdateError}
		}
		return env, &backupRunTerminalError{msg: executingRunEndedError(session, stopping)}
	case started || run.started:
		run.state = backupRunExecuting
		bh.mu.Unlock()
		return env, nil
	default:
		run.state = backupRunQueued
		bh.mu.Unlock()
		return env, nil
	}
}

// Very large restores on slow links can run for days. Even uninterrupted
// progress must eventually release the command and its storage session.
const restoreMaxDuration = 7 * 24 * time.Hour

// restoreWait is private to one pending request on one helper session.
// Only the most recent completed counts are needed if the helper goes away.
type restoreWait struct {
	last         time.Time
	phaseCurrent map[string]int64
	processed    int64
	files        int
	bytes        int64
}

// observe runs under the owning session's mutex.
func (w *restoreWait) observe(p backupipc.BackupProgress) {
	// Current uses phase-specific units. Completed counts and
	// cumulative I/O never go backwards, even on a late frame.
	if w.phaseCurrent == nil || (p.FilesRestored != nil && *p.FilesRestored > w.files) {
		w.phaseCurrent = make(map[string]int64)
	}
	prior, seen := w.phaseCurrent[p.Phase]
	if !seen || p.Current > prior || p.BytesProcessed > w.processed ||
		(p.FilesRestored != nil && *p.FilesRestored > w.files) ||
		(p.BytesRestored != nil && *p.BytesRestored > w.bytes) {
		w.last = time.Now()
		w.phaseCurrent[p.Phase] = max(prior, p.Current)
		w.processed = max(w.processed, p.BytesProcessed)
		if p.FilesRestored != nil {
			w.files = max(w.files, *p.FilesRestored)
		}
		if p.BytesRestored != nil {
			w.bytes = max(w.bytes, *p.BytesRestored)
		}
	}
}

func (s *Session) awaitRestore(id string, ch chan *ipc.Envelope, done <-chan struct{}, idle time.Duration, w *restoreWait) (*ipc.Envelope, error) {
	start := time.Now()
	deadline := start.Add(restoreMaxDuration)
	remaining := min(idle, restoreMaxDuration)
	for {
		env, err := awaitResponse(ch, done, remaining)
		if err == nil {
			return env, nil
		}
		s.mu.Lock()
		snapshot := *w
		s.mu.Unlock()
		msg := "The backup helper disconnected during restore. Check the restored files before retrying."
		if errors.Is(err, ErrCommandTimeout) {
			// Progress never queues behind a slow waiter. Recompute only when
			// the previous idle window ends, even on very large manifests.
			untilLimit := time.Until(deadline)
			remaining = min(idle-time.Since(snapshot.last), untilLimit)
			if remaining > 0 {
				continue
			}
			reason := "restore idle"
			msg = fmt.Sprintf("No restore progress arrived for %s. Breeze requested a stop. Check the restored files before retrying.", idle)
			if untilLimit <= 0 {
				reason = "restore duration limit"
				msg = "The restore reached its limit of 7 days. Breeze requested a stop. Check the restored files and resume the remaining work."
			}
			if resp := s.abandonPending(id, backupipc.TypeBackupCommand, ch, reason, "elapsed", time.Since(start).String()); resp != nil {
				return resp, nil
			}
			go cancelTimedOutBackupCommand(s, id)
		}
		body, _ := json.Marshal(map[string]any{"status": "failed", "filesRestored": snapshot.files, "bytesRestored": snapshot.bytes, "error": msg})
		data, _ := json.Marshal(backupipc.BackupCommandResult{CommandID: id, Stderr: msg, Stdout: string(body), DurationMs: time.Since(start).Milliseconds()})
		return &ipc.Envelope{ID: id, Type: backupipc.TypeBackupResult, Payload: data}, nil
	}
}

// isCancelableBackupVerification limits timeout-driven helper cancellation
// to the long-running verification commands from #5860. Other synchronous
// backup commands retain their existing forwarding behaviour.
func isCancelableBackupVerification(commandType string) bool {
	switch commandType {
	case "backup_verify", "backup_test_restore":
		return true
	default:
		return false
	}
}

// forwardCancelableBackupVerification keeps the original request registered
// after a timeout, as a tombstone, so its eventual reply is consumed as a
// correlated response, not forwarded to the server as an unsolicited second
// terminal result. Nothing waits on the tombstone (#6106).
func forwardCancelableBackupVerification(session *Session, req backupipc.BackupCommandRequest, timeout time.Duration) (*ipc.Envelope, error) {
	env, err := session.sendCommandAbandoningLateReply(
		req.CommandID,
		backupipc.TypeBackupCommand,
		req,
		timeout,
	)
	if errors.Is(err, ErrCommandTimeout) {
		// Return the timeout to the command path immediately. Cancellation runs
		// independently so it cannot extend the server-visible command budget.
		go cancelTimedOutBackupCommand(session, req.CommandID)
	}
	return env, err
}

// cancelTimedOutBackupCommand asks the helper to cancel exactly the
// command that exceeded the agent-side budget. The helper's
// targeted backup_stop path waits for that command to unwind before replying.
func cancelTimedOutBackupCommand(session *Session, commandID string) {
	payload, err := json.Marshal(struct {
		JobID string `json:"jobId"`
	}{JobID: commandID})
	if err != nil {
		backupLog.Warn("failed to marshal timed-out backup cancellation",
			"commandId", commandID, "error", err.Error())
		return
	}

	stopID := fmt.Sprintf("%s-timeout-cancel-%d", commandID, time.Now().UnixNano())
	req := backupipc.BackupCommandRequest{
		CommandID:   stopID,
		CommandType: "backup_stop",
		Payload:     payload,
		TimeoutMs:   backupipc.BackupStopForwardTimeout.Milliseconds(),
	}

	env, err := session.SendCommand(
		stopID,
		backupipc.TypeBackupCommand,
		req,
		backupipc.BackupStopForwardTimeout,
	)
	if err != nil {
		backupLog.Warn("timed-out backup command cancellation failed",
			"commandId", commandID, "error", err.Error())
		return
	}

	var result backupipc.BackupCommandResult
	if err := json.Unmarshal(env.Payload, &result); err != nil {
		backupLog.Warn("invalid timed-out backup cancellation result",
			"commandId", commandID, "error", err.Error())
		return
	}
	if !result.Success {
		backupLog.Warn("timed-out backup command cancellation was rejected",
			"commandId", commandID, "error", result.Stderr)
		return
	}

	var state struct {
		Stopped bool `json:"stopped"`
		Drained bool `json:"drained"`
	}
	if err := json.Unmarshal([]byte(result.Stdout), &state); err != nil {
		backupLog.Warn("invalid timed-out backup cancellation state",
			"commandId", commandID, "error", err.Error())
		return
	}

	if state.Stopped && !state.Drained {
		backupLog.Warn("timed-out backup command still unwinding after cancellation",
			"commandId", commandID)
	}
}

// backupRunAdmission reports whether an async backup workload ack admitted the
// run (its terminal result follows unsolicited), and whether the helper
// started it right away ({"started":true}) rather than admitting it to its
// execution queue ({"queued":true}). It mirrors what the heartbeat forwarder
// does with the same envelope (forwardToBackupHelper): an ack it cannot parse,
// or one carrying Success=false, becomes the command's failure result there.
func backupRunAdmission(env *ipc.Envelope) (admitted, started bool) {
	if env == nil {
		return false, false
	}
	var ack backupipc.BackupCommandResult
	if err := json.Unmarshal(env.Payload, &ack); err != nil {
		return false, false
	}
	if !ack.Success {
		return false, false
	}
	var admission struct {
		Started bool `json:"started"`
		Queued  bool `json:"queued"`
	}
	// Older helpers may ignore Async/QueueAsync and return the synchronous
	// terminal result here. Only explicit admission has an unsolicited finish.
	if json.Unmarshal([]byte(ack.Stdout), &admission) != nil {
		return false, false
	}
	return admission.Started || admission.Queued, admission.Started
}

// noteBackupRunResult clears the in-flight run once its terminal result has
// been forwarded to the server, so a subsequent helper disconnect stays a
// no-op instead of reporting a second, contradictory result (#2998).
//
// Only the unsolicited terminal result reaches this: the async ack is a reply
// to the request envelope and is consumed by Session.HandleResponse, never
// reaching dispatchHelperMessage.
func (b *Broker) noteBackupRunResult(session *Session, env *ipc.Envelope) {
	b.mu.RLock()
	bh := b.backup
	b.mu.RUnlock()
	if bh == nil || env == nil {
		return
	}

	var result backupipc.BackupCommandResult
	if err := json.Unmarshal(env.Payload, &result); err != nil {
		// Unparseable here means unparseable in the heartbeat handler too, so
		// the server learns nothing from it — keep the run tracked so the
		// disconnect still reports a terminal failure.
		backupLog.Warn("unparseable terminal backup result, keeping run tracked",
			"error", err.Error())
		return
	}
	if result.CommandID == "" {
		return
	}

	bh.mu.Lock()
	runs := bh.activeRuns
	if session.retiredSeeds != nil {
		runs = session.retiredSeeds
	}
	run := runs[result.CommandID]
	stoppedForRestart := run != nil && run.stoppedForRestart
	delete(runs, result.CommandID)
	bh.mu.Unlock()

	if stoppedForRestart && !result.Success {
		recordRestartStop(env, result.Stderr)
	}
}

// StopBackupRunsForRestart asks the backup helper to stop every run it is
// tracking, with the job-targeted backup_stop (#13812): the agent is about to
// restart the machine. It returns how many runs it marked (and, with a live
// helper session, sent a stop), without waiting for them to drain; the caller
// polls the idle signal (StopBackupHelperIfIdle) for that, bounded by the
// helper's own drain.
//
// Each run is marked first, so its end is reported with the agent-restart text
// (backupStoppedByAgentError) when it ends by the stop: the helper's own
// "backup stopped…" result (recordRestartStop), or the helper's death when the
// restart takes it down before it drained. A run that completes or fails for
// another reason meanwhile keeps its own result.
//
// The marks are not withdrawn if the restart is then cancelled: the stop has
// already ended those runs. A run dispatched after this call is not marked or
// stopped; if it is still running when the bounded drain ends, the restart
// ends it and it is reported through the helper's shutdown notice (#13804).
func (b *Broker) StopBackupRunsForRestart() int {
	b.mu.RLock()
	bh := b.backup
	b.mu.RUnlock()
	if bh == nil {
		return 0
	}

	bh.mu.Lock()
	session := bh.session
	ids := make([]string, 0, len(bh.activeRuns))
	for id, run := range bh.activeRuns {
		run.stoppedForRestart = true
		ids = append(ids, id)
	}
	bh.mu.Unlock()
	if len(ids) == 0 {
		return 0
	}
	sort.Strings(ids)
	if session == nil {
		// The runs are already ending with their session; the marks decide how.
		backupLog.Warn("backup runs to stop for a restart have no helper session", "runs", len(ids))
		return len(ids)
	}
	for _, id := range ids {
		backupLog.Info("stopping a backup run for a restart", "commandId", id)
		go sendBackupStopForRestart(session, id)
	}
	return len(ids)
}

// sendBackupStopForRestart sends one job-targeted backup_stop. The helper
// joins the run's unwind for up to BackupStopDrainTimeout before it replies.
func sendBackupStopForRestart(session *Session, commandID string) {
	payload, err := json.Marshal(struct {
		JobID string `json:"jobId"`
	}{JobID: commandID})
	if err != nil {
		backupLog.Warn("failed to marshal backup_stop for a restart", "commandId", commandID, "error", err.Error())
		return
	}
	stopID := fmt.Sprintf("%s-restart-stop-%d", commandID, time.Now().UnixNano())
	req := backupipc.BackupCommandRequest{
		CommandID:   stopID,
		CommandType: "backup_stop",
		Payload:     payload,
		TimeoutMs:   backupipc.BackupStopForwardTimeout.Milliseconds(),
	}
	env, err := session.SendCommand(stopID, backupipc.TypeBackupCommand, req, backupipc.BackupStopForwardTimeout)
	if err != nil {
		backupLog.Warn("backup_stop for a restart failed", "commandId", commandID, "error", err.Error())
		return
	}
	var result backupipc.BackupCommandResult
	if err := json.Unmarshal(env.Payload, &result); err != nil {
		backupLog.Warn("unparseable backup_stop reply for a restart", "commandId", commandID, "error", err.Error())
		return
	}
	if !result.Success {
		backupLog.Warn("backup_stop for a restart was not accepted", "commandId", commandID, "stderr", result.Stderr)
		return
	}
	var state struct {
		Stopped bool `json:"stopped"`
		Drained bool `json:"drained"`
	}
	if err := json.Unmarshal([]byte(result.Stdout), &state); err != nil {
		backupLog.Warn("unexpected backup_stop reply for a restart", "commandId", commandID, "error", err.Error())
		return
	}
	if state.Stopped && !state.Drained {
		backupLog.Warn("backup run still unwinding after backup_stop for a restart", "commandId", commandID)
	}
}

// recordRestartStop rewrites the failure of a run stopped for a restart to the
// agent-restart text (#13804's cause and wording), keeping the helper's own
// detail after it. Only the helper's stop is rewritten ("backup stopped…"): a
// run that failed for another reason meanwhile keeps its own failure. Only the
// stderr member is replaced, so the job body in stdout travels as it was.
func recordRestartStop(env *ipc.Envelope, stderr string) {
	stderr = strings.TrimSpace(stderr)
	if !strings.HasPrefix(strings.ToLower(stderr), "backup stopped") ||
		strings.HasPrefix(stderr, backupStoppedByAgentError) {
		return
	}
	text := backupStoppedByAgentError
	if !strings.EqualFold(stderr, "backup stopped") {
		text += " (" + stderr + ")"
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(env.Payload, &fields); err != nil {
		backupLog.Warn("could not record a restart stop on a backup result; it keeps the helper's text",
			"error", err.Error())
		return
	}
	encoded, _ := json.Marshal(text) // a string always marshals
	fields["stderr"] = encoded
	payload, err := json.Marshal(fields)
	if err != nil {
		backupLog.Warn("failed to record a restart stop on a backup result", "error", err.Error())
		return
	}
	env.Payload = payload
}
