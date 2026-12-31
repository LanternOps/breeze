package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup"
	"github.com/breeze-rmm/agent/internal/backup/rebuild"
)

// TestMain pins the rebuild engine's host platform to Linux: this package's
// rebuild tests drive the Linux engine through rebuildSystemForTest on any
// dev host.
//
// It also keeps Hyper-V tests off the dev host's real volumes: with no
// backup_staging_dir the helper would pick and create a staging directory on
// one of them (#13127). Unless a test fakes the volumes (stubStagingHost),
// none can be listed, so the helper stages in the OS temp dir as before W02.
//
// The remembered policy staging locations (#13125 W03) go to a file in a
// temp dir, never the agent's real data directory. So do the Hyper-V
// checkpoint journal and the per-VM locks (#13227).
func TestMain(m *testing.M) {
	rebuild.SetHostPlatformForTest("linux")
	hypervFixedVolumes = func() ([]string, error) {
		return nil, errors.New("test host volumes are not listed")
	}
	stateDir, err := os.MkdirTemp("", "breeze-backup-test-state-*")
	if err != nil {
		panic(err)
	}
	// File backup scratch belongs under the helper data directory. Keep it
	// inside this test process's private workspace, even on installed agents.
	backup.SetDataDirForTest(stateDir)
	// The free space of the machine that runs the tests decides nothing.
	backup.SetDriveSpaceForTest(1<<40, 1<<40)
	hypervPolicyStagingStatePath = func() string { return filepath.Join(stateDir, "hyperv-policy-staging-dirs.json") }
	hypervCheckpointStateDir = func() string { return filepath.Join(stateDir, "hyperv-checkpoints") }
	for _, key := range []string{"HOME", "USERPROFILE"} {
		if err := os.Setenv(key, stateDir); err != nil {
			panic(err)
		}
	}
	code := m.Run()
	_ = os.RemoveAll(stateDir)
	os.Exit(code)
}
