package heartbeat

import (
	"context"
	"errors"
	"fmt"
	"os"
	"runtime"
	"sort"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/patching/linuxsession"
	"github.com/breeze-rmm/agent/internal/procspawn"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

// helperLockTimeout bounds the lock call in one Windows session's helper.
// LockWorkStation returns at once; the bound only stops a wedged helper from
// holding the command (sendUserExec adds its own IPC grace on top).
const helperLockTimeout = 10 * time.Second

// loginctlLockTimeout bounds one `loginctl lock-session` call. logind answers
// at once or has wedged.
const loginctlLockTimeout = 5 * time.Second

// errLockMacOS is the result on macOS. The agent's minimum macOS (12) has no
// CGSession binary (it lived in the User.menu bundle macOS 11 removed), and
// Apple offers no public API a daemon or user agent can call to lock the
// screen. The agent refuses rather than reporting a lock it cannot make.
var errLockMacOS = errors.New("lock: not supported on macOS: macOS offers no supported way for the agent to lock a signed-in user's screen")

// listLinuxSessions and lockLinuxSession are the Linux session calls,
// replaced in tests.
var (
	listLinuxSessions = linuxsession.List
	lockLinuxSession  = runLoginctlLockSession
)

// sessionLockTarget is one signed-in session the agent can ask to lock.
type sessionLockTarget struct {
	label string       // names the session in the result: "session 2 (ana)"
	lock  func() error // requests the lock; nil error = the request was made
}

// handleLock asks every signed-in user session to lock (#14375).
//
// The service cannot lock a desktop itself: on Windows it runs in session 0,
// and LockWorkStation acts only on the caller's own interactive desktop; on
// Linux root belongs to no login session. So the lock is requested through the
// mechanism the agent already uses to act in a user's session:
//   - Windows: each session's user helper runs LockWorkStation as that user,
//     through its existing run_as_user "exec" command.
//   - Linux: the daemon enumerates graphical sessions (linuxsession, as the
//     reboot warning ladder does) and asks logind to lock each one by ID.
//   - macOS: refused, see errLockMacOS.
//
// Success means a lock was requested in at least one session; the command
// fails when there was nobody to lock or every request failed.
func handleLock(h *Heartbeat, _ Command) tools.CommandResult {
	start := time.Now()
	targets, err := h.sessionLockTargets(runtime.GOOS)
	if err != nil {
		return tools.NewErrorResult(err, time.Since(start).Milliseconds())
	}
	return lockUserSessions(targets)
}

// sessionLockTargets returns the sessions to lock on goos, or why lock cannot
// run there.
func (h *Heartbeat) sessionLockTargets(goos string) ([]sessionLockTarget, error) {
	switch goos {
	case "windows":
		var sessions []*sessionbroker.Session
		if h != nil && h.sessionBroker != nil {
			sessions = h.sessionBroker.SessionsWithScope("run_as_user")
		}
		targets := windowsLockTargets(sessions)
		if len(targets) == 0 {
			return nil, errors.New("lock: no signed-in user session to lock: no Breeze user helper is connected in any session")
		}
		return targets, nil
	case "linux":
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		sessions, err := listLinuxSessions(ctx)
		if err != nil {
			return nil, fmt.Errorf("lock: could not list signed-in sessions: %w", err)
		}
		targets := linuxLockTargets(sessions, lockLinuxSession)
		if len(targets) == 0 {
			return nil, errors.New("lock: no signed-in graphical session to lock")
		}
		return targets, nil
	case "darwin":
		return nil, errLockMacOS
	default:
		return nil, fmt.Errorf("lock: not supported on %s", goos)
	}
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
		who := s.Username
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
		targets = append(targets, helperLockTarget(p.label, p.session))
	}
	return targets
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
// LockWorkStation. rundll32 exits 0 once the call was made: LockWorkStation is
// asynchronous, and its own result is not passed back.
func helperLockTarget(label string, sender commandSender) sessionLockTarget {
	return sessionLockTarget{label: label, lock: func() error {
		name, args := windowsLockCommand()
		_, stderr, exitCode, err := sendUserExec(sender, name, args, helperLockTimeout)
		if err != nil {
			return err
		}
		if exitCode != 0 {
			if msg := strings.TrimSpace(stderr); msg != "" {
				return fmt.Errorf("rundll32 exit %d: %s", exitCode, msg)
			}
			return fmt.Errorf("rundll32 exit %d", exitCode)
		}
		return nil
	}}
}

// linuxLockTargets returns one target per graphical session, each locked by
// logind session ID. The ID is logind's own, from linuxsession.List.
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
			lock:  func() error { return lockSession(id) },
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

// lockUserSessions requests a lock in each target session. It succeeds only
// when the request was made in at least one session; sessions where it could
// not be made are listed in the result with the reason.
func lockUserSessions(targets []sessionLockTarget) tools.CommandResult {
	start := time.Now()
	if len(targets) == 0 {
		return tools.NewErrorResult(errors.New("lock: no signed-in user session to lock"), time.Since(start).Milliseconds())
	}

	requested := make([]string, 0, len(targets))
	var failed []map[string]string
	for _, target := range targets {
		if err := target.lock(); err != nil {
			failed = append(failed, map[string]string{"session": target.label, "error": err.Error()})
			continue
		}
		requested = append(requested, target.label)
	}

	if len(requested) == 0 {
		reasons := make([]string, 0, len(failed))
		for _, f := range failed {
			reasons = append(reasons, f["session"]+": "+f["error"])
		}
		return tools.NewErrorResult(
			fmt.Errorf("lock: the lock could not be requested in any session (%s)", strings.Join(reasons, "; ")),
			time.Since(start).Milliseconds(),
		)
	}

	result := map[string]any{
		"command": tools.CmdLock,
		// Requested, not observed: the OS locks asynchronously after the call.
		"lockRequestedSessions": requested,
	}
	if len(failed) > 0 {
		result["failedSessions"] = failed
	}
	return tools.NewSuccessResult(result, time.Since(start).Milliseconds())
}
