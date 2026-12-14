//go:build !windows

package agentfile

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// TestPruneSetAsideRemovesOnlyTheAgentsOwnCopies: pruning removes only
// set-aside copies the agent itself made (its own regular file with one
// name). A copy with the right name that another account owns, a link with
// the right name, and a copy with a second name are left alone: they are not
// removed, not followed, and not counted toward the copies kept.
func TestPruneSetAsideRemovesOnlyTheAgentsOwnCopies(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "state.json")
	at := func(n string) string { return path + SetAsideSuffix + "2020010" + n + "T000000.000000000Z" }

	// Oldest names: entries the agent did not make.
	write(t, at("1"), "another account's file")
	t.Cleanup(SimulateForeignOwnerForTesting(at("1")))
	target := filepath.Join(t.TempDir(), "elsewhere")
	write(t, target, "target")
	if err := os.Symlink(target, at("2")); err != nil {
		t.Fatal(err)
	}
	write(t, at("3"), "second name")
	if err := os.Link(at("3"), filepath.Join(t.TempDir(), "other name")); err != nil {
		t.Fatal(err)
	}
	// The agent's own copies.
	own := []string{"4", "5", "6", "7", "8"}
	for _, n := range own {
		write(t, at(n), "own")
	}
	// Newest name: another account's again, so it must not push an own copy out.
	write(t, at("9"), "another account's file")
	t.Cleanup(SimulateForeignOwnerForTesting(at("9")))

	if err := PruneSetAside(path); err != nil {
		t.Fatal(err)
	}

	for _, n := range []string{"1", "2", "3", "9"} {
		if _, err := os.Lstat(at(n)); err != nil {
			t.Errorf("entry %s the agent did not make was removed: %v", n, err)
		}
	}
	if got, err := os.ReadFile(target); err != nil || string(got) != "target" {
		t.Errorf("link target changed: %q, %v", got, err)
	}
	for i, n := range own {
		_, err := os.Lstat(at(n))
		if kept := i >= len(own)-SetAsideKeep; kept != (err == nil) {
			t.Errorf("own copy %s kept=%v, want %v", n, err == nil, kept)
		}
	}
}

// TestOpenRefusesAFileOtherAccountsCanWrite: a file every account may write
// is not the agent's own, whoever owns it.
func TestOpenRefusesAFileOtherAccountsCanWrite(t *testing.T) {
	for name, mode := range map[string]os.FileMode{"others may write": 0o602, "everyone may write": 0o666} {
		t.Run(name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "file")
			write(t, path, "own")
			if err := os.Chmod(path, mode); err != nil {
				t.Fatal(err)
			}
			f, _, err := Open(path)
			if f != nil {
				_ = f.Close()
			}
			if !errors.Is(err, ErrRefused) {
				t.Fatalf("Open = %v, want a refusal", err)
			}
		})
	}
	// Group write is part of the agent's own layout on macOS; it is not refused.
	path := filepath.Join(t.TempDir(), "file")
	write(t, path, "own")
	if err := os.Chmod(path, 0o660); err != nil {
		t.Fatal(err)
	}
	f, _, err := Open(path)
	if err != nil {
		t.Fatalf("group-writable own file refused: %v", err)
	}
	_ = f.Close()
}

// TestPruneSetAsideCountsOnlyNamesItWrites: only names that end in the time
// the agent writes count as its set-aside copies. A file with the set-aside
// prefix and any other ending (a backup someone named by hand) is never
// removed and does not push one of the agent's copies out.
func TestPruneSetAsideCountsOnlyNamesItWrites(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "state.json")
	at := func(n string) string { return path + SetAsideSuffix + "2020010" + n + "T000000.000000000Z" }
	manual := []string{
		path + SetAsideSuffix + "2019-manual-backup",
		path + SetAsideSuffix + "20190101T000000Z",
		path + SetAsideSuffix + "20190101T000000.000000000Z.bak",
	}
	for _, m := range manual {
		write(t, m, "kept by hand")
	}
	own := []string{"4", "5", "6", "7", "8"}
	for _, n := range own {
		write(t, at(n), "own")
	}

	if err := PruneSetAside(path); err != nil {
		t.Fatal(err)
	}

	for _, m := range manual {
		if _, err := os.Lstat(m); err != nil {
			t.Errorf("%s removed: %v", filepath.Base(m), err)
		}
	}
	for i, n := range own {
		_, err := os.Lstat(at(n))
		if kept := i >= len(own)-SetAsideKeep; kept != (err == nil) {
			t.Errorf("own copy %s kept=%v, want %v", n, err == nil, kept)
		}
	}
}
