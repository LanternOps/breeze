package heartbeat

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/patching/linuxsession"
	"github.com/breeze-rmm/agent/internal/procspawn"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

const (
	// helperLockTimeout bounds the lock call in one Windows session's helper.
	// LockWorkStation returns at once; the bound only stops a wedged helper
	// from holding the command (sendUserExec adds its own IPC grace on top).
	helperLockTimeout = 10 * time.Second

	// loginctlLockTimeout bounds one `loginctl lock-session` call. logind
	// answers at once or has wedged.
	loginctlLockTimeout = 5 * time.Second

	// lockParallelism is how many sessions are asked to lock at once.
	lockParallelism = 4

	// lockCommandTimeout bounds the whole command. A session not yet started
	// when it passes is reported as not locked; one already running finishes
	// within its own bound (helperLockTimeout plus the IPC grace and
	// lockVerifyWindow, or loginctlLockTimeout).
	lockCommandTimeout = 45 * time.Second

	errSessionDidNotLock = "lock was requested but the session did not lock"
)

var (
	// errNoUserHelper is why a signed-in Windows session with no Breeze user
	// helper was not locked: nothing could ask it to, and it read neither as
	// locked nor as disconnected.
	errNoUserHelper = errors.New("no Breeze user helper is connected in this session")

	// errNobodySignedIn: no user session to lock. On Windows this is said only
	// when the session listing was read in full and names nobody signed in.
	errNobodySignedIn = errors.New("lock: no signed-in user session to lock")
)

// lockVerifyWindow and lockVerifyPoll bound how long the agent watches a
// Windows session for its lock to show. LockWorkStation returns before the
// desktop switches; the switch normally lands well inside this window.
// Variables so tests can shorten them.
var (
	lockVerifyWindow = 5 * time.Second
	lockVerifyPoll   = 200 * time.Millisecond
)

// errLockMacOS is the result on macOS. The agent's minimum macOS (12) has no
// CGSession binary (it lived in the User.menu bundle macOS 11 removed), and
// Apple offers no public API a daemon or user agent can call to lock the
// screen. The agent refuses rather than reporting a lock it cannot make.
var errLockMacOS = errors.New("lock: not supported on macOS: macOS offers no supported way for the agent to lock a signed-in user's screen")

// The OS calls the lock makes, replaced in tests.
var (
	listLinuxSessions = linuxsession.ListForLock
	lockLinuxSession  = runLoginctlLockSession
	// querySessionLockState reads a Windows session's lock and connection
	// state as SYSTEM (sessionbroker.SessionLockState).
	querySessionLockState = sessionbroker.SessionLockState
	// listWindowsSessions lists the Windows sessions, so a signed-in session
	// with no Breeze user helper is reported rather than silently left out.
	// ListSessionsComplete reports a session whose fields could not be read
	// (sessionbroker.ErrSessionListIncomplete) instead of dropping it quietly.
	listWindowsSessions = func() ([]sessionbroker.DetectedSession, error) {
		return sessionbroker.ListSessionsComplete(sessionbroker.NewSessionDetector())
	}
)

// lockStatus is what became of one session's lock.
type lockStatus int

const (
	lockFailed       lockStatus = iota // not requested, or requested and seen not to lock
	lockRequested                      // requested; the session's state could not be read
	lockLocked                         // requested and the session reads as locked
	lockDisconnected                   // requested; reads unlocked but disconnected (Windows)
)

type lockOutcome struct {
	status lockStatus
	err    error // why, when lockFailed
}

// sessionLockTarget is one signed-in session the agent can ask to lock.
type sessionLockTarget struct {
	label string                                // names the session in the result: "session 2 (ana)"
	lock  func(ctx context.Context) lockOutcome // requests the lock and, where it can, checks it
}

// failedLockTarget is a session the agent knows of but cannot lock; it is
// reported under failedSessions so the result never reads as every session.
func failedLockTarget(label string, err error) sessionLockTarget {
	return sessionLockTarget{label: label, lock: func(context.Context) lockOutcome {
		return lockOutcome{status: lockFailed, err: err}
	}}
}

// handleLock asks every signed-in user session to lock (#14375).
//
// The service cannot lock a desktop itself: on Windows it runs in session 0,
// and LockWorkStation acts only on the caller's own interactive desktop; on
// Linux root belongs to no login session. So the lock is requested through the
// mechanism the agent already uses to act in a user's session:
//   - Windows: each session's user helper runs LockWorkStation as that user,
//     through its existing run_as_user "exec" command; the agent then reads the
//     session's lock state as SYSTEM.
//   - Linux: the daemon enumerates graphical sessions and asks logind to lock
//     each one by ID.
//   - macOS: refused, see errLockMacOS.
//
// The command succeeds when at least one session locked, was asked to, or is
// disconnected (Windows); it fails when there was nobody to lock or no session
// could be.
func handleLock(h *Heartbeat, _ Command) tools.CommandResult {
	start := time.Now()
	targets, err := h.sessionLockTargets(runtime.GOOS)
	if err != nil {
		return tools.NewErrorResult(err, time.Since(start).Milliseconds())
	}
	ctx, cancel := context.WithTimeout(context.Background(), lockCommandTimeout)
	defer cancel()
	return lockUserSessions(ctx, targets)
}

// sessionLockTargets returns the sessions to lock on goos, or why lock cannot
// run there.
func (h *Heartbeat) sessionLockTargets(goos string) ([]sessionLockTarget, error) {
	switch goos {
	case "windows":
		var helpers []*sessionbroker.Session
		if h != nil && h.sessionBroker != nil {
			helpers = h.sessionBroker.SessionsWithScope("run_as_user")
		}
		return windowsSessionTargets(helpers)
	case "linux":
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		listing, err := listLinuxSessions(ctx)
		if err != nil {
			return nil, fmt.Errorf("lock: could not list signed-in sessions: %w", err)
		}
		targets := linuxLockTargets(listing.Sessions, lockLinuxSession)
		if len(targets) == 0 && len(listing.Unreadable) == 0 {
			// Only text or ssh logins (or nobody): there is nothing a lock
			// applies to. Past the read limit that is true of the sessions
			// read; the message says so.
			if listing.Truncated {
				return nil, errors.New("lock: no signed-in graphical session to lock among the sessions the agent reads; logind listed more, which were not read")
			}
			return nil, errors.New("lock: no signed-in graphical session to lock")
		}
		for _, id := range listing.Unreadable {
			targets = append(targets, failedLockTarget(fmt.Sprintf("session %s", id),
				errors.New("logind did not describe this session (show-session failed or ran out of time), so it was not locked")))
		}
		if listing.Truncated {
			targets = append(targets, failedLockTarget("other sessions",
				errors.New("logind reported more sessions than the agent reads; any beyond them were not locked")))
		}
		return targets, nil
	case "darwin":
		return nil, errLockMacOS
	default:
		return nil, fmt.Errorf("lock: not supported on %s", goos)
	}
}

// windowsSessionTargets returns a target per session with a user helper, a
// target per signed-in session without one (judged on its state, see
// helperlessSessionTarget), and a failed entry for the sessions that could not
// be listed. It fails with errNobodySignedIn only when the listing was read in
// full and names nobody signed in and no helper is connected.
func windowsSessionTargets(helpers []*sessionbroker.Session) ([]sessionLockTarget, error) {
	targets := windowsLockTargets(helpers)
	sessions, err := listWindowsSessions()
	// An incomplete list still names the sessions it read.
	helperless := windowsSessionsWithoutHelper(sessions, helpers)
	if len(targets) == 0 && len(helperless) == 0 && err == nil {
		return nil, errNobodySignedIn
	}
	targets = append(targets, helperless...)
	switch {
	case errors.Is(err, sessionbroker.ErrSessionListIncomplete):
		targets = append(targets, failedLockTarget("other sessions",
			errors.New("some of the device's sessions could not be read, so any of them without a Breeze user helper were not locked")))
	case err != nil:
		// Without the listing a session with no helper cannot be named;
		// say so rather than let the result read as every session.
		targets = append(targets, failedLockTarget("other sessions",
			fmt.Errorf("could not list the device's sessions, so any without a Breeze user helper were not locked: %v", err)))
	}
	return targets, nil
}

// windowsLockTargets returns one target per (session, user) with a connected
// user-role helper holding run_as_user, in a stable order. Keying on the user
// as well as the session means a helper that misreports its session can only
// add a target, never displace the real session's helper.
func windowsLockTargets(sessions []*sessionbroker.Session) []sessionLockTarget {
	type pick struct {
		label   string
		session *sessionbroker.Session
	}
	byKey := make(map[string]pick)
	for _, s := range sessions {
		if s == nil || s.HelperRole != ipc.HelperRoleUser || !s.HasScope("run_as_user") {
			continue
		}
		key := s.WinSessionID + "\x00" + s.IdentityKey
		// Two helpers for one user in one session (a restart race): lock once.
		if prev, ok := byKey[key]; ok && prev.session.PID >= s.PID {
			continue
		}
		// A helper reports DOMAIN\user; the session listing, which labels the
		// sessions without a helper, reports user. Label both the same way.
		who := s.Username
		if i := strings.LastIndex(who, `\`); i >= 0 {
			who = who[i+1:]
		}
		if who == "" {
			who = s.IdentityKey
		}
		byKey[key] = pick{label: fmt.Sprintf("session %s (%s)", s.WinSessionID, who), session: s}
	}
	keys := make([]string, 0, len(byKey))
	for key := range byKey {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	targets := make([]sessionLockTarget, 0, len(keys))
	for _, key := range keys {
		p := byKey[key]
		targets = append(targets, helperLockTarget(p.label, p.session.WinSessionID, p.session))
	}
	return targets
}

// windowsSessionsWithoutHelper returns a target for each signed-in
// interactive Windows session that has no user helper to lock it, so the
// result reports it instead of reading as every session locked.
func windowsSessionsWithoutHelper(sessions []sessionbroker.DetectedSession, helpers []*sessionbroker.Session) []sessionLockTarget {
	covered := make(map[string]bool)
	for _, s := range helpers {
		if s != nil && s.HelperRole == ipc.HelperRoleUser && s.HasScope("run_as_user") {
			covered[s.WinSessionID] = true
		}
	}
	var targets []sessionLockTarget
	for _, s := range sessions {
		// No username and no read error: nobody is signed in (the logon
		// screen). A username that could not be read is still a user.
		if s.Type == "services" || (s.Username == "" && !s.UsernameUnknown) || covered[s.Session] {
			continue
		}
		if s.State != "active" && s.State != "disconnected" {
			continue
		}
		who := s.Username
		if who == "" {
			who = "unknown user"
		}
		targets = append(targets, helperlessSessionTarget(fmt.Sprintf("session %s (%s)", s.Session, who), s.Session))
	}
	sort.Slice(targets, func(i, j int) bool { return targets[i].label < targets[j].label })
	return targets
}

// helperlessSessionTarget judges a signed-in session that has no user helper.
// Nothing can ask it to lock, but the agent reads its state as SYSTEM: the
// helper lifecycle stops a session's user helper when the session
// disconnects (sessionbroker lifecycle), so a remote desktop closed before
// the Lock never has one, and Windows has usually locked it already.
func helperlessSessionTarget(label, winSessionID string) sessionLockTarget {
	return sessionLockTarget{label: label, lock: func(context.Context) lockOutcome {
		return judgeSessionWithoutHelper(querySessionLockState(winSessionID))
	}}
}

// judgeSessionWithoutHelper judges one read of a helper-less session:
//   - disconnected (whatever its lock flag): lockDisconnected. This does
//     not establish whether the session is locked.
//   - connected (or connection unreadable) and locked: lockLocked;
//   - connected and unlocked, or unreadable: lockFailed with errNoUserHelper.
//
// Disconnected is checked first so a session Windows locked on disconnect
// reads the same as one it did not: secured because it is disconnected.
func judgeSessionWithoutHelper(r sessionbroker.SessionLockReading) lockOutcome {
	switch {
	case r.ConnectKnown && r.Disconnected:
		return lockOutcome{status: lockDisconnected}
	case r.LockKnown && r.Locked:
		return lockOutcome{status: lockLocked}
	default:
		return lockOutcome{status: lockFailed, err: errNoUserHelper}
	}
}

// windowsLockCommand is what a Windows helper runs, as the session's user, to
// lock its own session. Every argument is fixed: nothing comes from the server.
func windowsLockCommand() (string, []string) {
	root := os.Getenv("SystemRoot")
	if root == "" {
		root = `C:\Windows`
	}
	return strings.TrimRight(root, `\/`) + `\System32\rundll32.exe`, []string{"user32.dll,LockWorkStation"}
}

// helperLockTarget locks a session by having its user helper run
// LockWorkStation, then reads the session's lock state. rundll32 exits 0 once
// the call was made: LockWorkStation is asynchronous and passes back no result
// of its own, so the agent looks.
func helperLockTarget(label, winSessionID string, sender commandSender) sessionLockTarget {
	return sessionLockTarget{label: label, lock: func(ctx context.Context) lockOutcome {
		name, args := windowsLockCommand()
		_, stderr, exitCode, err := sendUserExec(sender, name, args, helperLockTimeout)
		if err != nil {
			return lockOutcome{status: lockFailed, err: err}
		}
		if exitCode != 0 {
			if msg := strings.TrimSpace(stderr); msg != "" {
				return lockOutcome{status: lockFailed, err: fmt.Errorf("rundll32 exit %d: %s", exitCode, msg)}
			}
			return lockOutcome{status: lockFailed, err: fmt.Errorf("rundll32 exit %d", exitCode)}
		}
		return verifyWindowsLock(ctx, winSessionID)
	}}
}

// verifyWindowsLock watches a session's lock state for up to lockVerifyWindow
// and judges it on the latest read:
//   - reads locked: lockLocked;
//   - read unlocked, and the latest read shows the session disconnected (a
//     remote desktop closed without signing out): lockDisconnected;
//   - read unlocked for the whole window: lockFailed;
//   - never readable, or the command ran out of time before the window
//     ended: lockRequested, since nothing can say whether the lock took.
func verifyWindowsLock(ctx context.Context, winSessionID string) lockOutcome {
	deadline := time.Now().Add(lockVerifyWindow)
	seenUnlocked := false
	cutShort := false
	var last sessionbroker.SessionLockReading
	for {
		last = querySessionLockState(winSessionID)
		if last.LockKnown && last.Locked {
			return lockOutcome{status: lockLocked}
		}
		if last.LockKnown {
			seenUnlocked = true
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			break
		}
		if ctx.Err() != nil {
			cutShort = true
			break
		}
		timer := time.NewTimer(min(lockVerifyPoll, remaining))
		select {
		case <-ctx.Done():
		case <-timer.C:
		}
		timer.Stop()
	}
	switch {
	case seenUnlocked && last.ConnectKnown && last.Disconnected:
		return lockOutcome{status: lockDisconnected}
	case seenUnlocked && !cutShort:
		return lockOutcome{status: lockFailed, err: errors.New(errSessionDidNotLock)}
	default:
		// Not watched long enough, or never readable.
		return lockOutcome{status: lockRequested}
	}
}

// linuxLockTargets returns one target per graphical session, each locked by
// logind session ID. The ID is logind's own, from linuxsession.ListForLock.
func linuxLockTargets(sessions []linuxsession.GraphicalSession, lockSession func(id string) error) []sessionLockTarget {
	targets := make([]sessionLockTarget, 0, len(sessions))
	for _, s := range sessions {
		if s.ID == "" {
			continue
		}
		id := s.ID
		who := s.Username
		if who == "" {
			who = "uid " + s.UID
		}
		targets = append(targets, sessionLockTarget{
			label: fmt.Sprintf("session %s (%s)", id, who),
			lock: func(context.Context) lockOutcome {
				if err := lockSession(id); err != nil {
					return lockOutcome{status: lockFailed, err: err}
				}
				return lockOutcome{status: lockRequested}
			},
		})
	}
	sort.Slice(targets, func(i, j int) bool { return targets[i].label < targets[j].label })
	return targets
}

// runLoginctlLockSession asks logind, as root, to lock one session. logind
// then signals the session's screen locker; loginctl exits 0 once the request
// was accepted.
func runLoginctlLockSession(id string) error {
	loginctl, err := linuxsession.ResolveSystemBinary("loginctl")
	if err != nil {
		return fmt.Errorf("loginctl not found: %w", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), loginctlLockTimeout)
	defer cancel()
	cmd := procspawn.CommandContext(ctx, loginctl, "lock-session", id)
	// A fixed environment: loginctl reads $XDG_SESSION_ID, and the daemon's
	// copy is not the session being locked.
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LC_ALL=C"}
	if out, err := cmd.CombinedOutput(); err != nil {
		if msg := strings.TrimSpace(string(out)); msg != "" {
			return fmt.Errorf("loginctl lock-session %s: %v: %s", id, err, msg)
		}
		return fmt.Errorf("loginctl lock-session %s: %w", id, err)
	}
	return nil
}

// runLockTargets locks the targets, lockParallelism at a time, and returns
// each outcome at its target's index. A target not started before ctx ends is
// reported as not locked.
func runLockTargets(ctx context.Context, targets []sessionLockTarget) []lockOutcome {
	outcomes := make([]lockOutcome, len(targets))
	slots := make(chan struct{}, lockParallelism)
	var wg sync.WaitGroup
	for i, target := range targets {
		select {
		case slots <- struct{}{}:
		case <-ctx.Done():
		}
		if ctx.Err() != nil {
			outcomes[i] = lockOutcome{status: lockFailed, err: errors.New("not attempted: the lock command ran out of time")}
			continue
		}
		wg.Add(1)
		go func(i int, target sessionLockTarget) {
			defer wg.Done()
			defer func() { <-slots }()
			outcomes[i] = target.lock(ctx)
		}(i, target)
	}
	wg.Wait()
	return outcomes
}

// lockUserSessions locks each target session and reports, in the targets'
// order: sessions seen locked, sessions asked to lock whose state could not be
// read, disconnected sessions, and sessions that were not locked, each with
// the reason. It succeeds when at least one session locked, was asked to, or
// is disconnected.
func lockUserSessions(ctx context.Context, targets []sessionLockTarget) tools.CommandResult {
	start := time.Now()
	if len(targets) == 0 {
		return tools.NewErrorResult(errNobodySignedIn, time.Since(start).Milliseconds())
	}

	locked := []string{}
	requested := []string{}
	disconnected := []string{}
	var failed []map[string]string
	// Every failure is a signed-in session with no helper (Windows): the
	// failure gets its own message rather than reading like a lock refused.
	onlyNoHelper := true
	for i, outcome := range runLockTargets(ctx, targets) {
		label := targets[i].label
		switch outcome.status {
		case lockLocked:
			locked = append(locked, label)
		case lockRequested:
			requested = append(requested, label)
		case lockDisconnected:
			disconnected = append(disconnected, label)
		default:
			msg := "not locked"
			if outcome.err != nil {
				msg = outcome.err.Error()
			}
			if !errors.Is(outcome.err, errNoUserHelper) {
				onlyNoHelper = false
			}
			failed = append(failed, map[string]string{"session": label, "error": msg})
		}
	}

	result := map[string]any{
		"command": tools.CmdLock,
		// Read back as locked (Windows).
		"lockedSessions": locked,
		// Asked to lock; the session's state could not be read, or the
		// platform cannot read it (Linux).
		"lockRequestedSessions": requested,
		// A disconnect counts toward success but does not verify a lock.
		// A client may supply credentials automatically on reconnect.
		"disconnectedSessions": disconnected,
	}
	if len(failed) > 0 {
		result["failedSessions"] = failed
	}

	if len(locked) == 0 && len(requested) == 0 && len(disconnected) == 0 {
		reasons := make([]string, 0, len(failed))
		for _, f := range failed {
			reasons = append(reasons, f["session"]+": "+f["error"])
		}
		what := "lock: no session was locked"
		if onlyNoHelper {
			what += ": a user is signed in, but no Breeze user helper is connected in any signed-in session"
		}
		return lockFailureResult(fmt.Errorf("%s (%s)", what, strings.Join(reasons, "; ")), result, time.Since(start).Milliseconds())
	}
	return tools.NewSuccessResult(result, time.Since(start).Milliseconds())
}

// lockFailureResult is a failed result that keeps the per-session lists as
// its JSON output, so the stored result says which session failed and why and
// not only the joined error. Result stays unset: an errored command's output
// is never presented as a successful structured result (toWSCommandResult).
func lockFailureResult(err error, sessions map[string]any, durationMs int64) tools.CommandResult {
	r := tools.NewErrorResult(err, durationMs)
	if out, mErr := json.Marshal(sessions); mErr == nil {
		r.Stdout = string(out)
	}
	return r
}
