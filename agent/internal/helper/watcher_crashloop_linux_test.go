//go:build linux

package helper

import (
	"context"
	"os"
	"strconv"
	"testing"

	"github.com/breeze-rmm/agent/internal/patching/linuxsession"
)

// #13171: an Assist that exits at once every time, launched through the real
// Linux spawn and seen through the real liveness checks, is counted on each
// watcher tick until the watcher gives up and reports crash_loop. Neither
// check (pgrep -f on the path, /proc/<pid>/exe) sees an unreaped zombie, so
// this holds with or without the reaping in spawnWithConfig.
func TestLinuxAssistThatKeepsExitingReachesCrashLoop(t *testing.T) {
	fastWatcher(t)
	mgr, _ := newNotInstalledManager(t)
	t.Cleanup(mgr.Shutdown)

	// An ELF that exits at once, so /proc/<pid>/exe names mgr.binaryPath while
	// it lives, as it would for a real Assist.
	bin, err := os.ReadFile("/bin/false")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(mgr.binaryPath, bin, 0o755); err != nil {
		t.Fatal(err)
	}

	// The current user, so spawnWithConfig launches without a credential drop.
	key := strconv.Itoa(os.Getuid())
	mgr.sessionEnumerator = &mockEnumerator{sessions: []SessionInfo{{Key: key, UID: uint32(os.Getuid())}}}
	mgr.isOurProcessFunc = isOurProcess
	var pids []int // spawnFunc runs with mgr.mu held
	mgr.spawnFunc = func(sessionKey, binaryPath string, args ...string) (int, error) {
		pid, err := defaultSpawnFunc(sessionKey, binaryPath, args...)
		if err == nil {
			pids = append(pids, pid)
		}
		return pid, err
	}

	// The one faked seam: a test host has no logind desktop session to find.
	origList := listGraphicalSessions
	t.Cleanup(func() {
		stopWatchersAndWait(mgr)
		listGraphicalSessions = origList
	})
	listGraphicalSessions = func(context.Context) ([]linuxsession.GraphicalSession, error) {
		return []linuxsession.GraphicalSession{{UID: key, Type: linuxsession.TypeX11, Display: ":0"}}, nil
	}

	mgr.Apply(&Settings{Enabled: true})
	waitSessionWatcherDone(t, mgr, key)

	// Apply's launch plus one per watcher restart; the sixth failure gives up.
	mgr.mu.Lock()
	spawned := len(pids)
	mgr.mu.Unlock()
	if want := 1 + watcherMaxRetries; spawned != want {
		t.Fatalf("Assist launched %d times before the watcher gave up, want %d", spawned, want)
	}
	if got := mgr.InstallIssue(); got != InstallIssueCrashLoop {
		t.Fatalf("InstallIssue() = %q, want %q", got, InstallIssueCrashLoop)
	}
}
