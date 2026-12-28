//go:build linux

package sessionbroker

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/user"
	"strconv"
	"syscall"

	"github.com/breeze-rmm/agent/internal/patching/linuxsession"
)

// linuxStaleHelperProcs is the real process table.
type linuxStaleHelperProcs struct {
	procScanner
}

func (linuxStaleHelperProcs) Terminate(pid int) error {
	if err := syscall.Kill(pid, syscall.SIGTERM); err != nil && !errors.Is(err, syscall.ESRCH) {
		return err
	}
	return nil
}

// linuxStaleHelperSystemd reaches users' systemd managers the way the Linux
// desktop helper spawner does: fixed system binaries, a fixed minimal
// environment, a deadline per call and the same systemd >= 248 probe.
type linuxStaleHelperSystemd struct {
	probe *systemdVersionProbe
}

func (s linuxStaleHelperSystemd) Reachable(ctx context.Context, uid uint32, username string) error {
	if !validLinuxUsername(username) {
		return fmt.Errorf("%w: user name", ErrLinuxDesktopSpawnSpecInvalid)
	}
	if err := s.probe.check(ctx); err != nil {
		return err
	}
	bus := "/run/user/" + strconv.FormatUint(uint64(uid), 10) + "/bus"
	if fi, err := os.Lstat(bus); err != nil || fi.Mode()&os.ModeSocket == 0 {
		return fmt.Errorf("%w: no user bus for uid %d", ErrLinuxDesktopUserManagerUnavailable, uid)
	}
	return nil
}

func (s linuxStaleHelperSystemd) RestartUnit(ctx context.Context, username, unit string) error {
	if !validLinuxUsername(username) {
		return fmt.Errorf("%w: user name", ErrLinuxDesktopSpawnSpecInvalid)
	}
	bin, err := linuxsession.ResolveSystemBinary("systemctl")
	if err != nil {
		return fmt.Errorf("%w: %v", ErrLinuxDesktopSpawnUnsupported, err)
	}
	_, stderr, err := runSpawnCommand(ctx, bin, buildSystemctlRestartArgv(username, unit), "")
	if err != nil {
		return fmt.Errorf("systemctl restart %s: %w: %s", unit, err, spawnStderrForError(stderr, ""))
	}
	return nil
}

func (s linuxStaleHelperSystemd) StartRelaunch(ctx context.Context, username, unit, agentExe string, env []string) error {
	if !validLinuxUsername(username) || !isRelaunchUnitName(unit) {
		return fmt.Errorf("%w: relaunch target", ErrLinuxDesktopSpawnSpecInvalid)
	}
	bin, err := linuxsession.ResolveSystemBinary("systemd-run")
	if err != nil {
		return fmt.Errorf("%w: %v", ErrLinuxDesktopSpawnUnsupported, err)
	}
	_, stderr, err := runSpawnCommand(ctx, bin, buildStaleHelperRelaunchArgv(username, unit, agentExe, env), "")
	if err != nil {
		msg := spawnStderrForError(stderr, "")
		switch sentinel := classifySystemdRunFailure(msg); {
		case errors.Is(sentinel, ErrLinuxDesktopUnitExists):
			return fmt.Errorf("%w: %s", errStaleHelperUnitExists, msg)
		case sentinel != nil:
			return fmt.Errorf("%w: %s", sentinel, msg)
		}
		return fmt.Errorf("systemd-run: %w: %s", err, msg)
	}
	return nil
}

func lookupLinuxUsername(uid uint32) (string, error) {
	u, err := user.LookupId(strconv.FormatUint(uint64(uid), 10))
	if err != nil {
		return "", err
	}
	return u.Username, nil
}

// StartStaleUserHelperRelaunch records signed-in users' helpers that still
// run a replaced copy of the agent binary and moves them onto the new one
// (#13358). Call once at startup, BEFORE the broker listens: the recording is
// synchronous and cheap; the restarts run in the background and stop with
// stop. Root only — a non-root agent cannot reach other users' managers.
func StartStaleUserHelperRelaunch(stop <-chan struct{}) {
	if os.Geteuid() != 0 {
		return
	}
	exe, err := os.Executable()
	if err != nil {
		staleHelperLogf("WARN", "could not check signed-in users' helpers after the agent restart; they take the new version at their next sign-in",
			"error", err.Error())
		return
	}
	r := newStaleUserHelperRelauncher(
		linuxStaleHelperProcs{procScanner{root: "/proc", lookupUser: lookupLinuxUsername}},
		linuxStaleHelperSystemd{probe: &systemdVersionProbe{run: runSystemdRunVersion}},
		exe,
	)
	defer recoverStaleHelperPanic()
	if r.Plan() == 0 {
		return
	}
	go func() {
		defer recoverStaleHelperPanic()
		ctx, cancel := context.WithTimeout(context.Background(), staleUserHelperSweepTimeout)
		defer cancel()
		go func() {
			select {
			case <-stop:
				cancel()
			case <-ctx.Done():
			}
		}()
		r.Relaunch(ctx)
	}()
}

// recoverStaleHelperPanic keeps a malformed /proc entry from taking the agent
// down: this sweep is best effort.
func recoverStaleHelperPanic() {
	if v := recover(); v != nil {
		staleHelperLogf("WARN", "the check of signed-in users' helpers failed; they take the new agent version at their next sign-in",
			"panic", fmt.Sprint(v))
	}
}
