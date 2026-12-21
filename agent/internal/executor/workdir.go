package executor

import (
	"fmt"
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
// directory private to its own user instead (userPrivateWorkDir). A helper that
// runs privileged keeps the agent's directory.
func NewForUserHelper() *Executor {
	if privilege.IsRunningAsRoot() {
		return New(nil)
	}
	return newExecutor(nil, userHelperWorkDirFrom(userPrivateWorkDir))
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

// userHelperWorkDirFrom returns the per-user private directory from private
// (userPrivateWorkDir in production), or, when that cannot be used, a fresh
// private directory created atomically under the temp directory. The temp
// directory itself is the last resort: if even that create fails,
// WriteScriptFile (which creates its staging directory the same way) fails
// too and no script runs.
func userHelperWorkDirFrom(private func() (string, error)) string {
	dir, err := private()
	if err == nil {
		return dir
	}
	log.Warn("per-user script working directory is not usable; using a fresh private temp directory", "error", err)
	tmp, tmpErr := securefs.CreatePrivateTempDir("", "breeze-helper-work-")
	if tmpErr == nil {
		return tmp
	}
	log.Warn("could not create a private script working directory; scripts will start in the temp directory", "error", tmpErr)
	return os.TempDir()
}

// probeWorkDir checks that this process can enter dir and create a file in it.
// Creating a file needs search and write permission on the directory, so a
// directory that passes is one a child process can chdir into.
func probeWorkDir(dir string) error {
	f, err := os.CreateTemp(dir, ".breeze-workdir-probe-*")
	if err != nil {
		return fmt.Errorf("probe working directory: %w", err)
	}
	name := f.Name()
	closeErr := f.Close()
	removeErr := os.Remove(name)
	if closeErr != nil {
		return fmt.Errorf("probe working directory: %w", closeErr)
	}
	if removeErr != nil {
		return fmt.Errorf("probe working directory: %w", removeErr)
	}
	return nil
}
