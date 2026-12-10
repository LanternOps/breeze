//go:build !windows

package updater

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"

	"github.com/breeze-rmm/agent/internal/procspawn"
)

// Restart tries service managers in order, then falls back to exec.
func Restart() error {
	// Try systemd first (Linux)
	if err := restartSystemd(); err == nil {
		return nil
	}

	// Try launchd (macOS)
	if err := restartLaunchd(); err == nil {
		return nil
	}

	// No service manager available
	log.Warn("no service manager detected, falling back to exec — agent will not auto-restart on crash")
	return restartExec()
}

func restartSystemd() error {
	out, err := procspawn.Command("systemctl", "restart", "breeze-agent").CombinedOutput()
	if err != nil {
		log.Warn("systemd restart failed", "error", err.Error(), "output", string(out))
		return err
	}
	log.Info("restarted via systemd")
	return nil
}

func restartLaunchd() error {
	out, err := procspawn.Command("launchctl", "kickstart", "-k", "system/com.breeze.agent").CombinedOutput()
	if err != nil {
		log.Warn("launchd restart failed", "error", err.Error(), "output", string(out))
		return err
	}
	log.Info("restarted via launchd")
	return nil
}

// RestartWithHelper is Windows-only; on Unix it's never called because
// updater.go gates on runtime.GOOS == "windows". The arguments are accepted
// to keep the signature aligned with the Windows build but are unused here
// (issue #816; backup follows the same pattern).
func RestartWithHelper(_ BinaryPair, _ *BinaryPair, _ *BinaryPair) error {
	return fmt.Errorf("RestartWithHelper is only supported on Windows")
}

func deferRollbackSwapToRestart() bool { return false }

// RestartAfterRollback restarts the service; on Unix the swap already ran in
// process, so the journal is not read here.
func RestartAfterRollback(_ string, _ RollbackJournalBinding) error { return Restart() }

// RestartSelf restarts the agent service from inside the service process.
// systemd and launchd run the restart job outside this process, so Restart()
// is safe here; Windows needs a detached helper (restart_windows.go).
func RestartSelf() error { return Restart() }

func recoverRollbackSwapPlatform(journalPath string, journal rollbackSwapJournal) error {
	return recoverRollbackSwapInline(journalPath, journal)
}

func replaceRollbackFile(stagedPath, livePath string) error {
	return os.Rename(stagedPath, livePath)
}

func syncRollbackDir(path string) error {
	dir, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	defer func() { _ = dir.Close() }()
	return dir.Sync()
}

func restartExec() error {
	binary, err := os.Executable()
	if err != nil {
		return fmt.Errorf("failed to get executable path: %w", err)
	}

	// Resolve symlinks
	binary, err = filepath.EvalSymlinks(binary)
	if err != nil {
		return fmt.Errorf("failed to resolve symlinks: %w", err)
	}

	log.Info("restarting via exec", "binary", binary)
	args := []string{binary, "run"}
	env := os.Environ()

	return syscall.Exec(binary, args, env)
}
