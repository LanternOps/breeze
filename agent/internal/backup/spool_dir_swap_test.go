//go:build !windows

package backup

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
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

// victimWatch records anything a provider download leaves in the victim
// directory, even when a later cleanup by name would remove it again.
type victimWatch struct {
	providers.BackupProvider
	victimRun string
	leaked    []string
}

func (w *victimWatch) Download(key, dst string) error {
	err := w.BackupProvider.Download(key, dst)
	entries, readErr := os.ReadDir(w.victimRun)
	if readErr != nil {
		w.leaked = append(w.leaked, readErr.Error())
	}
	for _, e := range entries {
		if e.Name() != "keep.txt" {
			w.leaked = append(w.leaked, e.Name())
		}
	}
	return err
}

// The base spool reads manifests into the run directory. After the leaf is
// swapped for a symlink, every staging file must still be created, read and
// removed in the verified directory, never under the victim.
func TestBaseSpoolReadsIgnoreSwappedLeaf(t *testing.T) {
	staging, leaf := spoolStaging(t)
	victim := spoolVictim(t)
	s, err := openWalkSpool(staging, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := s.Close(); err != nil {
			t.Error(err)
		}
	}()
	opts := s.baseOptions(0)
	p := newMockProvider()
	files := []SnapshotFile{{SourcePath: "a", BackupPath: "obj/a"}, {SourcePath: "b", BackupPath: "obj/b"}}
	storeManifest(t, p, &Snapshot{ID: "base", BackupIdentity: "mine", Timestamp: time.Unix(1, 0), Files: files})
	att := attestationOfStored(t, p, "base")
	moved := swapLeaf(t, leaf, victim)
	watch := &victimWatch{BackupProvider: p, victimRun: filepath.Join(victim, "run")}

	drain := func(name string, b *baseSpool, why string, err error) int {
		t.Helper()
		if err != nil || why != "" || b == nil {
			t.Fatalf("%s: %q %v", name, why, err)
		}
		n := 0
		if err := b.Drain(func(SnapshotFile) error { n++; return nil }); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if err := b.Close(); err != nil {
			t.Fatal(err)
		}
		return n
	}
	b, why, err := opts.legacy(t.Context(), watch, "mine")
	if n := drain("legacy", b, why, err); n != len(files) {
		t.Fatalf("legacy read %d entries", n)
	}
	b, why, err = opts.server(t.Context(), watch, "base", "mine", att)
	if n := drain("server", b, why, err); n != len(files) {
		t.Fatalf("server read %d entries", n)
	}
	for _, v := range committedVectors(t) {
		if v.Name != "duplicate" {
			continue
		}
		root := digestBytes(v.Root)
		vatt := &BaseAttestation{ManifestKey: v.rootKey(), ManifestSHA256: root.SHA256, ManifestSize: root.Size}
		var want Snapshot
		if err := json.Unmarshal(v.Logical, &want); err != nil {
			t.Fatal(err)
		}
		vwatch := &victimWatch{BackupProvider: v.store(), victimRun: watch.victimRun}
		b, why, err := opts.server(t.Context(), vwatch, want.ID, want.BackupIdentity, vatt)
		drain("v4", b, why, err)
		watch.leaked = append(watch.leaked, vwatch.leaked...)
	}
	if len(watch.leaked) > 0 {
		t.Fatalf("downloads reached the victim: %v", watch.leaked)
	}
	assertVictimRunUntouched(t, victim)
	entries, err := os.ReadDir(filepath.Join(moved, "run"))
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if !strings.HasPrefix(e.Name(), ".breeze-") {
			t.Fatalf("staging left in the run directory: %s", e.Name())
		}
	}
}
