package helper

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	"github.com/breeze-rmm/agent/internal/patching/linuxsession"
	"github.com/breeze-rmm/agent/internal/procspawn"
)

const desktopEntryPath = "/etc/xdg/autostart/breeze-helper.desktop"

func packageExtension() string { return ".AppImage" }

// uninstallPackage removes the installed AppImage. Idempotent.
func uninstallPackage() error {
	binaryPath := defaultBinaryPath()
	err := os.Remove(binaryPath)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove binary: %w", err)
	}
	if err == nil {
		log.Info("AppImage removed", "path", binaryPath)
	}
	return nil
}

// installPackage copies the AppImage to the target path and makes it executable.
// AppImages are self-contained and directly runnable.
func installPackage(appImagePath, binaryPath, _ string) error {
	if err := os.MkdirAll(filepath.Dir(binaryPath), 0755); err != nil {
		return fmt.Errorf("create binary dir: %w", err)
	}

	src, err := os.Open(appImagePath)
	if err != nil {
		return fmt.Errorf("open appimage: %w", err)
	}
	defer src.Close()

	dst, err := os.OpenFile(binaryPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0755)
	if err != nil {
		return fmt.Errorf("create binary: %w", err)
	}
	defer dst.Close()

	if _, err := io.Copy(dst, src); err != nil {
		return fmt.Errorf("copy appimage: %w", err)
	}

	log.Info("AppImage installed", "path", binaryPath)
	return nil
}

func removeAutoStart() error {
	if err := os.Remove(desktopEntryPath); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove desktop entry: %w", err)
	}
	return nil
}

func stopByPID(pid int) error {
	if pid <= 0 {
		return fmt.Errorf("invalid pid %d", pid)
	}
	if err := syscall.Kill(pid, syscall.SIGTERM); err != nil && !errors.Is(err, syscall.ESRCH) {
		return fmt.Errorf("kill pid %d: %w", pid, err)
	}
	return nil
}

// stopByPIDIfOurs terminates pid only if it is a Breeze helper process. It
// verifies the image path (via /proc/<pid>/exe) and, if it matches, signals the
// process. Returns (true, nil) when the helper was signalled, (false, nil) when
// the pid is gone or is not a helper, and (false, err) when a confirmed helper
// could not be signalled.
//
// Unlike Windows (#2531), POSIX has no persistent handle to pin the process
// object across the check and the kill, so a two-syscall window technically
// remains. It is not the reported vulnerability: POSIX allocates PIDs roughly
// monotonically and wraps only after exhausting the whole pid_max range, so the
// same number is not handed back to an unrelated process between two adjacent
// syscalls the way Windows can recycle it immediately.
func stopByPIDIfOurs(pid int, binaryPath string) (bool, error) {
	if !isOurProcess(pid, binaryPath) {
		return false, nil
	}
	if err := stopByPID(pid); err != nil {
		return false, err
	}
	return true, nil
}

func spawnWithConfig(binaryPath, sessionKey, configPath string) (int, error) {
	uid, err := strconv.ParseUint(sessionKey, 10, 32)
	if err != nil {
		return 0, fmt.Errorf("invalid uid %q: %w", sessionKey, err)
	}

	u, err := user.LookupId(sessionKey)
	if err != nil {
		return 0, fmt.Errorf("lookup uid %s: %w", sessionKey, err)
	}

	cmd := procspawn.Command(binaryPath, "--config", configPath)
	cmd.Dir = filepath.Dir(binaryPath)
	if os.Geteuid() == 0 && uint32(uid) != uint32(os.Geteuid()) {
		// spawnCredential carries the user's supplementary groups (notably
		// breeze) across the drop; see #8398.
		cred, err := spawnCredential(u)
		if err != nil {
			return 0, fmt.Errorf("build credential for uid %s: %w", sessionKey, err)
		}
		cmd.SysProcAttr = &syscall.SysProcAttr{Credential: cred}
		procspawn.Prepare(cmd)
	}
	env, err := desktopSessionEnv(sessionKey)
	if err != nil {
		return 0, err
	}
	cmd.Env = env

	if err := cmd.Start(); err != nil {
		return 0, fmt.Errorf("start helper for uid %s: %w", sessionKey, err)
	}
	pid := cmd.Process.Pid
	// Reap Assist when it exits. Release would leave every crashed instance as
	// a zombie under the agent, and a zombie still answers a liveness probe.
	go func() { _ = cmd.Wait() }()
	return pid, nil
}

// listGraphicalSessions is a seam so tests need no live logind.
var listGraphicalSessions = linuxsession.List

// desktopSessionEnv is the environment Assist needs to reach the user's
// desktop. The agent runs as a service with no DISPLAY, D-Bus or
// XDG_RUNTIME_DIR; launched with that, GTK fails to start and Assist exits at
// once, so the agent gives up on it as "keeps closing".
func desktopSessionEnv(uid string) ([]string, error) {
	sessions, err := listGraphicalSessions(context.Background())
	if err != nil {
		return nil, fmt.Errorf("list desktop sessions: %w", err)
	}
	for _, s := range sessions {
		if s.UID == uid {
			return s.CommandEnv(), nil
		}
	}
	return nil, fmt.Errorf("%w for uid %s", errNoDesktopSession, uid)
}

func isHelperRunning() bool {
	out, err := outputHelperCommand("pgrep", "-f", "breeze-helper")
	if err != nil {
		return false
	}
	return strings.TrimSpace(string(out)) != ""
}

func stopHelper() error {
	return runHelperCommand("pkill", "-f", "breeze-helper")
}
