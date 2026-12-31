package heartbeat

import (
	"context"
	"os"
	"path/filepath"
	"regexp"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/mtls"
	"github.com/breeze-rmm/agent/internal/secmem"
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
	packageHome = home
	for _, name := range []string{"HOME", "USERPROFILE"} {
		if err := os.Setenv(name, home); err != nil {
			panic(err)
		}
	}
	return m.Run()
}

// packageHome is the home directory of tests that set none, or of the last
// newFullHeartbeat.
var packageHome string

// newFullHeartbeat is NewWithVersion with a command store of its own, closed when
// the test ends. In one home directory all the tests would share a store, and
// every one of them wait for a predecessor that never lets go of it.
func newFullHeartbeat(t *testing.T, cfg *config.Config, version string, token *secmem.SecureString, source *mtls.ClientCertSource) *Heartbeat {
	t.Helper()
	if os.Getenv("HOME") == packageHome {
		home, before := t.TempDir(), packageHome
		t.Setenv("HOME", home)
		t.Setenv("USERPROFILE", home)
		packageHome = home // a second one in this test gets its own as well
		t.Cleanup(func() { packageHome = before })
	}
	h := NewWithVersion(cfg, version, token, source)
	t.Cleanup(func() {
		h.commandJournal.CloseStore()
		<-h.commandJournal.cleaner.Flushed()
		<-h.resultOutbox.cleaner.Flushed()
	})
	return h
}

// Each full Heartbeat a test builds without newFullHeartbeat costs every later
// one of the package storeInUseWait.
func TestFullHeartbeatsAreBuiltByTheHelper(t *testing.T) {
	files, err := filepath.Glob("*_test.go")
	if err != nil || len(files) == 0 {
		t.Fatalf("%d test files (%v)", len(files), err)
	}
	direct := regexp.MustCompile(`(?m)(^|[^\w.\x60])New(WithVersion)?\((&config|cfg)`)
	for _, name := range files {
		raw, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		if n := len(direct.FindAll(raw, -1)); n > 0 && name != "restorepoint_main_test.go" {
			t.Errorf("%s builds %d full Heartbeats itself; use newFullHeartbeat", name, n)
		}
	}
}
