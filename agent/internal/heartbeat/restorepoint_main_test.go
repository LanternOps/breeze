package heartbeat

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/systemrestore"
)

// TestMain points the createRestorePoint seam at an inert fake for the whole
// package, so no test — including a future one that forgets
// installCheckpointRecorder — can create a REAL System Restore point on a
// Windows CI runner. (A missing block on install_patches means legacy-enabled,
// so any test that drives handleInstallPatches would otherwise reach it.)
func TestMain(m *testing.M) {
	createRestorePoint = func(_ context.Context, req systemrestore.Request) systemrestore.Outcome {
		return systemrestore.Outcome{
			Status:    systemrestore.StatusUnsupported,
			RequestID: req.RequestID,
			Message:   "test default: real System Restore is never called from tests",
		}
	}
	// Every patch command schedules a follow-up inventory scan, 5 s later off
	// macOS (#10250). Tests drive installs on bare Heartbeats, so a real scan
	// firing mid-run would scan the CI host and hit nil transports. Tests that
	// care about scheduling swap in their own recorder (captureRescans).
	schedulePostInstallRescan = func(*Heartbeat, time.Duration) {}
	// Localized copy (prompt host, PAM outcome notices #10696) falls back to
	// the machine's UI language; tests never read the CI host's. Tests that
	// care set their own (setOSUILocaleForTest).
	osUILocale = func() string { return "en-US" }
	os.Exit(runWithOwnHome(m))
}

// runWithOwnHome keeps what a full Heartbeat writes under ~/.breeze (results,
// the command store) out of the home directory of whoever runs the tests: an
// agent may live there, and a store that belongs to another agent id is moved
// aside (#14621).
func runWithOwnHome(m *testing.M) int {
	home, err := os.MkdirTemp("", "breeze-heartbeat-test-home-")
	if err != nil {
		panic(err)
	}
	defer func() { _ = os.RemoveAll(home) }()
	for _, name := range []string{"HOME", "USERPROFILE"} {
		if err := os.Setenv(name, home); err != nil {
			panic(err)
		}
	}
	return m.Run()
}
