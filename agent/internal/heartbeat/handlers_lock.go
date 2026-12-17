package heartbeat

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

// sessionLockTimeout bounds one lock call in one session. Locking returns at
// once on every platform; the bound only stops a wedged helper from holding
// the command.
const sessionLockTimeout = 30 * time.Second

// errLockNoSession is the result when no signed-in session has a connected
// user helper: there is nobody to lock, and the service itself cannot lock a
// user's desktop.
var errLockNoSession = errors.New("lock: no signed-in user session with a connected Breeze user helper, so there is nothing to lock")

// errLockMacOS is the result on macOS. The agent's minimum macOS has no
// CGSession binary (it was in the User.menu bundle macOS 11 removed), and
// Apple offers no public API a daemon or user agent can call to lock the
// screen. The agent refuses rather than reporting a lock it cannot make.
var errLockMacOS = errors.New("lock: not supported on macOS: macOS offers no supported way for the agent to lock a signed-in user's screen")

// sessionLockTarget is one connected user helper, in one signed-in session,
// that can run the lock as that session's user.
type sessionLockTarget struct {
	label  string // names the session in the result: "session 2", "uid 1000"
	sender commandSender
}

// sessionLockCommand is one program the helper runs as the user to lock its
// own session. Every argument is fixed here: nothing comes from the server.
type sessionLockCommand struct {
	name string
	args []string
}

// handleLock locks every signed-in user session that has a connected user
// helper (#14375). The service runs outside the user's session (session 0 on
// Windows, root with no logind session on Linux), so the lock is run by each
// session's own helper through its existing run_as_user "exec" command.
func handleLock(h *Heartbeat, _ Command) tools.CommandResult {
	return lockUserSessionsHere(h.sessionLockTargets())
}

// lockUserSessionsHere is lockUserSessions for the platform the agent runs on.
func lockUserSessionsHere(targets []sessionLockTarget) tools.CommandResult {
	return lockUserSessions(runtime.GOOS, targets)
}

// sessionLockTargets returns one target per signed-in session with a
// connected user-role helper holding run_as_user, in a stable order.
func (h *Heartbeat) sessionLockTargets() []sessionLockTarget {
	if h == nil || h.sessionBroker == nil {
		return nil
	}
	return lockTargetsFrom(runtime.GOOS, h.sessionBroker.SessionsWithScope("run_as_user"))
}

func lockTargetsFrom(goos string, sessions []*sessionbroker.Session) []sessionLockTarget {
	byLabel := make(map[string]*sessionbroker.Session)
	for _, s := range sessions {
		if s == nil || s.HelperRole != ipc.HelperRoleUser || !s.HasScope("run_as_user") {
			continue
		}
		label := lockSessionLabel(goos, s)
		// Two helpers in one session (a restart race) lock it once.
		if prev, ok := byLabel[label]; !ok || s.PID > prev.PID {
			byLabel[label] = s
		}
	}
	labels := make([]string, 0, len(byLabel))
	for label := range byLabel {
		labels = append(labels, label)
	}
	sort.Strings(labels)
	targets := make([]sessionLockTarget, 0, len(labels))
	for _, label := range labels {
		targets = append(targets, sessionLockTarget{label: label, sender: byLabel[label]})
	}
	return targets
}

func lockSessionLabel(goos string, s *sessionbroker.Session) string {
	if goos == "windows" && s.WinSessionID != "" {
		return "session " + s.WinSessionID
	}
	if s.Username != "" {
		return "user " + s.Username
	}
	return "uid " + s.IdentityKey
}

// sessionLockCommands returns what a helper runs, in order until one works,
// to lock its own session on goos.
func sessionLockCommands(goos string) ([]sessionLockCommand, error) {
	switch goos {
	case "windows":
		// LockWorkStation acts on the caller's own interactive desktop, which
		// is why it runs in the user's helper and not in the service.
		root := os.Getenv("SystemRoot")
		if root == "" {
			root = `C:\Windows`
		}
		return []sessionLockCommand{{
			name: strings.TrimRight(root, `\/`) + `\System32\rundll32.exe`,
			args: []string{"user32.dll,LockWorkStation"},
		}}, nil
	case "linux":
		// Run as the session's user, loginctl lock-session with no ID locks
		// the caller's session; dm-tool covers LightDM without logind.
		return []sessionLockCommand{
			{name: "loginctl", args: []string{"lock-session"}},
			{name: "dm-tool", args: []string{"lock"}},
		}, nil
	case "darwin":
		return nil, errLockMacOS
	default:
		return nil, fmt.Errorf("lock: not supported on %s", goos)
	}
}

// lockUserSessions asks each target's helper to lock its session. It succeeds
// only when a lock was requested in at least one session; sessions that could
// not be locked are listed in the result.
func lockUserSessions(goos string, targets []sessionLockTarget) tools.CommandResult {
	start := time.Now()
	commands, err := sessionLockCommands(goos)
	if err != nil {
		return tools.NewErrorResult(err, time.Since(start).Milliseconds())
	}
	if len(targets) == 0 {
		return tools.NewErrorResult(errLockNoSession, time.Since(start).Milliseconds())
	}

	locked := make([]string, 0, len(targets))
	var failed []map[string]string
	for _, target := range targets {
		if err := lockOneSession(target.sender, commands); err != nil {
			failed = append(failed, map[string]string{"session": target.label, "error": err.Error()})
			continue
		}
		locked = append(locked, target.label)
	}

	if len(locked) == 0 {
		reasons := make([]string, 0, len(failed))
		for _, f := range failed {
			reasons = append(reasons, f["session"]+": "+f["error"])
		}
		return tools.NewErrorResult(
			fmt.Errorf("lock: no session was locked (%s)", strings.Join(reasons, "; ")),
			time.Since(start).Milliseconds(),
		)
	}

	result := map[string]any{
		"command":        tools.CmdLock,
		"lockedSessions": locked,
	}
	if len(failed) > 0 {
		result["failedSessions"] = failed
	}
	return tools.NewSuccessResult(result, time.Since(start).Milliseconds())
}

// lockOneSession runs the lock commands in one helper until one exits 0.
func lockOneSession(sender commandSender, commands []sessionLockCommand) error {
	attempts := make([]string, 0, len(commands))
	for _, c := range commands {
		_, stderr, exitCode, err := sendUserExec(sender, c.name, c.args, sessionLockTimeout)
		if err == nil && exitCode == 0 {
			return nil
		}
		reason := ""
		switch {
		case err != nil:
			reason = err.Error()
		case strings.TrimSpace(stderr) != "":
			reason = fmt.Sprintf("exit %d: %s", exitCode, strings.TrimSpace(stderr))
		default:
			reason = fmt.Sprintf("exit %d", exitCode)
		}
		attempts = append(attempts, filepath.Base(c.name)+" "+reason)
	}
	return errors.New(strings.Join(attempts, "; "))
}
