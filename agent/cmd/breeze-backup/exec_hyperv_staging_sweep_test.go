package main

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// W02 of #13125: the startup orphan sweep covers every fixed volume's default
// staging directory, since a default run may have staged on any of them.

// mkPrivate creates dirs the way ensureHypervDefaultStagingDir leaves them
// (owner-only; POSIX modes stand in for the Windows DACL off Windows).
func mkPrivate(t *testing.T, dirs ...string) {
	t.Helper()
	for _, d := range dirs {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
}

func TestHypervSweepBases_IncludesEveryFixedVolumeDefaultDir(t *testing.T) {
	h := stubStagingHost(t,
		fakeStagingVolume{name: "C", free: gib, total: gib, system: true},
		fakeStagingVolume{name: "D", free: gib, total: gib},
		fakeStagingVolume{name: "E", free: gib, total: gib, notFixed: true},
		fakeStagingVolume{name: "F", free: gib, total: gib})
	mkPrivate(t, h.stagingDir("C"), h.stagingDir("D"), filepath.Join(h.root("E"), "Breeze", "backup-staging"))
	configured := filepath.Join(t.TempDir(), "configured")
	got := hypervSweepBases(configured)
	// F has no staging directory: nothing to sweep there.
	want := []string{configured, os.TempDir(),
		filepath.Join(h.root("C"), "ProgramData", "Breeze", "backup-staging"),
		filepath.Join(h.root("D"), "Breeze", "backup-staging")}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("sweep bases = %q, want %q", got, want)
	}
}

// The sweep runs as SYSTEM and removes whole trees: it only enters a default
// staging directory the helper itself could have made, never one under a
// Breeze folder another account controls or a link.
func TestHypervSweepBases_SkipsDefaultDirsThatAreNotPrivate(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX modes stand in for the Windows DACL here; the lab covers Windows")
	}
	h := stubStagingHost(t,
		fakeStagingVolume{name: "C", free: gib, total: gib, system: true},
		fakeStagingVolume{name: "D", free: gib, total: gib},
		fakeStagingVolume{name: "E", free: gib, total: gib},
		fakeStagingVolume{name: "F", free: gib, total: gib})
	// C: the staging dir itself is open to others.
	if err := os.MkdirAll(h.stagingDir("C"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(h.stagingDir("C"), 0o755); err != nil {
		t.Fatal(err)
	}
	// D: the Breeze folder above it is open to others.
	mkPrivate(t, h.stagingDir("D"))
	if err := os.Chmod(filepath.Dir(h.stagingDir("D")), 0o755); err != nil {
		t.Fatal(err)
	}
	// E: the Breeze folder is a link to somewhere else.
	elsewhere := filepath.Join(t.TempDir(), "elsewhere")
	mkPrivate(t, filepath.Join(elsewhere, "backup-staging"))
	if err := os.Symlink(elsewhere, filepath.Join(h.root("E"), "Breeze")); err != nil {
		t.Fatal(err)
	}
	// F: ours.
	mkPrivate(t, h.stagingDir("F"))

	got := hypervSweepBases("")
	want := []string{"", os.TempDir(), h.stagingDir("F")}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("sweep bases = %q, want %q", got, want)
	}
}

func TestHypervSweepBases_VolumeListFailureKeepsConfiguredAndTemp(t *testing.T) {
	stubStagingHost(t)
	hypervFixedVolumes = func() ([]string, error) { return nil, errors.New("no partitions") }
	if got := hypervSweepBases(""); len(got) != 2 || got[0] != "" || got[1] != os.TempDir() {
		t.Fatalf("sweep bases = %q, want the configured (empty) and temp dirs only", got)
	}
}

func TestSweepOrphanedHypervStaging_AcrossDefaultDirs(t *testing.T) {
	h := stubStagingHost(t,
		fakeStagingVolume{name: "C", free: gib, total: gib, system: true},
		fakeStagingVolume{name: "D", free: gib, total: gib},
		fakeStagingVolume{name: "E", free: gib, total: gib})
	stale := filepath.Join(h.stagingDir("D"), "breeze-hyperv-1")
	fresh := filepath.Join(h.stagingDir("C"), "breeze-hyperv-2")
	for _, d := range []string{stale, fresh} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	old := time.Now().Add(-2 * time.Hour)
	if err := os.WriteFile(filepath.Join(stale, hypervStagingAliveMarker), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(filepath.Join(stale, hypervStagingAliveMarker), old, old); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fresh, hypervStagingAliveMarker), nil, 0o600); err != nil {
		t.Fatal(err)
	}

	// E has no staging directory at all: skipped without error.
	if n := sweepOrphanedHypervStaging(hypervSweepBases(""), hypervOrphanMinAge, hypervOrphanLegacyMinAge); n != 1 {
		t.Fatalf("removed %d, want 1", n)
	}
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatalf("stale staging dir on D still there: %v", err)
	}
	if _, err := os.Stat(fresh); err != nil {
		t.Fatalf("live staging dir on C removed: %v", err)
	}
	if _, err := os.Stat(h.stagingDir("E")); !os.IsNotExist(err) {
		t.Fatalf("the sweep must never create a staging dir: %v", err)
	}
}
