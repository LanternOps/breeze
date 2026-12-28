// Package flashguard is the durable critical section around a BIOS or firmware
// install. Nothing may interrupt a flash: a reboot, a shutdown or an agent
// replacement mid-write can leave a machine that does not boot.
//
// A flash calls Enter. Every path that can take the machine or the agent down
// calls AdmitPowerAction and holds its admission through the OS invocation. The
// two conflict on one lock, so a flash cannot start between a power action's
// check and its `shutdown`, and a power action cannot start during a flash.
//
// The state is on disk because the watchdog is a separate process and a section
// has to survive an agent restart. The lock is an OS file lock for the same
// reason: it spans processes and the kernel releases it if the holder dies.
// Every section ends by itself after at most MaxTTL, so a crash cannot block
// reboots forever. Before that, a section ends when every process recorded as
// its owner has exited (the agent, and each vendor tool it started), checked
// against the OS rather than assumed, and when the machine has restarted since
// it began (#14541).
//
// A section can be turned into a restart hold once its install has staged
// firmware that applies at the next restart. A hold admits restarts and nothing
// else, and ends at the restart, when the restart plan is cancelled, or at its
// own TTL.
//
// With no section open this package changes nothing about a power action except
// a file lock around it. If that lock cannot be taken at all the action proceeds,
// though a section recorded on disk still refuses it.
package flashguard

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/logging"
	"github.com/breeze-rmm/agent/internal/procident"
	"github.com/breeze-rmm/agent/internal/securefs"
)

var log = logging.L("flashguard")

const (
	// MaxTTL is the longest a section can last, however it was requested and
	// whatever the file says.
	MaxTTL = 3 * time.Hour

	// CountdownSlack is added to a noted OS countdown. The machine does not
	// stop at the instant the countdown ends, and a flash must not start in
	// the gap.
	CountdownSlack = 5 * time.Minute

	// maxNotedCountdown is the longest a noted countdown can plausibly run: the
	// 24-hour ceiling on a shutdown delay, plus the slack. Anything further out
	// came from a clock that moved, and is ignored.
	maxNotedCountdown = 24*time.Hour + CountdownSlack

	// clockSkewAllowance is how far ahead of now a section's start can be and
	// still be honoured. Past it the clock was wound back, and the section
	// would otherwise hold reboots for as long as it was wound.
	clockSkewAllowance = 10 * time.Minute

	sectionFile   = "section.json"
	countdownFile = "countdown.json"
	lockFile      = "guard.lock"

	maxStateFileBytes = 4096

	// RestartHandoffHold is how long HoldFor keeps an admission after a restart
	// has been handed to another process. The hand-off returns before the
	// restart: on Windows a detached helper waits, then restarts the service.
	// Long enough for any service stop; short enough that a restart which never
	// comes does not refuse flashes for long.
	RestartHandoffHold = 5 * time.Minute

	defaultLockWait     = 5 * time.Second
	defaultWaitPoll     = 5 * time.Second
	enterLockWait       = 250 * time.Millisecond
	lockRetryInterval   = 5 * time.Millisecond
	defaultGuardDirName = "flashguard"
)

var (
	// ErrPowerActionPending is returned by Enter when an OS shutdown countdown
	// is armed or a power action is executing. The flash has not started.
	ErrPowerActionPending = errors.New("a power action is pending")
	// ErrFlashInProgress is returned to a power action during a section.
	ErrFlashInProgress = errors.New("a firmware update is in progress")
	// ErrSectionActive is returned by Enter when another section is open.
	ErrSectionActive = errors.New("another firmware update section is active")
)

// RestartActions are the power actions a restart hold admits: each restarts
// the machine, which is what applies staged firmware. A shutdown, safe-mode
// restart, agent replacement or uninstall is still held. The names are the ones
// their callers pass to AdmitPowerAction (callers_test.go).
var RestartActions = []string{"scheduled_reboot", "reboot", "force_reboot"}

// Section describes one open critical section.
type Section struct {
	Kind      string    `json:"kind"`
	CommandID string    `json:"commandId"`
	StartedAt time.Time `json:"startedAt"`
	ExpiresAt time.Time `json:"expiresAt"`
	// Owners are the processes the section belongs to: the agent that entered
	// it and every process it started inside it. When all of them have exited
	// the section ends. A section with none (written before owners were
	// recorded, or when the agent could not identify itself) keeps the TTL rule.
	Owners []procident.Ref `json:"owners,omitempty"`
	// Spawning is set while a process is being started whose id is not
	// recorded yet. The owner check is off until it is.
	Spawning bool `json:"spawning,omitempty"`
	// AwaitingRestart marks a restart hold: the install has ended and staged
	// firmware that applies at the next restart.
	AwaitingRestart bool `json:"awaitingRestart,omitempty"`
	// UptimeAtStart and BootID are the machine's uptime and boot id when the
	// section began (or the hold was set). A different boot id, or with none a
	// lower uptime, means the machine restarted since. Zero and "" mean unread.
	UptimeAtStart time.Duration `json:"uptimeAtStart,omitempty"`
	BootID        string        `json:"bootId,omitempty"`
	// Detached marks a run whose installs run outside the processes it starts
	// (Dell: under Dell's own service). Once a tool has started, the owners
	// exiting does not end the section, since the tool may have been killed
	// while the service still writes; the agent ends it when it reads the
	// finished run (ReleaseFinished or HoldForRestart), or the restart or TTL.
	Detached bool `json:"detached,omitempty"`
	// ToolStarted records that a process was started inside the section.
	ToolStarted bool `json:"toolStarted,omitempty"`
}

// Guard is one view of the on-disk state. All of its answers come from the
// state directory, so two Guards on the same directory agree.
type Guard struct {
	dir      string
	now      func() time.Time
	lockWait time.Duration
	waitPoll time.Duration
	waitMax  time.Duration

	probeMu sync.Mutex
	probe   func() bool

	// noteMu makes NoteCountdown's read-compare-write atomic within a process.
	// Its callers hold only a shared admission, so the file lock cannot.
	noteMu sync.Mutex

	// warnMu and lastWarn keep a condition that persists, such as a corrupt
	// state file, to one warning: it is read on every heartbeat.
	warnMu   sync.Mutex
	lastWarn string

	// self and alive identify processes for the owner check; uptime tells a
	// restart. Each is replaced in tests.
	self   func() (procident.Ref, error)
	alive  func(procident.Ref) (bool, error)
	uptime func() (time.Duration, error)
	bootID func() string
}

// Option adjusts a Guard built by New.
type Option func(*Guard)

// WithClock replaces the wall clock.
func WithClock(now func() time.Time) Option { return func(g *Guard) { g.now = now } }

// WithLockWait bounds how long an admission waits out a momentary exclusive
// holder of the lock.
func WithLockWait(d time.Duration) Option { return func(g *Guard) { g.lockWait = d } }

// WithWaitTiming sets how often WaitForPowerAction re-checks and when it gives up.
func WithWaitTiming(poll, ceiling time.Duration) Option {
	return func(g *Guard) { g.waitPoll, g.waitMax = poll, ceiling }
}

// WithProcessChecks replaces how the guard names its own process and tells
// whether an owner still runs.
func WithProcessChecks(self func() (procident.Ref, error), alive func(procident.Ref) (bool, error)) Option {
	return func(g *Guard) { g.self, g.alive = self, alive }
}

// WithUptime replaces the machine uptime reader.
func WithUptime(uptime func() (time.Duration, error)) Option {
	return func(g *Guard) { g.uptime = uptime }
}

// WithBootID replaces the boot id reader.
func WithBootID(bootID func() string) Option {
	return func(g *Guard) { g.bootID = bootID }
}

// New returns a Guard keeping its state in dir. dir must be absolute: the agent
// and the watchdog have to agree on it, so a relative one is refused when the
// guard is used (Enter fails, admission fails open). Non-positive timings and a
// nil clock fall back to the defaults.
func New(dir string, opts ...Option) *Guard {
	g := &Guard{
		dir:      dir,
		now:      time.Now,
		lockWait: defaultLockWait,
		waitPoll: defaultWaitPoll,
		waitMax:  MaxTTL,
		self:     procident.Self,
		alive:    procident.Alive,
		uptime:   procident.Uptime,
		bootID:   procident.BootID,
	}
	for _, opt := range opts {
		opt(g)
	}
	if g.now == nil {
		g.now = time.Now
	}
	if g.lockWait <= 0 {
		g.lockWait = defaultLockWait
	}
	if g.waitPoll <= 0 {
		g.waitPoll = defaultWaitPoll
	}
	if g.waitMax <= 0 {
		g.waitMax = MaxTTL
	}
	return g
}

// HoldFor releases an admission after d instead of now. It is for a power action
// that hands its restart to another process and returns before the restart
// happens.
//
// The admission is kept in handoffHolds until then. An unreachable admission is
// closed by the garbage collector, and since Go 1.23 an unreferenced timer is
// collectable too, so the timer alone would not keep it alive.
func HoldFor(done func(), d time.Duration) {
	handoffMu.Lock()
	handoffSeq++
	id := handoffSeq
	handoffHolds[id] = done
	handoffMu.Unlock()
	time.AfterFunc(d, func() {
		handoffMu.Lock()
		delete(handoffHolds, id)
		handoffMu.Unlock()
		done()
	})
}

// ReleaseAfterHandoff releases done now if the restart was not handed off, and
// after RestartHandoffHold if it was.
func ReleaseAfterHandoff(done func(), handedOff bool) {
	if handedOff {
		HoldFor(done, RestartHandoffHold)
		return
	}
	done()
}

var (
	handoffMu    sync.Mutex
	handoffSeq   uint64
	handoffHolds = map[uint64]func(){}
)

// warnOnce logs msg unless the same key was the last thing warned about.
func (g *Guard) warnOnce(key, msg string, args ...any) {
	g.warnMu.Lock()
	repeat := g.lastWarn == key
	g.lastWarn = key
	g.warnMu.Unlock()
	if !repeat {
		log.Warn(msg, args...)
	}
}

var errRelativeDir = errors.New("flashguard: state directory must be absolute")

var (
	defaultOnce  sync.Once
	defaultGuard *Guard
	override     atomic.Pointer[Guard]
)

// Default returns the process-wide Guard, with its state under the agent's data
// directory. The directory is resolved on first use, so a process that never
// reaches a power path never touches it.
func Default() *Guard {
	if g := override.Load(); g != nil {
		return g
	}
	defaultOnce.Do(func() {
		defaultGuard = New(filepath.Join(config.GetDataDir(), defaultGuardDirName))
	})
	return defaultGuard
}

// SetDefault makes g the process-wide Guard until the returned function runs.
// It exists so a test of a wired path never touches the real data directory.
// Tests that use it must not run in parallel with each other.
func SetDefault(g *Guard) (restore func()) {
	previous := override.Swap(g)
	return func() { override.Store(previous) }
}

// SetCountdownProbe registers a check for an OS shutdown countdown that only its
// owner can see. Enter refuses while it returns true. It runs with the guard's
// exclusive lock held, so it must not call back into the Guard.
func (g *Guard) SetCountdownProbe(probe func() bool) {
	g.probeMu.Lock()
	defer g.probeMu.Unlock()
	g.probe = probe
}

func (g *Guard) countdownArmed() bool {
	g.probeMu.Lock()
	probe := g.probe
	g.probeMu.Unlock()
	if probe != nil && probe() {
		return true
	}
	var noted notedCountdown
	err := g.readJSON(countdownFile, &noted)
	now := g.now()
	switch {
	case err == nil:
		if g.restartedSince(noted.UptimeAtNote, noted.BootID) {
			// The countdown has fired: the machine restarted after it was noted
			// (#14541). Callers hold the exclusive lock.
			g.removeStale(countdownFile, "cleared a noted shutdown countdown: the machine has restarted since")
			return false
		}
		return now.Before(noted.Until) && noted.Until.Sub(now) <= maxNotedCountdown
	case errors.Is(err, fs.ErrNotExist):
		return false
	}
	// A countdown file that exists but cannot be read may be a reboot about to
	// happen. Enter fails closed, so it counts as armed for as long as any noted
	// countdown could run from when the file was written.
	info, statErr := os.Lstat(filepath.Join(g.dir, countdownFile))
	if statErr != nil {
		if !errors.Is(statErr, fs.ErrNotExist) {
			g.warnOnce("countdown-stat:"+statErr.Error(), "could not inspect the noted shutdown countdown", "error", statErr.Error())
		}
		return false
	}
	armedUntil := info.ModTime().Add(maxNotedCountdown)
	if !now.Before(armedUntil) {
		return false
	}
	g.warnOnce("countdown:"+info.ModTime().String(), "noted shutdown countdown is unreadable; refusing firmware updates until it ages out",
		"error", err.Error(), "until", armedUntil)
	return true
}

// Enter opens a section lasting ttl, capped at MaxTTL. It fails closed: if the
// section cannot be recorded it returns an error and the flash must not start.
//
// release ends the section. It is safe to call more than once, and it does not
// disturb a newer section if this one has already expired.
func (g *Guard) Enter(kind, commandID string, ttl time.Duration) (release func() error, err error) {
	if kind == "" || commandID == "" {
		return nil, errors.New("flashguard: a section needs a kind and a command id")
	}
	if ttl <= 0 {
		return nil, errors.New("flashguard: a section needs a positive ttl")
	}
	if ttl > MaxTTL {
		ttl = MaxTTL
	}
	lock, err := g.acquire(lockExclusive, enterLockWait)
	if err != nil {
		if errors.Is(err, errLockBusy) {
			return nil, ErrPowerActionPending
		}
		return nil, fmt.Errorf("flashguard: take lock: %w", err)
	}
	defer lock.release()

	if s, state := g.readSection(); state == sectionActive {
		return nil, fmt.Errorf("%w: %s", ErrSectionActive, s.describe())
	}
	if g.countdownArmed() {
		return nil, ErrPowerActionPending
	}
	now := g.now()
	section := Section{Kind: kind, CommandID: commandID, StartedAt: now, ExpiresAt: now.Add(ttl), UptimeAtStart: g.readUptime(), BootID: g.readBootID()}
	if self, err := g.self(); err == nil && self.PID > 0 {
		section.Owners = []procident.Ref{self}
	} else {
		// Without an owner the section keeps the TTL rule; it still holds.
		log.Warn("could not identify the agent process; the firmware update section ends only at its TTL", "error", errString(err))
	}
	if err := g.writeJSON(sectionFile, section); err != nil {
		return nil, fmt.Errorf("flashguard: record section: %w", err)
	}
	log.Info("firmware update section entered", "kind", kind, "commandId", commandID, "expiresAt", section.ExpiresAt)

	var once sync.Once
	var releaseErr error
	return func() error {
		once.Do(func() { releaseErr = g.release(section) })
		return releaseErr
	}, nil
}

// release removes section unless the file now holds a different one. A failure
// leaves the file for expiry to clear, which only delays reboots by at most the
// section's remaining TTL.
func (g *Guard) release(section Section) error {
	lock, err := g.acquire(lockExclusive, g.lockWait)
	if err != nil {
		return fmt.Errorf("flashguard: take lock to release: %w", err)
	}
	defer lock.release()
	var current Section
	if err := g.readJSON(sectionFile, &current); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("flashguard: read section to release: %w", err)
	}
	// A restart hold outlives the install that set it: only the restart, a
	// cancelled plan or the TTL ends it, never the install's own release.
	if !current.sameAs(section) || current.AwaitingRestart {
		return nil
	}
	if err := g.removeState(sectionFile); err != nil {
		return fmt.Errorf("flashguard: remove section: %w", err)
	}
	log.Info("firmware update section released", "kind", section.Kind, "commandId", section.CommandID)
	return nil
}

// Active reports the open section. A section past its expiry, or one that has
// ended (its owners exited, or the machine restarted), counts as inactive and is
// cleared.
func (g *Guard) Active() (Section, bool) {
	s, state := g.readSection()
	switch state {
	case sectionActive:
		return s, true
	case sectionExpired, sectionEnded:
		g.clearExpired()
	}
	return Section{}, false
}

// clearExpired removes an expired section under the exclusive lock and after a
// re-read, so it can never remove a section entered since the first read. The
// file is only tidied here: expiry already made it inactive, so a busy lock
// simply leaves it for a later call.
func (g *Guard) clearExpired() {
	lock, err := g.acquire(lockExclusive, 0)
	if err != nil {
		return
	}
	defer lock.release()
	s, state := g.readSection()
	if state != sectionExpired && state != sectionEnded {
		return
	}
	if err := g.removeState(sectionFile); err != nil {
		log.Warn("could not clear an expired firmware update section", "error", err.Error())
		return
	}
	switch {
	case state == sectionExpired:
		log.Warn("cleared an expired firmware update section; the install overran or the agent stopped during it",
			"kind", s.Kind, "commandId", s.CommandID)
	case g.restartedSince(s.UptimeAtStart, s.BootID):
		log.Info("cleared a firmware update section: the machine has restarted since it began",
			"kind", s.Kind, "commandId", s.CommandID, "restartHold", s.AwaitingRestart)
	default:
		log.Warn("released a firmware update section whose processes have all exited",
			"kind", s.Kind, "commandId", s.CommandID)
	}
}

// AdmitPowerAction asks to take the machine or the agent down. On success the
// caller holds its admission until it calls done, which it must do only after
// the OS invocation returns; Enter is refused for that whole time. done is safe
// to call more than once. A caller whose restart happens in another process after
// it returns passes done to HoldFor rather than dropping it: an unreachable
// admission is closed by the garbage collector.
//
// During a section it returns ErrFlashInProgress and a nil done.
//
// If the lock cannot be taken at all, the lock is skipped and a section recorded
// on disk still refuses the action. Enter fails closed on the same error, so an
// agent with a broken data directory keeps the reboots it had before this guard.
//
// The lock is not fair. Nobody queues on it: every holder takes it by retrying a
// non-blocking attempt, so a contender in a tight loop can keep out one that polls.
// Back-to-back sections can refuse every admission, and overlapping admissions can
// refuse every Enter, for as long as the loop lasts. That only delays the loser,
// which is told so; the two never overlap. Fairness is not worth having here: a
// section is one firmware install, an admission is one power action, and a caller
// that must not lose uses WaitForPowerAction.
func (g *Guard) AdmitPowerAction(name string) (done func(), err error) {
	lock, err := g.acquire(lockShared, g.lockWait)
	switch {
	case errors.Is(err, errLockBusy):
		// Exclusive holders stay only for a file write, so this much contention
		// means something is wrong. Holding is the safe answer, and every caller
		// retries or reports it.
		return nil, fmt.Errorf("%w: guard lock busy", ErrFlashInProgress)
	case err != nil:
		log.Warn("flash guard lock unavailable; proceeding", "action", name, "error", err.Error())
		lock = nil
	}
	if s, state := g.readSection(); state == sectionActive {
		if s.AwaitingRestart && isRestartAction(name) {
			// The restart is what the staged firmware waits for.
			log.Info("restart admitted to apply a staged firmware update", "action", name, "commandId", s.CommandID)
		} else {
			lock.release()
			return nil, fmt.Errorf("%w: %s", ErrFlashInProgress, s.describe())
		}
	}
	var once sync.Once
	return func() { once.Do(lock.release) }, nil
}

func isRestartAction(name string) bool { return slices.Contains(RestartActions, name) }

// BeginSpawn records that the section's run is about to start a process. The
// owner check is off until AddOwner or EndSpawn. It fails when the section is
// not commandID's or cannot be written: the caller must then not start the
// process, since it could outlive a record that does not name it.
func (g *Guard) BeginSpawn(commandID string) error {
	return g.updateSection(commandID, "record a process start", func(s *Section) { s.Spawning = true })
}

// AddOwner records a process the section's run started, and ends the spawn.
func (g *Guard) AddOwner(commandID string, ref procident.Ref) error {
	if ref.PID <= 0 {
		return errors.New("flashguard: an owner needs a process id")
	}
	return g.updateSection(commandID, "record a process", func(s *Section) {
		s.Owners = append(s.Owners, ref)
		s.Spawning, s.ToolStarted = false, true
	})
}

// SetDetached marks commandID's section as a run whose installs run outside
// the processes it starts (see Section.Detached).
func (g *Guard) SetDetached(commandID string) error {
	return g.updateSection(commandID, "mark the run detached", func(s *Section) { s.Detached = true })
}

// ReleaseFinished ends commandID's section once the agent has read that its
// run finished and staged nothing that waits for a restart. A restart hold, or
// another command's section, is left alone.
func (g *Guard) ReleaseFinished(commandID string) (ended bool, err error) {
	lock, err := g.acquire(lockExclusive, g.lockWait)
	if err != nil {
		return false, fmt.Errorf("flashguard: take lock to release a finished run: %w", err)
	}
	defer lock.release()
	var s Section
	if err := g.readJSON(sectionFile, &s); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return false, nil
		}
		return false, fmt.Errorf("flashguard: read section to release a finished run: %w", err)
	}
	if s.CommandID != commandID || s.AwaitingRestart {
		return false, nil
	}
	if err := g.removeState(sectionFile); err != nil {
		return false, fmt.Errorf("flashguard: remove section: %w", err)
	}
	log.Info("firmware update section released: the run finished", "kind", s.Kind, "commandId", commandID)
	return true, nil
}

// EndSpawn ends a spawn that started no process.
func (g *Guard) EndSpawn(commandID string) error {
	return g.updateSection(commandID, "end a process start", func(s *Section) { s.Spawning = false })
}

// HoldForRestart turns commandID's section into a restart hold: its install
// has ended and staged firmware that applies at the next restart. The hold
// gets a full TTL from now, admits only RestartActions, and ends at the
// restart, at CancelRestartHold, or at the TTL. A failure leaves the section as
// it was, for the caller to release.
func (g *Guard) HoldForRestart(commandID string) error {
	now := g.now()
	err := g.updateSection(commandID, "hold for the restart", func(s *Section) {
		s.AwaitingRestart = true
		s.Owners, s.Spawning = nil, false
		s.StartedAt, s.ExpiresAt = now, now.Add(MaxTTL)
		s.UptimeAtStart, s.BootID = g.readUptime(), g.readBootID()
	})
	if err == nil {
		log.Info("firmware update staged; power actions other than a restart are held until the restart",
			"commandId", commandID, "expiresAt", now.Add(MaxTTL))
	}
	return err
}

// CancelRestartHold ends a restart hold because the restart it waited for was
// called off. A section that is not a restart hold is left alone.
func (g *Guard) CancelRestartHold() (ended bool, err error) {
	// The common case, a cancelled restart with no hold: no lock, no wait,
	// nothing created.
	if !g.stateExists(sectionFile) {
		return false, nil
	}
	lock, err := g.acquire(lockExclusive, g.lockWait)
	if err != nil {
		return false, fmt.Errorf("flashguard: take lock to end a restart hold: %w", err)
	}
	defer lock.release()
	s, state := g.readSection()
	if state != sectionActive || !s.AwaitingRestart {
		return false, nil
	}
	if err := g.removeState(sectionFile); err != nil {
		return false, fmt.Errorf("flashguard: remove restart hold: %w", err)
	}
	log.Info("restart hold ended: the planned restart was cancelled", "commandId", s.CommandID)
	return true, nil
}

// ClearAfterRestart removes a noted countdown and a section that the machine
// has restarted past. The agent calls it at start; every reader applies the
// same rule, so this only tidies the files.
func (g *Guard) ClearAfterRestart() {
	// A machine that never ran a firmware update has neither file: nothing is
	// created at every agent start.
	if !g.stateExists(sectionFile) && !g.stateExists(countdownFile) {
		return
	}
	lock, err := g.acquire(lockExclusive, 0)
	if err != nil {
		return
	}
	defer lock.release()
	var noted notedCountdown
	if err := g.readJSON(countdownFile, &noted); err == nil && g.restartedSince(noted.UptimeAtNote, noted.BootID) {
		g.removeStale(countdownFile, "cleared a noted shutdown countdown: the machine has restarted since")
	}
	var s Section
	if err := g.readJSON(sectionFile, &s); err == nil && g.restartedSince(s.UptimeAtStart, s.BootID) {
		g.removeStale(sectionFile, "cleared a firmware update section: the machine has restarted since it began")
	}
}

// updateSection rewrites commandID's active section under the exclusive lock.
func (g *Guard) updateSection(commandID, what string, change func(*Section)) error {
	lock, err := g.acquire(lockExclusive, g.lockWait)
	if err != nil {
		return fmt.Errorf("flashguard: take lock to %s: %w", what, err)
	}
	defer lock.release()
	var s Section
	if err := g.readJSON(sectionFile, &s); err != nil {
		return fmt.Errorf("flashguard: read section to %s: %w", what, err)
	}
	if s.CommandID != commandID {
		return fmt.Errorf("flashguard: cannot %s: the open section is command %s's", what, s.CommandID)
	}
	if _, state := g.classify(s); state != sectionActive {
		return fmt.Errorf("flashguard: cannot %s: the section has ended", what)
	}
	change(&s)
	if err := g.writeJSON(sectionFile, s); err != nil {
		return fmt.Errorf("flashguard: %s: %w", what, err)
	}
	return nil
}

// stateExists reports whether a state file is there. Anything but a clear
// "does not exist" counts as there, so the callers go on to the locked path.
func (g *Guard) stateExists(name string) bool {
	_, err := os.Lstat(filepath.Join(g.dir, name))
	return !errors.Is(err, fs.ErrNotExist)
}

func (g *Guard) readUptime() time.Duration {
	if g.uptime == nil {
		return 0
	}
	up, err := g.uptime()
	if err != nil || up <= 0 {
		return 0
	}
	return up
}

func (g *Guard) readBootID() string {
	if g.bootID == nil {
		return ""
	}
	return g.bootID()
}

// restartedSince reports a restart after a record that saw this uptime and
// boot id: a different boot id, read both times, or a lower uptime. Either
// alone suffices, since a boot id might not move on some restart path. Nothing
// unread ever reads as a restart.
func (g *Guard) restartedSince(uptimeThen time.Duration, bootThen string) bool {
	if bootThen != "" {
		if now := g.readBootID(); now != "" && now != bootThen {
			return true
		}
	}
	if uptimeThen <= 0 {
		return false
	}
	now := g.readUptime()
	return now > 0 && now < uptimeThen
}

// ownersGone reports that every owner of s is checked and has exited. No
// owners, a spawn in progress, or any check that fails reads as not gone.
func (g *Guard) ownersGone(s Section) bool {
	if len(s.Owners) == 0 || s.Spawning || g.alive == nil {
		return false
	}
	for _, o := range s.Owners {
		alive, err := g.alive(o)
		if err != nil {
			g.warnOnce("owner-check:"+err.Error(), "could not check a firmware update section's process; treating it as running",
				"pid", o.PID, "error", err.Error())
			return false
		}
		if alive {
			return false
		}
	}
	return true
}

// removeStale removes a state file a restart made stale. Callers hold the
// exclusive lock.
func (g *Guard) removeStale(name, msg string) {
	if err := g.removeState(name); err != nil {
		g.warnOnce("stale:"+name+err.Error(), "could not clear stale firmware guard state", "file", name, "error", err.Error())
		return
	}
	log.Info(msg)
}

func errString(err error) string {
	if err == nil {
		return "no process id"
	}
	return err.Error()
}

// WaitForPowerAction is AdmitPowerAction for a caller that must wait out a
// section rather than be refused. By default it gives up after MaxTTL, which is
// at least the remaining life of any one section; a new section opening straight
// after can still outlast it. Running out returns ErrFlashInProgress: it never
// means acting during a flash.
func (g *Guard) WaitForPowerAction(name string) (done func(), err error) {
	deadline := g.now().Add(g.waitMax)
	logged := false
	for {
		done, err := g.AdmitPowerAction(name)
		if !errors.Is(err, ErrFlashInProgress) {
			return done, err
		}
		if !logged {
			log.Info("power action waiting for a firmware update to finish", "action", name, "reason", err.Error())
			logged = true
		}
		if !g.now().Before(deadline) {
			return nil, err
		}
		time.Sleep(g.waitPoll)
	}
}

// NoteCountdown records that an OS shutdown countdown of length delay has just
// been armed, so Enter refuses until it has run out, in this process or the next.
// A shorter note never replaces a longer one. Failing to record it is logged and
// otherwise ignored: the reboot has already been issued.
func (g *Guard) NoteCountdown(delay time.Duration) {
	g.noteMu.Lock()
	defer g.noteMu.Unlock()
	until := g.now().Add(delay + CountdownSlack)
	var existing notedCountdown
	if err := g.readJSON(countdownFile, &existing); err == nil && existing.Until.After(until) && !g.restartedSince(existing.UptimeAtNote, existing.BootID) {
		return
	}
	if err := g.writeJSON(countdownFile, notedCountdown{Until: until, UptimeAtNote: g.readUptime(), BootID: g.readBootID()}); err != nil {
		log.Warn("could not record the shutdown countdown", "error", err.Error())
	}
}

type notedCountdown struct {
	Until time.Time `json:"until"`
	// UptimeAtNote is the machine's uptime when the countdown was noted. A lower
	// uptime later means the machine restarted, so the countdown has fired.
	UptimeAtNote time.Duration `json:"uptimeAtNote,omitempty"`
	BootID       string        `json:"bootId,omitempty"`
}

type sectionState int

const (
	sectionNone sectionState = iota
	sectionActive
	sectionExpired
	// sectionEnded is a section whose owners have all exited, or that the
	// machine has restarted past. It is inactive, as an expired one is.
	sectionEnded
)

// readSection reads and classifies the section file.
//
// A file that exists but cannot be parsed or read holds, for MaxTTL from when it
// was written. The atomic write cannot tear, so nothing normal produces one, and
// it may be a live flash: a sharing violation from a scanner is the likely cause
// on Windows. Only when even its existence cannot be established does it not
// hold, because that error could repeat for ever and only MaxTTL may block a
// reboot.
func (g *Guard) readSection() (Section, sectionState) {
	var s Section
	err := g.readJSON(sectionFile, &s)
	switch {
	case err == nil:
	case errors.Is(err, fs.ErrNotExist):
		return Section{}, sectionNone
	default:
		return g.classifyUnreadable(err)
	}
	return g.classify(s)
}

// classify applies the rules to a parsed section: the TTL, a clock wound back,
// a restart since it began, and its owners having exited.
func (g *Guard) classify(s Section) (Section, sectionState) {
	now := g.now()
	expires := s.ExpiresAt
	if ceiling := s.StartedAt.Add(MaxTTL); expires.After(ceiling) {
		expires = ceiling
	}
	if !now.Before(expires) || s.StartedAt.After(now.Add(clockSkewAllowance)) {
		return s, sectionExpired
	}
	s.ExpiresAt = expires
	if g.restartedSince(s.UptimeAtStart, s.BootID) {
		return s, sectionEnded
	}
	// A detached run's tool exiting proves nothing once it has started.
	detachedAndStarted := s.Detached && s.ToolStarted
	if !s.AwaitingRestart && !detachedAndStarted && g.ownersGone(s) {
		return s, sectionEnded
	}
	return s, sectionActive
}

func (g *Guard) classifyUnreadable(readErr error) (Section, sectionState) {
	info, err := os.Lstat(filepath.Join(g.dir, sectionFile))
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			g.warnOnce("section-stat:"+err.Error(), "could not read or inspect the firmware update section",
				"readError", readErr.Error(), "error", err.Error())
		}
		return Section{}, sectionNone
	}
	written := info.ModTime()
	s := Section{Kind: "unknown", CommandID: "unknown", StartedAt: written, ExpiresAt: written.Add(MaxTTL)}
	if g.now().Before(s.ExpiresAt) {
		g.warnOnce("section:"+written.String(), "firmware update section is unreadable; holding power actions until it ages out",
			"error", readErr.Error(), "expiresAt", s.ExpiresAt)
		return s, sectionActive
	}
	return s, sectionExpired
}

func (s Section) describe() string {
	return fmt.Sprintf("%s for command %s until %s", s.Kind, s.CommandID, s.ExpiresAt.UTC().Format(time.RFC3339))
}

func (s Section) sameAs(other Section) bool {
	return s.Kind == other.Kind && s.CommandID == other.CommandID && s.StartedAt.Equal(other.StartedAt)
}

var errCorruptState = errors.New("flashguard state file is corrupt")

func (g *Guard) readJSON(name string, into any) error {
	f, err := securefs.OpenFile(g.dir, name)
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	data, err := io.ReadAll(io.LimitReader(f, maxStateFileBytes+1))
	if err != nil {
		return err
	}
	if len(data) > maxStateFileBytes {
		return fmt.Errorf("%w: larger than %d bytes", errCorruptState, maxStateFileBytes)
	}
	if err := json.Unmarshal(data, into); err != nil {
		return fmt.Errorf("%w: %v", errCorruptState, err)
	}
	return nil
}

// writeJSON publishes the file atomically. The temp file is synced first so the
// state is on disk before the flash it guards begins.
func (g *Guard) writeJSON(name string, value any) error {
	if !filepath.IsAbs(g.dir) {
		return errRelativeDir
	}
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	if err := securefs.EnsurePrivateDir(g.dir); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(g.dir, "."+name+".tmp-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	defer func() { _ = os.Remove(tmpPath) }()
	_, err = tmp.Write(data)
	if err == nil {
		err = tmp.Sync()
	}
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	_, err = securefs.InstallFile(g.dir, name, tmpPath, 0o600, g.now(), nil)
	return err
}

func (g *Guard) removeState(name string) error {
	err := os.Remove(filepath.Join(g.dir, name))
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}

var errLockBusy = errors.New("flashguard lock is busy")

type lockMode int

const (
	lockShared lockMode = iota
	lockExclusive
)

// heldLock is one open handle holding the guard's file lock. Closing the handle
// releases it. A nil heldLock is a no-op, which is the fail-open admission.
type heldLock struct {
	file *os.File
}

func (l *heldLock) release() {
	if l == nil || l.file == nil {
		return
	}
	_ = l.file.Close()
}

// openLockFile prepares the directory only when the lock file is missing. Repairing
// the directory's permissions is not free and contends with other callers, and a
// transient failure there would turn into a fail-open admission.
func (g *Guard) openLockFile() (*os.File, error) {
	if !filepath.IsAbs(g.dir) {
		return nil, errRelativeDir
	}
	path := filepath.Join(g.dir, lockFile)
	f, err := os.OpenFile(path, os.O_RDWR, 0)
	if err == nil || !errors.Is(err, fs.ErrNotExist) {
		return f, err
	}
	if err := securefs.EnsurePrivateDir(g.dir); err != nil {
		return nil, err
	}
	return os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
}

// acquire takes the lock on a fresh handle, so holders inside one process
// conflict exactly as holders in two processes do. It never blocks in the OS: it
// retries until wait has passed and then returns errLockBusy, so a wedged holder
// can delay a caller but never hang it.
func (g *Guard) acquire(mode lockMode, wait time.Duration) (*heldLock, error) {
	f, err := g.openLockFile()
	if err != nil {
		return nil, err
	}
	deadline := time.Now().Add(wait)
	for {
		err := tryLock(f, mode)
		if err == nil {
			return &heldLock{file: f}, nil
		}
		if !errors.Is(err, errLockBusy) || !time.Now().Before(deadline) {
			_ = f.Close()
			return nil, err
		}
		time.Sleep(lockRetryInterval)
	}
}
