package heartbeat

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/remote/tools"
)

func (f *fakeBackupForwarder) spawnCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.spawns
}

func setLeftoverPlace(t *testing.T, dir string, delay time.Duration) {
	t.Helper()
	backupLeftoverPlace.Store(&leftoverPlace{dir, delay})
	t.Cleanup(func() { backupLeftoverPlace.Store(nil) })
}

func TestLeftoverBackupFilesStartTheHelper(t *testing.T) {
	dir := t.TempDir()
	broker := newFakeBackupForwarder()
	h := &Heartbeat{backupForwarderOverride: broker, stopChan: make(chan struct{})}
	setLeftoverPlace(t, dir, time.Millisecond)
	h.clearBackupLeftovers()
	if n := broker.spawnCount(); n != 0 {
		t.Fatalf("helper started %d times with nothing to remove", n)
	}
	if err := os.Mkdir(filepath.Join(dir, "restore-run-0a1b"), 0o700); err != nil {
		t.Fatal(err)
	}
	h.upgradeInProgress.Store(true)
	h.clearBackupLeftovers()
	if n := broker.spawnCount(); n != 0 {
		t.Fatalf("helper started %d times during an agent update", n)
	}
	h.upgradeInProgress.Store(false)
	h.clearBackupLeftovers()
	if n := broker.spawnCount(); n != 1 {
		t.Fatalf("helper started %d times, want 1", n)
	}
	close(h.stopChan)
	setLeftoverPlace(t, dir, time.Hour)
	h.clearBackupLeftovers()
	if n := broker.spawnCount(); n != 1 {
		t.Fatal("helper started while the agent stops")
	}
}

type lostHelper struct{ *fakeBackupForwarder }

func (lostHelper) ForwardBackupCommand(string, string, []byte, time.Duration, bool, ...bool) (*ipc.Envelope, error) {
	return nil, errors.New("the backup helper session ended")
}

func TestLostHelperIsStartedAgainForItsLeftovers(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "restore-run-0a1b"), 0o700); err != nil {
		t.Fatal(err)
	}
	broker := newFakeBackupForwarder()
	h := &Heartbeat{backupForwarderOverride: lostHelper{broker}, stopChan: make(chan struct{})}
	setLeftoverPlace(t, dir, time.Millisecond)
	t.Cleanup(func() { close(h.stopChan) })
	got := forwardToBackupHelper(h, Command{ID: "c", Type: tools.CmdBackupVerify}, time.Minute)
	if got.Status != "failed" {
		t.Fatalf("%+v", got)
	}
	for deadline := time.Now().Add(10 * time.Second); broker.spawnCount() < 2; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("helper started %d times, want one for the command and one for the leftovers", broker.spawnCount())
		}
	}
}
