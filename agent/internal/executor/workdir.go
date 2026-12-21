package executor

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/privilege"
	"github.com/breeze-rmm/agent/internal/securefs"
)

// NewForUserHelper creates the Executor the user helper runs runAs=user
// scripts with. The helper runs as the signed-in user, so the agent's
// <data dir>/scripts (root-only on Linux, created by the root agent) is not a
// directory it can work in (#14737). An unprivileged helper works in a
// directory private to its own user instead (resolveUserHelperWorkDir), and
// checks it again before each script (workingDir), because it is a
// long-lived per-session process and a cache or temp directory can be
// cleaned under it. A helper that runs privileged keeps the agent's
// directory.
func NewForUserHelper() *Executor {
	if privilege.IsRunningAsRoot() {
		return New(nil)
	}
	return newUserHelperExecutor(func() (string, error) {
		return resolveUserHelperWorkDir(userPrivateWorkDir)
	})
}

// newUserHelperExecutor resolves the working directory once up front, so a
// problem is logged at start, and keeps resolve for workingDir. An empty
// workDir after a failed first resolve is retried before the first script.
func newUserHelperExecutor(resolve func() (string, error)) *Executor {
	dir, err := resolve()
	if err != nil {
		log.Warn("no usable script working directory yet; it is retried before each script", "error", err)
		dir = ""
	}
	e := newExecutor(nil, dir)
	e.resolveWorkDir = resolve
	return e
}

// workingDir returns the directory the next script starts in. The agent's own
// Executor has a fixed workDir. The user helper's is probed and, when it is
// missing or no longer usable, resolved again; if that fails too the script
// is refused with the reason instead of starting somewhere shared.
func (e *Executor) workingDir() (string, error) {
	if e.resolveWorkDir == nil {
		return e.workDir, nil
	}
	e.workDirMu.Lock()
	defer e.workDirMu.Unlock()
	if e.workDir != "" {
		probeErr := probeWorkDir(e.workDir)
		if probeErr == nil {
			return e.workDir, nil
		}
		log.Warn("script working directory is no longer usable; resolving it again", "dir", e.workDir, "error", probeErr)
	}
	dir, err := e.resolveWorkDir()
	if err != nil {
		return "", err
	}
	e.workDir = dir
	return dir, nil
}

// agentWorkDir is the working directory of the agent's own Executor:
// <data dir>/scripts when this process can actually work in it, else the temp
// directory. MkdirAll alone is not proof: it returns nil for a directory that
// already exists, even one this process cannot enter, and the failure then
// only shows at exec time as a chdir error on every script.
func agentWorkDir() string {
	if dir := config.GetDataDir(); dir != "" {
		scriptDir := filepath.Join(dir, "scripts")
		err := os.MkdirAll(scriptDir, 0o700)
		if err == nil {
			err = probeWorkDir(scriptDir)
		}
		if err == nil {
			return scriptDir
		}
		log.Warn("script working directory is not usable; scripts will start in the temp directory",
			"dir", scriptDir, "error", err)
	}
	return os.TempDir()
}

// resolveUserHelperWorkDir returns the per-user private directory from
// private (userPrivateWorkDir in production) or, when that cannot be used, a
// fresh private directory created atomically under the temp directory
// (0700, owned by this user). It never returns the shared temp directory
// itself: when both fail, the error is returned and scripts are refused.
func resolveUserHelperWorkDir(private func() (string, error)) (string, error) {
	dir, err := private()
	if err == nil {
		return dir, nil
	}
	log.Warn("per-user script working directory is not usable; using a fresh private temp directory", "error", err)
	tmp, tmpErr := securefs.CreatePrivateTempDir("", "breeze-helper-work-")
	if tmpErr != nil {
		return "", fmt.Errorf("per-user directory: %v; private temp directory: %w", err, tmpErr)
	}
	return tmp, nil
}

// probeWorkDir checks that this process can enter dir and create a file in
// it. That is stricter than what chdir needs (search permission only): a
// script that writes a relative path needs the write permission too, and a
// directory that fails this is not one a script should start in.
func probeWorkDir(dir string) error {
	f, err := os.CreateTemp(dir, ".breeze-workdir-probe-*")
	if err != nil {
		return fmt.Errorf("probe working directory: %w", err)
	}
	name := f.Name()
	closeErr := f.Close()
	removeErr := os.Remove(name)
	if closeErr != nil {
		return fmt.Errorf("probe working directory %s: %w", dir, closeErr)
	}
	// A concurrent script in the same directory may already have deleted the
	// probe file; the directory was still usable.
	if removeErr != nil && !errors.Is(removeErr, fs.ErrNotExist) {
		return fmt.Errorf("probe working directory %s: %w", dir, removeErr)
	}
	return nil
}
