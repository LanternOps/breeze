//go:build !windows

package updater

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/breeze-rmm/agent/internal/agentfile"
)

// TestRollbackRecoveryRefusesFilesOwnedByAnotherAccount: the journal and
// every backup must belong to the account the agent runs as. Recovery copies
// nothing from, and deletes nothing named by, a file another account owns.
func TestRollbackRecoveryRefusesFilesOwnedByAnotherAccount(t *testing.T) {
	for name, pick := range map[string]func(f *journalFixture, entries []rollbackSwapJournalEntry) string{
		"journal owned by another account":       func(f *journalFixture, _ []rollbackSwapJournalEntry) string { return f.journalPath },
		"first backup owned by another account":  func(_ *journalFixture, entries []rollbackSwapJournalEntry) string { return entries[0].BackupPath },
		"second backup owned by another account": func(_ *journalFixture, entries []rollbackSwapJournalEntry) string { return entries[1].BackupPath },
	} {
		t.Run(name, func(t *testing.T) {
			f := newJournalFixture(t)
			entries := f.honestEntries(t)
			f.writeJournal(t, boundJournal("swapped", entries))
			restore := agentfile.SimulateForeignOwnerForTesting(pick(f, entries))
			defer restore()

			if err := RecoverRollbackSwap(f.journalPath, f.binding()); err == nil {
				t.Error("recovery accepted a file another account owns")
			}
			for component, live := range f.live {
				if got := readFixtureFile(t, live); got != "target "+string(component) {
					t.Errorf("%s = %q after a refused recovery, want it unchanged", component, got)
				}
			}
			for _, entry := range entries {
				if _, err := os.Lstat(entry.BackupPath); err != nil {
					t.Errorf("backup removed by a refused recovery: %v", err)
				}
			}
			f.requireSetAside(t)
		})
	}
}

// TestRollbackRefusesBackupOwnedByAnotherAccount: the run-time rollback
// leaves the agent binary unchanged when its backup belongs to another
// account.
func TestRollbackRefusesBackupOwnedByAnotherAccount(t *testing.T) {
	dir := t.TempDir()
	binaryPath := filepath.Join(dir, "breeze-agent")
	backupPath := filepath.Join(dir, "breeze-agent.backup")
	writeFixtureFile(t, binaryPath, "current")
	writeFixtureFile(t, backupPath, "other bytes")
	restore := agentfile.SimulateForeignOwnerForTesting(backupPath)
	defer restore()

	if err := New(&Config{BinaryPath: binaryPath, BackupPath: backupPath}).Rollback(); err == nil {
		t.Error("rollback restored a backup another account owns")
	}
	if got := readFixtureFile(t, binaryPath); got != "current" {
		t.Errorf("agent binary = %q after a refused rollback, want it unchanged", got)
	}
}

// TestRollbackBackupDigests: the digests handed to the Windows helper are
// taken from the checked backups themselves, and a backup that fails the
// check yields none.
func TestRollbackBackupDigests(t *testing.T) {
	f := newJournalFixture(t)
	entries := f.honestEntries(t)
	journal := rollbackSwapJournal{SchemaVersion: 1, DirectiveID: boundDirectiveID, DirectiveDigest: boundDirectiveDigest, State: "swapped", Artifacts: entries}
	digests, err := rollbackBackupDigests(journal)
	if err != nil {
		t.Fatalf("digests of the agent's own backups: %v", err)
	}
	if len(digests) != 2 || digests[0] != sha256Hex([]byte("old agent")) || digests[1] != sha256Hex([]byte("old backup")) {
		t.Fatalf("digests = %v, want the SHA-256 of each backup", digests)
	}
	restore := agentfile.SimulateForeignOwnerForTesting(entries[1].BackupPath)
	defer restore()
	if got, err := rollbackBackupDigests(journal); err == nil {
		t.Fatalf("digests computed for a backup another account owns: %v", got)
	}
}
