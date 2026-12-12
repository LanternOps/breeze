//go:build windows

package patching

import (
	"os"
	"path/filepath"
	"testing"
)

// The production store reads through readTrustedRecordFile (#13881).
func TestRenameStateTrustedFileStore(t *testing.T) {
	entries := []string{spoolSrc, spoolDst}

	t.Run("verified data directory: state survives an agent restart", func(t *testing.T) {
		dir := t.TempDir()
		trustDataDirForTest(t, dir)
		store := fileRenameStore{path: filepath.Join(dir, pendingRenameStateFile), read: readTrustedRecordFile}
		boot := bootA
		if got := newTestTracker(store, &boot).applicable(entries); got != 1 {
			t.Fatalf("first process: applicable = %d, want 1", got)
		}
		boot = bootB
		if got := newTestTracker(store, &boot).applicable(entries); got != 0 {
			t.Fatalf("after a restart, new process: applicable = %d, want 0", got)
		}
	})

	t.Run("unverified data directory: every rename counts and nothing is written", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, pendingRenameStateFile)
		store := fileRenameStore{path: path, read: readTrustedRecordFile}
		boot := bootA
		newTestTracker(store, &boot).applicable(entries)
		boot = bootB
		if got := newTestTracker(store, &boot).applicable(entries); got != 1 {
			t.Fatalf("applicable = %d, want 1", got)
		}
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("state written to an unverified directory (stat err %v)", err)
		}
	})
}
