//go:build !windows

package backup

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// spoolStaging returns a staging folder whose spool leaf is
// staging/.breeze-file-spool, as the helper lays it out.
func spoolStaging(t *testing.T) (staging, leaf string) {
	t.Helper()
	staging = filepath.Join(t.TempDir(), "state", "staging")
	if _, err := TrustedStateDir(filepath.Dir(staging)); err != nil {
		t.Fatal(err)
	}
	return staging, filepath.Join(staging, ".breeze-file-spool")
}

// spoolVictim is a directory another local account could own: the helper
// must never delete from it or write into it.
func spoolVictim(t *testing.T) string {
	t.Helper()
	victim := filepath.Join(t.TempDir(), "victim")
	if err := os.MkdirAll(filepath.Join(victim, "run"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(victim, "run", "keep.txt"), []byte("victim"), 0o600); err != nil {
		t.Fatal(err)
	}
	return victim
}

// swapLeaf renames the verified leaf away and plants a symlink to victim at
// its old name, as an account that can write the leaf's parent could.
func swapLeaf(t *testing.T, leaf, victim string) string {
	t.Helper()
	moved := leaf + ".moved"
	if err := os.Rename(leaf, moved); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(victim, leaf); err != nil {
		t.Fatal(err)
	}
	return moved
}

func assertVictimRunUntouched(t *testing.T, victim string) {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(victim, "run"))
	if err != nil {
		t.Fatalf("victim run directory: %v", err)
	}
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	if !slices.Equal(names, []string{"keep.txt"}) {
		t.Fatalf("victim run directory holds %v, want only keep.txt", names)
	}
	if b, err := os.ReadFile(filepath.Join(victim, "run", "keep.txt")); err != nil || string(b) != "victim" {
		t.Fatalf("victim file %q %v", b, err)
	}
}

func TestFileSpoolLeafSwappedAfterOpen(t *testing.T) {
	staging, leaf := spoolStaging(t)
	victim := spoolVictim(t)
	s, err := openWalkSpool(staging, 1)
	if err != nil {
		t.Fatal(err)
	}
	// Spill once before the swap, so the sort lock is already held and no
	// later write re-checks the directory by name.
	sorter := s.New(1, func(a, b []byte) bool { return bytes.Compare(a, b) < 0 })
	if err := sorter.Add([]byte("before")); err != nil {
		t.Fatal(err)
	}
	moved := swapLeaf(t, leaf, victim)

	addErr := sorter.Add([]byte("after"))
	assertVictimRunUntouched(t, victim)
	if addErr != nil {
		t.Fatalf("spill after the swap: %v", addErr)
	}
	runs, err := filepath.Glob(filepath.Join(moved, "run", ".breeze-run-*"))
	if err != nil || len(runs) != 2 {
		t.Fatalf("runs in the verified leaf: %v %v", runs, err)
	}
	// Merge reopens each run on every buffer refill: those reopens must
	// reach the verified directory too.
	var got []string
	if err := sorter.Drain(func(b []byte) error { got = append(got, string(b)); return nil }); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(got, []string{"after", "before"}) {
		t.Fatalf("drained %v", got)
	}
	if err := sorter.Close(); err != nil {
		t.Fatal(err)
	}
	closeErr := s.Close()
	assertVictimRunUntouched(t, victim)
	if closeErr != nil {
		t.Fatal(closeErr)
	}
	if _, err := os.Lstat(filepath.Join(moved, "run")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("verified run directory after close: %v", err)
	}
}

// The same swap, landing between the crash-leftover check and its removal.
func TestFileSpoolLeafSwappedDuringWipe(t *testing.T) {
	staging, leaf := spoolStaging(t)
	run := filepath.Join(leaf, "run")
	if _, err := TrustedStateDir(run); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(run, ".breeze-run-1"), []byte("customer"), 0o600); err != nil {
		t.Fatal(err)
	}
	victim := spoolVictim(t)
	var moved string
	fileSpoolWipeHook = func() { moved = swapLeaf(t, leaf, victim) }
	t.Cleanup(func() { fileSpoolWipeHook = func() {} })

	s, err := openWalkSpool(staging, 1)
	assertVictimRunUntouched(t, victim)
	if err != nil {
		t.Fatal(err)
	}
	if moved == "" {
		t.Fatal("wipe hook never ran")
	}
	entries, err := os.ReadDir(filepath.Join(moved, "run"))
	if err != nil || len(entries) != 0 {
		t.Fatalf("verified run directory after wipe: %v %v", entries, err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	assertVictimRunUntouched(t, victim)
}

// A link left inside run is removed, never followed.
func TestFileSpoolWipeKeepsLinkTargets(t *testing.T) {
	staging, leaf := spoolStaging(t)
	run := filepath.Join(leaf, "run")
	if _, err := TrustedStateDir(run); err != nil {
		t.Fatal(err)
	}
	victim := filepath.Join(t.TempDir(), "victim")
	if err := os.MkdirAll(filepath.Join(victim, "dir"), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"file.txt", filepath.Join("dir", "inner.txt")} {
		if err := os.WriteFile(filepath.Join(victim, name), []byte("victim"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(filepath.Join(victim, "file.txt"), filepath.Join(run, "file-link")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(victim, "dir"), filepath.Join(run, "dir-link")); err != nil {
		t.Fatal(err)
	}
	s, err := openWalkSpool(staging, 1)
	if err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(run)
	if err != nil || len(entries) != 0 {
		t.Errorf("run directory after wipe: %v %v", entries, err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"file.txt", filepath.Join("dir", "inner.txt")} {
		if b, err := os.ReadFile(filepath.Join(victim, name)); err != nil || string(b) != "victim" {
			t.Fatalf("link target %s: %q %v", name, b, err)
		}
	}
}
