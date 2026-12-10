//go:build !windows

package updater

import (
	"os"
	"path/filepath"
	"testing"
)

// TestRollbackRecoveryRefusesFilesWithASecondName: the journal and every
// backup must have exactly one name. A file that also has a name elsewhere
// may be changed through that name, so it is not acted on.
func TestRollbackRecoveryRefusesFilesWithASecondName(t *testing.T) {
	for name, arrange := range map[string]func(t *testing.T, f *journalFixture, entries []rollbackSwapJournalEntry){
		"journal with a second name": func(t *testing.T, f *journalFixture, _ []rollbackSwapJournalEntry) {
			if err := os.Link(f.journalPath, filepath.Join(f.outside, "journal")); err != nil {
				t.Fatal(err)
			}
		},
		"backup with a second name": func(t *testing.T, f *journalFixture, entries []rollbackSwapJournalEntry) {
			if err := os.Link(entries[0].BackupPath, filepath.Join(f.outside, "backup")); err != nil {
				t.Fatal(err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			f := newJournalFixture(t)
			entries := f.honestEntries(t)
			f.writeJournal(t, boundJournal("swapped", entries))
			arrange(t, f, entries)

			if err := RecoverRollbackSwap(f.journalPath, f.binding()); err == nil {
				t.Error("recovery accepted a file with a second name")
			}
			if got := readFixtureFile(t, f.live[RollbackComponentAgent]); got != "target agent" {
				t.Errorf("agent = %q after a refused recovery, want it unchanged", got)
			}
			if _, err := os.Lstat(entries[0].BackupPath); err != nil {
				t.Errorf("backup removed by a refused recovery: %v", err)
			}
			f.requireSetAside(t)
		})
	}
}

// TestSetAsideRollbackJournalKeepsOnlyTheNewestFew: set-aside journals are
// bounded, so a journal written again and again cannot fill the disk.
func TestSetAsideRollbackJournalKeepsOnlyTheNewestFew(t *testing.T) {
	f := newJournalFixture(t)
	var older []string
	for i := range 5 {
		name := f.journalPath + ".rejected-2020010" + string(rune('1'+i)) + "T000000.000000000Z"
		writeFixtureFile(t, name, "old")
		older = append(older, name)
	}
	f.writeJournal(t, boundJournal("swapped", f.honestEntries(t)))
	if err := SetAsideRollbackJournal(f.journalPath); err != nil {
		t.Fatal(err)
	}
	matches, _ := filepath.Glob(f.journalPath + ".rejected-*")
	if len(matches) != 3 {
		t.Fatalf("kept %d set-aside journals, want 3: %v", len(matches), matches)
	}
	for _, kept := range older[3:] {
		if _, err := os.Lstat(kept); err != nil {
			t.Errorf("newer set-aside journal %s removed", filepath.Base(kept))
		}
	}
}

// TestRollbackRestoresOnlyTheAgentsOwnBackup: the run-time rollback copies
// the backup over the agent binary only when the backup is a regular file
// with one name. A link or a second name leaves the binary unchanged.
func TestRollbackRestoresOnlyTheAgentsOwnBackup(t *testing.T) {
	for name, arrange := range map[string]func(t *testing.T, backupPath, outside string){
		"backup is a link": func(t *testing.T, backupPath, outside string) {
			other := filepath.Join(outside, "other bytes")
			writeFixtureFile(t, other, "other bytes")
			if err := os.Symlink(other, backupPath); err != nil {
				t.Fatal(err)
			}
		},
		"backup has a second name": func(t *testing.T, backupPath, outside string) {
			writeFixtureFile(t, backupPath, "good v0.1.0")
			if err := os.Link(backupPath, filepath.Join(outside, "second name")); err != nil {
				t.Fatal(err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			dir, outside := t.TempDir(), t.TempDir()
			binaryPath := filepath.Join(dir, "breeze-agent")
			backupPath := filepath.Join(dir, "breeze-agent.backup")
			writeFixtureFile(t, binaryPath, "current")
			arrange(t, backupPath, outside)

			u := New(&Config{BinaryPath: binaryPath, BackupPath: backupPath})
			if err := u.Rollback(); err == nil {
				t.Error("rollback restored a backup that is not the agent's own regular file")
			}
			if got := readFixtureFile(t, binaryPath); got != "current" {
				t.Errorf("agent binary = %q after a refused rollback, want it unchanged", got)
			}
		})
	}
}
