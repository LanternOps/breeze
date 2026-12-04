package main

import (
	"errors"
	"os"
	"testing"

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
func TestMain(m *testing.M) {
	rebuild.SetHostPlatformForTest("linux")
	hypervFixedVolumes = func() ([]string, error) {
		return nil, errors.New("test host volumes are not listed")
	}
	os.Exit(m.Run())
}
