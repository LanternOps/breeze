//go:build !windows

package updater

import (
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
)

// TestBackupCurrentBinaryNeverWritesThroughALink: a link that appears at the
// backup path at any moment while the backup is written is replaced as a
// name. The file it points to keeps its bytes and its mode, and the backup
// ends up a regular file holding the binary.
func TestBackupCurrentBinaryNeverWritesThroughALink(t *testing.T) {
	dir := t.TempDir()
	binaryPath := filepath.Join(dir, "breeze-agent")
	backupPath := filepath.Join(dir, "breeze-agent.backup")
	if err := os.WriteFile(binaryPath, []byte("agent binary"), 0o755); err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(t.TempDir(), "other")
	if err := os.WriteFile(other, []byte("other bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	u := New(&Config{BinaryPath: binaryPath, BackupPath: backupPath})

	var stop atomic.Bool
	var wg sync.WaitGroup
	wg.Go(func() {
		for !stop.Load() {
			// Fails while the backup exists; lands in any gap.
			_ = os.Symlink(other, backupPath)
		}
	})
	for i := range 3000 {
		_ = u.backupCurrentBinary()
		got, err := os.ReadFile(other)
		if err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(other)
		if err != nil {
			t.Fatal(err)
		}
		if string(got) != "other bytes" || info.Mode().Perm() != 0o600 {
			stop.Store(true)
			wg.Wait()
			t.Fatalf("iteration %d: the backup wrote through a link: target now %q mode %v", i, got, info.Mode().Perm())
		}
	}
	stop.Store(true)
	wg.Wait()

	if err := u.backupCurrentBinary(); err != nil {
		t.Fatalf("backup: %v", err)
	}
	info, err := os.Lstat(backupPath)
	if err != nil || !info.Mode().IsRegular() {
		t.Fatalf("backup is not a regular file: %v, %v", info, err)
	}
	if got, _ := os.ReadFile(backupPath); string(got) != "agent binary" {
		t.Fatalf("backup holds %q", got)
	}
	if info.Mode().Perm() != 0o755 {
		t.Errorf("backup mode %v, want the binary's 0755", info.Mode().Perm())
	}
}
