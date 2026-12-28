package sessionbroker

import (
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
)

type helperState string

const (
	helperStarting  helperState = "starting"
	helperConnected helperState = "connected"
	helperStopping  helperState = "stopping"
	helperExited    helperState = "exited"
	// helperTerminated: the process was terminated on purpose, to be replaced,
	// and Windows has not finished ending it (a thread may still be inside a
	// driver call). It leaves this state only when the process is gone
	// (noteExit), and its replacement starts then. Until then it blocks a new
	// helper, it is not a helper that is slow to start, and nothing terminates
	// it again.
	helperTerminated helperState = "terminated"
)

type trackedHelper struct {
	key            HelperKey
	process        helperProcess
	generation     uint64
	state          helperState
	launchedAt     time.Time
	retryCount     int
	lastFailure    time.Time
	fatalExitUntil time.Time
	executablePath string
	commandMode    string
	done           chan struct{}
	exitCode       int
	brokerSession  *Session
	doneOnce       sync.Once

	// exitProven: a replacement will start when this process is gone, so a
	// failed wait must not be recorded as its exit. Under the registry's lock.
	exitProven bool

	// recycle says why the process was terminated to be replaced; nil
	// otherwise. Set under the registry's lock.
	recycle *helperRecycle
}

type helperRegistry struct {
	mu         sync.Mutex
	next       uint64
	current    map[HelperKey]*trackedHelper
	generation map[uint64]*trackedHelper
}

func newHelperRegistry() *helperRegistry {
	return &helperRegistry{
		current:    make(map[HelperKey]*trackedHelper),
		generation: make(map[uint64]*trackedHelper),
	}
}

func (r *helperRegistry) newEntryLocked(key HelperKey, previous *trackedHelper) *trackedHelper {
	r.next++
	entry := &trackedHelper{
		key:        key,
		generation: r.next,
		state:      helperStarting,
		done:       make(chan struct{}),
		exitCode:   -1,
	}
	if previous != nil {
		entry.retryCount = previous.retryCount
		entry.lastFailure = previous.lastFailure
		entry.fatalExitUntil = previous.fatalExitUntil
	}
	r.current[key] = entry
	r.generation[entry.generation] = entry
	return entry
}

func (r *helperRegistry) reserve(key HelperKey, now time.Time) (uint64, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	previous := r.current[key]
	if previous != nil {
		if previous.state == helperStarting || previous.state == helperStopping || previous.state == helperTerminated {
			return 0, false
		}
		if previous.process != nil {
			alive, err := previous.process.Alive()
			if err != nil {
				// Unknown liveness: refuse the reservation. A duplicate helper
				// racing the original over DXGI capture is worse than no helper.
				log.Warn("lifecycle: helper liveness unknown; refusing respawn", "helperKey", key.String(), "pid", previous.process.ProcessID(), "error", err.Error())
				return 0, false
			}
			if alive {
				return 0, false
			}
		}
		if !previous.fatalExitUntil.IsZero() && now.Before(previous.fatalExitUntil) {
			return 0, false
		}
		if previous.retryCount >= maxSpawnRetries {
			return 0, false
		}
		if previous.retryCount > 0 {
			backoff := time.Duration(1<<uint(previous.retryCount)) * time.Second
			if backoff > maxBackoff {
				backoff = maxBackoff
			}
			if now.Sub(previous.lastFailure) < backoff {
				return 0, false
			}
		}
	}
	entry := r.newEntryLocked(key, previous)
	entry.retryCount++
	entry.lastFailure = now
	return entry.generation, true
}

func (r *helperRegistry) attach(key HelperKey, process helperProcess, executablePath, commandMode string) uint64 {
	r.mu.Lock()
	entry := r.newEntryLocked(key, r.current[key])
	entry.process = process
	entry.launchedAt = time.Now()
	entry.executablePath = executablePath
	entry.commandMode = commandMode
	r.mu.Unlock()
	return entry.generation
}

func (r *helperRegistry) attachReserved(key HelperKey, generation uint64, process helperProcess, commandMode string) (*trackedHelper, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	entry := r.current[key]
	if entry == nil || entry.generation != generation || entry.state != helperStarting {
		return nil, false
	}
	entry.process = process
	entry.launchedAt = time.Now()
	entry.executablePath = process.ExecutablePath()
	entry.commandMode = commandMode
	return entry, true
}

func (r *helperRegistry) noteSpawnFailure(key HelperKey, generation uint64) {
	r.mu.Lock()
	entry := r.generation[generation]
	if entry != nil && entry.key == key {
		entry.state = helperExited
		entry.doneOnce.Do(func() { close(entry.done) })
		delete(r.generation, generation)
	}
	r.mu.Unlock()
}

// noteExit records that a helper process is gone. wasTerminated reports that it
// had been terminated to be replaced, so the caller must start the replacement.
func (r *helperRegistry) noteExit(key HelperKey, generation uint64, exitCode int) (wasTerminated bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.noteExitLocked(key, generation, exitCode)
}

// noteWaitFailed says what a failed wait for entry's process means. retry: the
// process is to be replaced, so its exit must be proven; wait again. Otherwise
// the entry is given up like an exited one, in the same step, so that a
// replacement cannot come to rely on it in between.
func (r *helperRegistry) noteWaitFailed(entry *trackedHelper) (retry bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if entry.exitProven {
		return true
	}
	r.noteExitLocked(entry.key, entry.generation, -1)
	return false
}

func (r *helperRegistry) noteExitLocked(key HelperKey, generation uint64, exitCode int) (wasTerminated bool) {
	entry := r.generation[generation]
	if entry == nil || entry.key != key {
		return false
	}
	wasTerminated = entry.state == helperTerminated
	entry.exitCode = exitCode
	entry.state = helperExited
	entry.brokerSession = nil
	if exitCode == helperFatalExitCode {
		entry.fatalExitUntil = time.Now().Add(fatalCooldown)
	}
	entry.doneOnce.Do(func() { close(entry.done) })
	delete(r.generation, generation)
	if current := r.current[key]; current != entry {
		// A newer generation owns the one-process slot.
	} else {
		r.current[key] = entry
	}
	return wasTerminated
}

// markTerminated records that entry's process was terminated to be replaced.
// If the process is gone already, only the reason is recorded.
func (r *helperRegistry) markTerminated(entry *trackedHelper, recycle *helperRecycle) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if entry.recycle == nil {
		entry.recycle = recycle
	}
	if entry.state != helperExited {
		entry.state = helperTerminated
	}
}

// adopt tracks a connected helper this manager did not spawn, so that its exit
// can be waited for. It fails when the slot belongs to a process that is not
// known to be gone. previous is what release restores.
func (r *helperRegistry) adopt(key HelperKey, process helperProcess, session *Session) (entry, previous *trackedHelper, ok bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	previous = r.current[key]
	if previous != nil && previous.state != helperExited {
		return nil, nil, false
	}
	entry = r.newEntryLocked(key, previous)
	entry.process = process
	entry.launchedAt = time.Now()
	entry.executablePath = process.ExecutablePath()
	entry.commandMode = "adopted"
	entry.exitProven = true
	entry.state = helperConnected
	entry.brokerSession = session
	return entry, previous, true
}

// release undoes adopt.
func (r *helperRegistry) release(entry, previous *trackedHelper) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.generation, entry.generation)
	if r.current[entry.key] != entry {
		return
	}
	if previous == nil {
		delete(r.current, entry.key)
		return
	}
	r.current[entry.key] = previous
}

// noteExitUnknown records that a helper's Wait failed, so whether it exited —
// and with what code — is unknown. It deliberately does NOT set helperExited:
// that state hides the entry from keys() and makes beginStop drop it without
// terminating, which would strand a live process. Leaving the entry in its
// current state lets startupExpired or the next stopKey deal with it.
func (r *helperRegistry) noteExitUnknown(key HelperKey, generation uint64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	entry := r.generation[generation]
	if entry == nil || entry.key != key {
		return
	}
	entry.doneOnce.Do(func() { close(entry.done) })
	delete(r.generation, generation)
}

func (r *helperRegistry) detach(key HelperKey, generation uint64) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	entry := r.current[key]
	if entry == nil || entry.generation != generation {
		return false
	}
	if entry.process != nil {
		alive, err := entry.process.Alive()
		if err != nil || alive {
			// Unknown or alive: keep the entry so the caller retries rather
			// than dropping a process it never confirmed dead.
			return false
		}
	}
	delete(r.current, key)
	return true
}

// beginStop claims key's helper for a stop, or returns nil when there is
// nothing left to do: no process, another stop at work, or a process that was
// already terminated and that only Windows can still end.
func (r *helperRegistry) beginStop(key HelperKey) *trackedHelper {
	r.mu.Lock()
	defer r.mu.Unlock()
	entry := r.current[key]
	if entry == nil {
		return nil
	}
	if entry.state == helperExited {
		delete(r.current, key)
		return nil
	}
	if entry.state == helperStopping || entry.state == helperTerminated {
		return nil
	}
	entry.state = helperStopping
	return entry
}

func (r *helperRegistry) markConnected(key HelperKey, pid uint32, session *Session) {
	r.mu.Lock()
	defer r.mu.Unlock()
	entry := r.current[key]
	if entry == nil || entry.process == nil || entry.process.ProcessID() != pid || entry.state == helperStopping || entry.state == helperTerminated {
		return
	}
	entry.state = helperConnected
	entry.retryCount = 0
	entry.lastFailure = time.Time{}
	entry.brokerSession = session
}

func (r *helperRegistry) markSessionClosed(key HelperKey, session *Session) {
	r.mu.Lock()
	defer r.mu.Unlock()
	entry := r.current[key]
	if entry == nil || entry.brokerSession != session {
		return
	}
	entry.brokerSession = nil
	if entry.state == helperTerminated {
		return // the exit is waited for, not a reconnect
	}
	if entry.process == nil {
		entry.state = helperExited
		return
	}
	alive, err := entry.process.Alive()
	if err != nil || alive {
		entry.state = helperStarting
		// Restart the startup window: this helper connected once, so it gets a
		// full timeout to reconnect before startupExpired recycles it.
		entry.launchedAt = time.Now()
	} else {
		entry.state = helperExited
	}
}

// startupExpired reports whether key's helper was launched but never reached
// IPC within timeout. It replaces the KillStaleHelpers path this branch deleted:
// a CreateProcessAsUser that "succeeds" and then crashes or hangs before
// connecting is still a lifecycle failure, and without this the helperStarting
// entry blocks reserve forever while nothing ever terminates the process.
//
// launchedAt is set by attach/attachReserved and restarted by markSessionClosed,
// so a long-lived helper whose IPC drops gets a fresh window rather than being
// recycled on the next tick.
func (r *helperRegistry) startupExpired(key HelperKey, now time.Time, timeout time.Duration) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	entry := r.current[key]
	if entry == nil || entry.state != helperStarting || entry.launchedAt.IsZero() {
		return false
	}
	return now.Sub(entry.launchedAt) >= timeout
}

func (r *helperRegistry) clearFatal(sessionID uint32) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, role := range []ipc.HelperRole{ipc.HelperRoleSystem, ipc.HelperRoleUser} {
		if entry := r.current[HelperKey{WindowsSessionID: sessionID, Role: role}]; entry != nil {
			entry.fatalExitUntil = time.Time{}
		}
	}
}

func (r *helperRegistry) processID(key HelperKey) uint32 {
	r.mu.Lock()
	defer r.mu.Unlock()
	if entry := r.current[key]; entry != nil && entry.process != nil {
		return entry.process.ProcessID()
	}
	return 0
}

// claimForRecycle returns key's current entry when it is the process with pid,
// and has its exit proven from now on. An entry that is already exited does not
// count, although its helper is connected: the wait for it failed.
func (r *helperRegistry) claimForRecycle(key HelperKey, pid uint32) *trackedHelper {
	r.mu.Lock()
	defer r.mu.Unlock()
	entry := r.current[key]
	if entry == nil || entry.process == nil || entry.process.ProcessID() != pid || entry.state == helperExited {
		return nil
	}
	entry.exitProven = true
	return entry
}

// successorStarting reports whether a newer entry than entry holds its slot.
func (r *helperRegistry) successorStarting(entry *trackedHelper) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	current := r.current[entry.key]
	return current != nil && current != entry && current.state != helperExited
}

func (r *helperRegistry) keys() []HelperKey {
	r.mu.Lock()
	defer r.mu.Unlock()
	keys := make([]HelperKey, 0, len(r.current))
	for key, entry := range r.current {
		if entry.state != helperExited {
			keys = append(keys, key)
		}
	}
	return keys
}

func (r *helperRegistry) len() int {
	return len(r.keys())
}

// helperDiagnosis is a point-in-time snapshot of why a key's helper might not
// be coming up, for typed spawn-wait reporting.
type helperDiagnosis struct {
	tracked          bool
	state            helperState
	fatalUntil       time.Time
	retriesExhausted bool
}

func (r *helperRegistry) diagnose(key HelperKey, now time.Time) helperDiagnosis {
	r.mu.Lock()
	defer r.mu.Unlock()
	entry := r.current[key]
	if entry == nil {
		return helperDiagnosis{}
	}
	return helperDiagnosis{
		tracked:          true,
		state:            entry.state,
		fatalUntil:       entry.fatalExitUntil,
		retriesExhausted: entry.retryCount >= maxSpawnRetries && entry.state == helperExited,
	}
}
