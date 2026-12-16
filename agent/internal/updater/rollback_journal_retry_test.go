//go:build !windows

package updater

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// TestRollbackCommitKeepsAJournalThatCannotBeReadNow: a journal that exists
// but cannot be read in this start (here: no read access) is not refused.
// It stays in place, the error does not mark it as refused (so the rollback
// stays active and is retried), and a later start that can read it commits.
func TestRollbackCommitKeepsAJournalThatCannotBeReadNow(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root reads a file with no read access")
	}
	f := newJournalFixture(t)
	entries := f.honestEntries(t)
	f.writeJournal(t, boundJournal("swapped", entries))
	if err := os.Chmod(f.journalPath, 0); err != nil {
		t.Fatal(err)
	}

	err := CommitRollbackSwap(f.journalPath, f.binding())
	if err == nil {
		t.Fatal("commit reported nothing while the journal could not be read")
	}
	if errors.Is(err, ErrRollbackJournalRejected) {
		t.Fatalf("a read failure refused the journal: %v", err)
	}
	if _, err := os.Lstat(f.journalPath); err != nil {
		t.Fatalf("journal moved after a read failure: %v", err)
	}
	if matches, _ := filepath.Glob(f.journalPath + ".rejected-*"); len(matches) != 0 {
		t.Fatalf("journal set aside after a read failure: %v", matches)
	}

	if err := os.Chmod(f.journalPath, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := CommitRollbackSwap(f.journalPath, f.binding()); err != nil {
		t.Fatalf("commit once the journal reads: %v", err)
	}
	if _, err := os.Lstat(entries[0].BackupPath); !os.IsNotExist(err) {
		t.Fatalf("backup kept after the commit (err=%v)", err)
	}
}
