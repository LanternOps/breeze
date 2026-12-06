package sessionbroker

// Moving signed-in users' helpers onto the new binary after the agent
// restarts (#13358).
//
// A `breeze-agent user-helper` keeps executing the inode it was started from.
// After a self-update (or any install) renames a new agent binary into place
// and the agent restarts, the helper's /proc/<pid>/exe reads
// "<agent path> (deleted)". When it reconnects (its reconnect backoff is at
// least 30 s) the broker cannot resolve that path, refuses it permanently
// ("binary path mismatch") and the helper exits with code 2. A helper run by
// the breeze-agent-user systemd user unit comes back through Restart=; one
// started from the desktop's autostart entry does not, and the user has no
// helper until they sign in again.
//
// At startup, before the broker listens, the agent records every such stale
// helper (pid, user, owning unit, session environment) and then moves each
// one onto the new binary, the same way agent/scripts/install/install-linux.sh
// does after an install (#13234):
//
//   - Owned by a Breeze systemd user service (the shipped unit, an earlier
//     relaunch unit, or the unit systemd-xdg-autostart-generator made from the
//     autostart entry): restart that unit. No second helper is started.
//   - Otherwise (a desktop's own autostart scope): stop it and start
//     `breeze-agent user-helper` in the user's systemd manager with
//     `systemd-run -M <user>@ --user`, carrying the old helper's display and
//     session-bus variables. The unit is named breeze-agent-user-relaunch-<pid>,
//     the same name the install script uses, so when both run after one
//     install only one of them starts a helper.
//   - No reachable user manager (systemd older than 248, no user bus): one
//     log line per user; the helper takes the new version at next sign-in.
//
// Bounds: the sweep runs once per agent process, acts on at most
// maxStaleUserHelpers helpers, and only on helpers whose executable was
// replaced, which a relaunched helper never is. The relaunch unit does not
// restart a helper that exits 2 (a permanent refusal) or 0.
//
// The parsing and the decision logic are untagged so every host tests them;
// the process signal and the systemd calls live in stale_user_helper_linux.go.

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// maxStaleUserHelpers bounds one sweep.
	maxStaleUserHelpers = 32
	// staleUserHelperExitWait is how long a stopped stale helper gets to exit
	// before it is left alone (matches install-linux.sh).
	staleUserHelperExitWait = 10 * time.Second
	// staleUserHelperPoll is how often an exit is checked during that wait.
	staleUserHelperPoll = 500 * time.Millisecond
	// staleUserHelperSweepTimeout bounds the whole relaunch pass.
	staleUserHelperSweepTimeout = 3 * time.Minute
	// staleUserHelperRelaunchPrefix names relaunch units. Shared with
	// install-linux.sh: keep the two in step.
	staleUserHelperRelaunchPrefix = "breeze-agent-user-relaunch-"
	// maxStaleHelperEnvValue bounds one carried environment value.
	maxStaleHelperEnvValue = 1024
)

// staleUserHelperEnvKeys are the session variables carried from the old
// helper to its replacement so notifications and prompts keep working. Same
// list as install-linux.sh.
var staleUserHelperEnvKeys = []string{
	"DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS",
	"XDG_SESSION_TYPE", "XDG_CURRENT_DESKTOP", "XDG_SESSION_ID",
}

// staleUserHelper is one recorded helper still running a replaced binary.
type staleUserHelper struct {
	PID      int
	UID      uint32
	Username string
	// Unit is the Breeze-owned systemd user service that runs the helper, or
	// "" when it runs anywhere else (a desktop autostart scope).
	Unit string
	// Env holds KEY=VALUE pairs from staleUserHelperEnvKeys.
	Env []string
}

// staleHelperProcs is the process table.
type staleHelperProcs interface {
	// Scan lists stale helpers of any of exes, at most max.
	Scan(exes []string, max int) ([]staleUserHelper, error)
	// IsStale reports whether pid is still a helper running a replaced copy
	// of one of exes (false once it has exited or the pid was reused).
	IsStale(pid int, exes []string) bool
	// LiveHelper reports whether uid already runs a helper on the current
	// binary (one of exes, not replaced).
	LiveHelper(uid uint32, exes []string) bool
	// Terminate asks pid to exit (SIGTERM).
	Terminate(pid int) error
}

// staleHelperSystemd is the user's systemd manager.
type staleHelperSystemd interface {
	// Reachable reports whether a unit can be started in uid's user manager.
	Reachable(ctx context.Context, uid uint32, username string) error
	// RestartUnit restarts unit in username's user manager.
	RestartUnit(ctx context.Context, username, unit string) error
	// StartRelaunch starts `agentExe user-helper` as unit in username's user
	// manager with env.
	StartRelaunch(ctx context.Context, username, unit, agentExe string, env []string) error
}

// errStaleHelperUnitExists means the relaunch unit already exists: something
// else (the install script, run after the same install) started it.
var errStaleHelperUnitExists = errors.New("relaunch unit already exists")

// staleUserHelperRelauncher records and relaunches stale helpers. Each
// instance acts at most once.
type staleUserHelperRelauncher struct {
	procs    staleHelperProcs
	systemd  staleHelperSystemd
	agentExe string   // the path a relaunched helper runs
	exes     []string // paths a stale helper's exe may name
	sleep    func(context.Context, time.Duration) bool

	planOnce     sync.Once
	relaunchOnce sync.Once
	planned      []staleUserHelper
}

// newStaleUserHelperRelauncher builds a relauncher for agentExe (this
// process's executable). exes also holds its symlink-resolved form.
func newStaleUserHelperRelauncher(procs staleHelperProcs, systemd staleHelperSystemd, agentExe string) *staleUserHelperRelauncher {
	exes := []string{filepath.Clean(agentExe)}
	if resolved, err := filepath.EvalSymlinks(agentExe); err == nil && filepath.Clean(resolved) != exes[0] {
		exes = append(exes, filepath.Clean(resolved))
	}
	return &staleUserHelperRelauncher{
		procs:    procs,
		systemd:  systemd,
		agentExe: exes[len(exes)-1],
		exes:     exes,
		sleep:    sleepCtx,
	}
}

func sleepCtx(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

// Plan records the stale helpers. It is cheap (reads /proc) and runs before
// the broker listens, so a helper that is refused and exits afterwards is
// still brought back. Only the first call scans.
func (r *staleUserHelperRelauncher) Plan() int {
	r.planOnce.Do(func() {
		helpers, err := r.procs.Scan(r.exes, maxStaleUserHelpers)
		if err != nil {
			staleHelperLogf("WARN", "could not check signed-in users' helpers after the agent restart; they take the new version at their next sign-in",
				"error", err.Error())
			return
		}
		// Unit-owned helpers first: restarting a unit gives its user a helper
		// on the new binary, which the autostart pass then sees and does not
		// duplicate.
		slices.SortStableFunc(helpers, func(a, b staleUserHelper) int {
			switch {
			case a.Unit != "" && b.Unit == "":
				return -1
			case a.Unit == "" && b.Unit != "":
				return 1
			}
			return 0
		})
		r.planned = helpers
		if len(helpers) > 0 {
			staleHelperLogf("INFO", "found signed-in users' helpers still running the previous agent binary",
				"count", len(helpers))
		}
	})
	return len(r.planned)
}

// Relaunch moves every planned helper onto the new binary. Only the first
// call acts; errors are logged, never returned.
func (r *staleUserHelperRelauncher) Relaunch(ctx context.Context) {
	r.relaunchOnce.Do(func() {
		restarted := map[string]bool{}   // user:unit already restarted
		unreachable := map[uint32]bool{} // users already reported
		for _, h := range r.planned {
			if ctx.Err() != nil {
				staleHelperLogf("WARN", "stopped moving signed-in users' helpers onto the new agent binary; the rest take it at their next sign-in",
					"error", ctx.Err().Error())
				return
			}
			if h.Unit != "" {
				r.restartUnit(ctx, h, restarted, unreachable)
				continue
			}
			r.relaunch(ctx, h, unreachable)
		}
	})
}

// restartUnit restarts the Breeze user unit that runs h, once per unit.
func (r *staleUserHelperRelauncher) restartUnit(ctx context.Context, h staleUserHelper, restarted map[string]bool, unreachable map[uint32]bool) {
	key := h.Username + ":" + h.Unit
	if restarted[key] || unreachable[h.UID] {
		return
	}
	restarted[key] = true
	if err := r.systemd.RestartUnit(ctx, h.Username, h.Unit); err != nil {
		if errors.Is(err, ErrLinuxDesktopUserManagerUnavailable) || errors.Is(err, ErrLinuxDesktopSpawnUnsupported) {
			unreachable[h.UID] = true
			staleHelperLogf("WARN", "cannot reach this user's systemd manager to restart their helper; it takes the new agent version at their next sign-in",
				"user", h.Username, "unit", h.Unit, "error", err.Error())
			return
		}
		staleHelperLogf("WARN", "could not restart a user's helper unit on the new agent binary; it takes the new version at the user's next sign-in",
			"user", h.Username, "unit", h.Unit, "error", err.Error())
		return
	}
	staleHelperLogf("INFO", "restarted a user's helper unit on the new agent binary",
		"user", h.Username, "unit", h.Unit)
}

// relaunch stops a helper outside any Breeze unit and starts its
// replacement in the user's systemd manager.
func (r *staleUserHelperRelauncher) relaunch(ctx context.Context, h staleUserHelper, unreachable map[uint32]bool) {
	if unreachable[h.UID] {
		return
	}
	if err := r.systemd.Reachable(ctx, h.UID, h.Username); err != nil {
		unreachable[h.UID] = true
		staleHelperLogf("WARN", "cannot reach this user's systemd manager to restart their helper; it takes the new agent version at their next sign-in",
			"user", h.Username, "pid", h.PID, "error", err.Error())
		return
	}

	if r.procs.IsStale(h.PID, r.exes) {
		if err := r.procs.Terminate(h.PID); err != nil {
			staleHelperLogf("WARN", "could not stop a user's helper running the previous agent binary; it keeps running until their next sign-in",
				"user", h.Username, "pid", h.PID, "error", err.Error())
			return
		}
		if !r.waitExit(ctx, h.PID) {
			if ctx.Err() != nil {
				staleHelperLogf("WARN", "the agent stopped while a user's helper was being moved to the new binary; it was asked to exit and returns at their next sign-in",
					"user", h.Username, "pid", h.PID)
				return
			}
			staleHelperLogf("WARN", "a user's helper running the previous agent binary did not exit; it keeps running until their next sign-in",
				"user", h.Username, "pid", h.PID)
			return
		}
	}

	// A helper on the new binary already serves this user (their user unit
	// restarted it, or the install script relaunched it): do not start a
	// second one.
	if r.procs.LiveHelper(h.UID, r.exes) {
		staleHelperLogf("INFO", "a user's helper already runs the new agent binary; not starting another",
			"user", h.Username, "pid", h.PID)
		return
	}

	unit := relaunchUnitName(h.PID)
	if err := r.systemd.StartRelaunch(ctx, h.Username, unit, r.agentExe, h.Env); err != nil {
		if errors.Is(err, errStaleHelperUnitExists) {
			staleHelperLogf("INFO", "a user's helper was already relaunched on the new agent binary",
				"user", h.Username, "unit", unit)
			return
		}
		if errors.Is(err, ErrLinuxDesktopUserManagerUnavailable) || errors.Is(err, ErrLinuxDesktopSpawnUnsupported) {
			unreachable[h.UID] = true
		}
		staleHelperLogf("WARN", "could not start a user's helper on the new agent binary; it returns at their next sign-in",
			"user", h.Username, "pid", h.PID, "unit", unit, "error", err.Error())
		return
	}
	staleHelperLogf("INFO", "started a user's helper on the new agent binary",
		"user", h.Username, "unit", unit)
}

// waitExit waits up to staleUserHelperExitWait for pid to stop being stale.
func (r *staleUserHelperRelauncher) waitExit(ctx context.Context, pid int) bool {
	for range int(staleUserHelperExitWait / staleUserHelperPoll) {
		if !r.procs.IsStale(pid, r.exes) {
			return true
		}
		if !r.sleep(ctx, staleUserHelperPoll) {
			return false
		}
	}
	return !r.procs.IsStale(pid, r.exes)
}

// ---- pure parsing, shared with the Linux process table ----

// staleExeTarget reports whether link (a /proc/<pid>/exe target) names a
// replaced copy of one of exes.
func staleExeTarget(link string, exes []string) bool {
	path, ok := strings.CutSuffix(link, " (deleted)")
	if !ok {
		return false
	}
	for _, exe := range exes {
		if path == exe {
			return true
		}
	}
	return false
}

// cmdlineIsUserHelper reports whether a /proc/<pid>/cmdline runs the
// user-helper subcommand.
func cmdlineIsUserHelper(cmdline []byte) bool {
	args := strings.Split(strings.TrimRight(string(cmdline), "\x00"), "\x00")
	return len(args) >= 2 && args[1] == "user-helper"
}

// parseStatusRealUID reads the real uid from /proc/<pid>/status.
func parseStatusRealUID(status []byte) (uint32, bool) {
	for line := range strings.SplitSeq(string(status), "\n") {
		rest, ok := strings.CutPrefix(line, "Uid:")
		if !ok {
			continue
		}
		fields := strings.Fields(rest)
		if len(fields) == 0 {
			return 0, false
		}
		v, err := strconv.ParseUint(fields[0], 10, 32)
		if err != nil {
			return 0, false
		}
		return uint32(v), true
	}
	return 0, false
}

// staleHelperUnitFromCgroup returns the Breeze-owned systemd user service a
// process runs in, from its /proc/<pid>/cgroup, or "". Only units that exist
// to run the helper count — never a session or compositor service that
// happens to hold it. Same patterns as install-linux.sh.
func staleHelperUnitFromCgroup(cgroup []byte, uid uint32) string {
	var path string
	for line := range strings.SplitSeq(string(cgroup), "\n") {
		if rest, ok := strings.CutPrefix(line, "0::"); ok {
			path = rest
			break
		}
		if _, rest, ok := strings.Cut(line, ":name=systemd:"); ok && path == "" {
			path = rest
		}
	}
	managerSeg := "/user@" + strconv.FormatUint(uint64(uid), 10) + ".service/"
	i := strings.Index(path, managerSeg)
	if i < 0 {
		return ""
	}
	unit := path[strings.LastIndex(path, "/")+1:]
	if !strings.HasSuffix(unit, ".service") {
		return ""
	}
	switch {
	case unit == "breeze-agent-user.service":
		return unit
	case strings.HasPrefix(unit, staleUserHelperRelaunchPrefix) && isRelaunchUnitName(unit):
		return unit
	case strings.HasPrefix(unit, "app-") && strings.HasSuffix(unit, "@autostart.service") &&
		autostartUnitNamesHelper(unit):
		return unit
	}
	return ""
}

// autostartUnitNamesHelper matches app-*breeze*agent*user*@autostart.service.
func autostartUnitNamesHelper(unit string) bool {
	rest := unit
	for _, part := range []string{"breeze", "agent", "user"} {
		i := strings.Index(rest, part)
		if i < 0 {
			return false
		}
		rest = rest[i+len(part):]
	}
	return true
}

// relaunchUnitName names the unit that replaces the helper with pid.
func relaunchUnitName(pid int) string {
	return staleUserHelperRelaunchPrefix + strconv.Itoa(pid) + ".service"
}

func isRelaunchUnitName(unit string) bool {
	n, ok := strings.CutPrefix(unit, staleUserHelperRelaunchPrefix)
	if !ok {
		return false
	}
	n, ok = strings.CutSuffix(n, ".service")
	if !ok || n == "" || len(n) > 10 {
		return false
	}
	for _, c := range n {
		if c < '0' || c > '9' {
			return false
		}
	}
	return true
}

// filterStaleHelperEnv keeps the carried session variables from a
// /proc/<pid>/environ, dropping any value that is empty, too long or holds a
// control character.
func filterStaleHelperEnv(environ []byte) []string {
	var out []string
	seen := map[string]bool{}
	for kv := range strings.SplitSeq(string(environ), "\x00") {
		k, v, ok := strings.Cut(kv, "=")
		if !ok || seen[k] || v == "" || len(v) > maxStaleHelperEnvValue || !staleHelperEnvKey(k) {
			continue
		}
		if strings.ContainsFunc(v, func(r rune) bool { return r < 0x20 || r == 0x7f }) {
			continue
		}
		seen[k] = true
		out = append(out, k+"="+v)
	}
	return out
}

func staleHelperEnvKey(k string) bool {
	for _, want := range staleUserHelperEnvKeys {
		if k == want {
			return true
		}
	}
	return false
}

// buildStaleHelperRelaunchArgv is the systemd-run argv for a relaunch. Restart
// is on-failure like the shipped unit, except that exit 2 — the helper's
// permanent-refusal code (policy, platform, identity) — is never restarted,
// so a helper the broker refuses does not loop.
func buildStaleHelperRelaunchArgv(username, unit, agentExe string, env []string) []string {
	argv := []string{
		"-M", username + "@", "--user", "--collect", "--quiet",
		"--unit=" + unit, "--service-type=exec",
		"--property=Restart=on-failure", "--property=RestartSec=10",
		"--property=RestartPreventExitStatus=2",
	}
	for _, kv := range env {
		argv = append(argv, "--setenv="+kv)
	}
	return append(argv, "--", agentExe, "user-helper")
}

// buildSystemctlRestartArgv restarts one unit in username's user manager.
func buildSystemctlRestartArgv(username, unit string) []string {
	return []string{"-M", username + "@", "--user", "restart", unit}
}

// procScanner reads a /proc tree. root is "/proc" in production.
type procScanner struct {
	root       string
	lookupUser func(uid uint32) (string, error)
}

// staleHelperLogf is the log sink, replaceable in tests.
var staleHelperLogf = func(level, msg string, kv ...any) {
	switch level {
	case "WARN":
		log.Warn(msg, kv...)
	default:
		log.Info(msg, kv...)
	}
}

// Scan lists stale helpers of any of exes, at most max. Root's own processes
// and users that do not resolve are skipped: a helper never runs as root.
func (p procScanner) Scan(exes []string, max int) ([]staleUserHelper, error) {
	pids, err := p.pids()
	if err != nil {
		return nil, err
	}
	var out []staleUserHelper
	for _, pid := range pids {
		if !p.IsStale(pid, exes) {
			continue
		}
		if len(out) >= max {
			staleHelperLogf("WARN", "more signed-in users' helpers run the previous agent binary than one pass handles; the rest take the new version at their next sign-in",
				"limit", max, "skippedPid", pid)
			break
		}
		uid, ok := p.uid(pid)
		if !ok {
			staleHelperLogf("WARN", "could not read the owner of a helper running the previous agent binary; leaving it until its user's next sign-in", "pid", pid)
			continue
		}
		if uid == 0 {
			continue // a user helper never runs as root
		}
		username, err := p.lookupUser(uid)
		if err != nil || !validLinuxUsername(username) {
			staleHelperLogf("WARN", "could not resolve the user of a helper running the previous agent binary; leaving it until their next sign-in",
				"pid", pid, "uid", uid, "error", fmt.Sprint(err))
			continue
		}
		h := staleUserHelper{PID: pid, UID: uid, Username: username}
		// Without the cgroup a unit-owned helper would be taken for an
		// autostart one and get a second helper beside its unit's restart.
		cgroup, err := p.read(pid, "cgroup")
		if err != nil {
			staleHelperLogf("WARN", "could not tell what started a helper running the previous agent binary; leaving it until its user's next sign-in",
				"pid", pid, "user", username, "error", err.Error())
			continue
		}
		h.Unit = staleHelperUnitFromCgroup(cgroup, uid)
		if environ, err := p.read(pid, "environ"); err == nil {
			h.Env = filterStaleHelperEnv(environ)
		} else {
			staleHelperLogf("WARN", "could not read a stale helper's session environment; its replacement starts without the display and session bus variables",
				"pid", pid, "user", username, "error", err.Error())
		}
		out = append(out, h)
	}
	return out, nil
}

// IsStale reports whether pid is a helper running a replaced copy of one of
// exes. A zombie (exe unreadable) or a reused pid is not.
func (p procScanner) IsStale(pid int, exes []string) bool {
	link, err := p.readlink(pid, "exe")
	return err == nil && staleExeTarget(link, exes) && p.isHelper(pid)
}

// LiveHelper reports whether uid runs a helper on the current binary.
func (p procScanner) LiveHelper(uid uint32, exes []string) bool {
	pids, err := p.pids()
	if err != nil {
		return false
	}
	for _, pid := range pids {
		link, err := p.readlink(pid, "exe")
		if err != nil || !slices.Contains(exes, link) || !p.isHelper(pid) {
			continue
		}
		if u, ok := p.uid(pid); ok && u == uid {
			return true
		}
	}
	return false
}

func (p procScanner) readlink(pid int, name string) (string, error) {
	return os.Readlink(filepath.Join(p.root, strconv.Itoa(pid), name))
}

func (p procScanner) read(pid int, name string) ([]byte, error) {
	return os.ReadFile(filepath.Join(p.root, strconv.Itoa(pid), name))
}

// pids lists the numeric entries of the tree.
func (p procScanner) pids() ([]int, error) {
	entries, err := os.ReadDir(p.root)
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", p.root, err)
	}
	var out []int
	for _, e := range entries {
		if n, err := strconv.Atoi(e.Name()); err == nil && n > 0 {
			out = append(out, n)
		}
	}
	return out, nil
}

func (p procScanner) isHelper(pid int) bool {
	cmdline, err := p.read(pid, "cmdline")
	return err == nil && cmdlineIsUserHelper(cmdline)
}

func (p procScanner) uid(pid int) (uint32, bool) {
	status, err := p.read(pid, "status")
	if err != nil {
		return 0, false
	}
	return parseStatusRealUID(status)
}
