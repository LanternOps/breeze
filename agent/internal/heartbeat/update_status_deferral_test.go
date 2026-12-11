package heartbeat

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/updater"
)

// updateStatusRecorder captures what doUpgradeAttempt would have sent as
// update_status, in place of the websocket client.
type updateStatusRecorder struct {
	mu   sync.Mutex
	sent []string
}

func (r *updateStatusRecorder) send(targetVersion string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.sent = append(r.sent, targetVersion)
}

func (r *updateStatusRecorder) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.sent)
}

// newUpgradeAttemptHeartbeat builds a Heartbeat that can run doUpgradeAttempt
// as far as the swap: the data dir is a temp workspace, a backup helper is
// installed, its prefetch "downloads" a temp file, and busy says whether a
// backup run holds the helper.
func newUpgradeAttemptHeartbeat(t *testing.T, busy bool, rec *updateStatusRecorder) (*Heartbeat, string) {
	t.Helper()
	useTestGuard(t)
	t.Cleanup(config.ResetUserWorkspaceForTest)
	if err := config.SecureUserWorkspace(t.TempDir()); err != nil {
		t.Fatalf("SecureUserWorkspace: %v", err)
	}

	dir := t.TempDir()
	installPath := filepath.Join(dir, "custom-backup")
	if err := os.WriteFile(installPath, []byte("existing backup binary"), 0o755); err != nil {
		t.Fatal(err)
	}
	staged := filepath.Join(dir, "backup-download")
	h := &Heartbeat{
		config:           &config.Config{},
		agentVersion:     "0.117.0",
		backupBinaryPath: installPath,
		backupHelperDownloader: func(string) (string, error) {
			if err := os.WriteFile(staged, []byte("new backup binary"), 0o755); err != nil {
				return "", err
			}
			return staged, nil
		},
		backupHelperStopIfIdle: func() bool { return !busy },
		updateStatusSender:     rec.send,
	}
	return h, staged
}

// #13804: a backup helper busy with a run defers the upgrade, and the server
// re-offers it on every heartbeat. Announcing update_status before that check
// flipped the device to "Updating" each time, for the whole backup, while no
// update was happening. A deferred attempt must announce nothing.
func TestDoUpgradeAttempt_DeferredByBusyBackup_SendsNoUpdateStatus(t *testing.T) {
	rec := &updateStatusRecorder{}
	h, staged := newUpgradeAttemptHeartbeat(t, true, rec)

	for beat := 0; beat < 3; beat++ {
		h.doUpgradeAttempt("0.118.0")
	}

	if n := rec.count(); n != 0 {
		t.Fatalf("sent update_status %d time(s) for an upgrade the busy backup deferred, want 0", n)
	}
	if _, err := os.Stat(staged); !os.IsNotExist(err) {
		t.Fatalf("the deferred attempt must still remove the staged backup download, stat err=%v", err)
	}
}

// The other deferral that follows the prefetch: the matching backup helper
// could not be downloaded while one is installed, so the attempt is aborted
// and retried next heartbeat. Nothing started, so nothing is announced.
func TestDoUpgradeAttempt_AbortedByBackupPrefetch_SendsNoUpdateStatus(t *testing.T) {
	rec := &updateStatusRecorder{}
	h, _ := newUpgradeAttemptHeartbeat(t, false, rec)
	h.backupHelperDownloader = func(string) (string, error) {
		return "", errors.New("download failed with status 503")
	}

	for beat := 1; beat < backupPrefetchFailureCap; beat++ {
		h.doUpgradeAttempt("0.118.0")
	}

	if n := rec.count(); n != 0 {
		t.Fatalf("sent update_status %d time(s) for an upgrade the backup prefetch aborted, want 0", n)
	}
}

// The flip side: once nothing defers the upgrade, it is announced exactly as
// before, ahead of the swap. The swap itself is stopped at the updater's
// process-mutation lease (held here), so the test never replaces a binary.
func TestDoUpgradeAttempt_UpgradeStarts_SendsUpdateStatus(t *testing.T) {
	rec := &updateStatusRecorder{}
	h, _ := newUpgradeAttemptHeartbeat(t, false, rec)

	lease, ok := updater.TryBeginProcessMutation("test")
	if !ok {
		t.Fatal("process-mutation lease already held")
	}
	defer lease.Release()

	h.doUpgradeAttempt("0.118.0")

	rec.mu.Lock()
	defer rec.mu.Unlock()
	if len(rec.sent) != 1 || rec.sent[0] != "0.118.0" {
		t.Fatalf("update_status sent = %v, want exactly [0.118.0]", rec.sent)
	}
}
