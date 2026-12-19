package patching

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func testSnapshot(commandID, pkg string, savedAt time.Time) OutcomeSnapshot {
	return OutcomeSnapshot{
		CommandID: commandID,
		Provider:  "winget",
		PackageID: pkg,
		PatchRef:  map[string]string{"id": "p-1", "source": "third_party", "externalId": "winget:" + pkg, "title": pkg},
		Before: PackageRead{State: PackagePresent, Name: "7-Zip 24.09 (x64)", InstalledVersion: "24.09",
			AvailableVersion: "26.06", WingetCode: "0x00000000"},
		Registry:         []RegistryRef{{View: "64", KeyName: "7-Zip", DisplayName: "7-Zip 24.09 (x64)"}},
		ExpectedVersion:  "26.06",
		ActedVersion:     "26.06",
		RestoreOnMissing: true,
		Phase:            SnapshotPhaseInstalling,
		SavedAt:          savedAt,
	}
}

func TestSnapshotStoreRoundTrip(t *testing.T) {
	s := NewFileSnapshotStore(filepath.Join(t.TempDir(), "patch-outcomes"))
	want := testSnapshot("cmd-1", "7zip.7zip", time.Date(2026, 12, 19, 10, 0, 0, 0, time.UTC))
	if err := s.Save(want); err != nil {
		t.Fatal(err)
	}
	got, err := s.ListByCommand("cmd-1")
	if err != nil || len(got) != 1 {
		t.Fatalf("got %d snapshots, err %v", len(got), err)
	}
	if got[0].Before != want.Before || got[0].Registry[0] != want.Registry[0] || got[0].PatchRef["externalId"] != "winget:7zip.7zip" ||
		got[0].ActedVersion != "26.06" || !got[0].RestoreOnMissing || got[0].Phase != SnapshotPhaseInstalling || !got[0].SavedAt.Equal(want.SavedAt) {
		t.Fatalf("round trip lost data: %+v", got[0])
	}
}

// A second save for the same command and package replaces the first (phase
// "before" becomes "installing").
func TestSnapshotStoreSaveReplacesSameKey(t *testing.T) {
	s := NewFileSnapshotStore(t.TempDir())
	first := testSnapshot("cmd-1", "7zip.7zip", time.Now())
	first.Phase = SnapshotPhaseBefore
	first.ActedVersion = ""
	if err := s.Save(first); err != nil {
		t.Fatal(err)
	}
	if err := s.Save(testSnapshot("cmd-1", "7ZIP.7zip", time.Now())); err != nil {
		t.Fatal(err)
	}
	got, _ := s.ListByCommand("cmd-1")
	if len(got) != 1 || got[0].Phase != SnapshotPhaseInstalling {
		t.Fatalf("got %+v", got)
	}
}

// Review Focus 3: two installs of one package at once (a ring job and a tech)
// keep separate snapshots.
func TestSnapshotStoreKeysByCommand(t *testing.T) {
	s := NewFileSnapshotStore(t.TempDir())
	older := time.Now().Add(-time.Minute)
	if err := s.Save(testSnapshot("cmd-1", "7zip.7zip", older)); err != nil {
		t.Fatal(err)
	}
	if err := s.Save(testSnapshot("cmd-2", "7zip.7zip", time.Now())); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"cmd-1", "cmd-2"} {
		if got, _ := s.ListByCommand(id); len(got) != 1 || got[0].CommandID != id {
			t.Fatalf("command %s: %+v", id, got)
		}
	}
	byPkg, err := s.ListByPackage("winget", "7ZIP.7ZIP")
	if err != nil || len(byPkg) != 2 {
		t.Fatalf("by package: %d, %v", len(byPkg), err)
	}
	if byPkg[0].CommandID != "cmd-2" || byPkg[1].CommandID != "cmd-1" {
		t.Fatalf("not newest first: %s, %s", byPkg[0].CommandID, byPkg[1].CommandID)
	}
}

func TestSnapshotStoreDeleteRemovesOne(t *testing.T) {
	s := NewFileSnapshotStore(t.TempDir())
	_ = s.Save(testSnapshot("cmd-1", "7zip.7zip", time.Now()))
	_ = s.Save(testSnapshot("cmd-1", "Zoom.Zoom", time.Now()))
	_ = s.Save(testSnapshot("cmd-2", "7zip.7zip", time.Now()))
	if err := s.Delete("cmd-1", "winget", "7zip.7zip"); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.ListByCommand("cmd-1"); len(got) != 1 || got[0].PackageID != "Zoom.Zoom" {
		t.Fatalf("cmd-1: %+v", got)
	}
	if got, _ := s.ListByCommand("cmd-2"); len(got) != 1 {
		t.Fatalf("cmd-2: %+v", got)
	}
	if err := s.Delete("cmd-1", "winget", "7zip.7zip"); err != nil {
		t.Fatalf("deleting a missing snapshot: %v", err)
	}
}

func TestSnapshotStorePruneRemovesOnlyOld(t *testing.T) {
	s := NewFileSnapshotStore(t.TempDir())
	now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	s.now = func() time.Time { return now }
	_ = s.Save(testSnapshot("old", "7zip.7zip", now.Add(-31*24*time.Hour)))
	_ = s.Save(testSnapshot("new", "7zip.7zip", now.Add(-29*24*time.Hour)))
	if err := s.Prune(30 * 24 * time.Hour); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.ListByCommand("old"); len(got) != 0 {
		t.Fatalf("old kept: %+v", got)
	}
	if got, _ := s.ListByCommand("new"); len(got) != 1 {
		t.Fatalf("new pruned: %+v", got)
	}
}

func TestSnapshotStoreCorruptFileSkippedAndRemoved(t *testing.T) {
	dir := t.TempDir()
	s := NewFileSnapshotStore(dir)
	_ = s.Save(testSnapshot("cmd-1", "7zip.7zip", time.Now()))
	bad := filepath.Join(dir, "0123456789abcdef0123456789abcdef.json")
	if err := os.WriteFile(bad, []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	got, err := s.ListByCommand("cmd-1")
	if err != nil || len(got) != 1 {
		t.Fatalf("got %d, err %v", len(got), err)
	}
	if _, err := os.Stat(bad); !os.IsNotExist(err) {
		t.Fatalf("corrupt file kept: %v", err)
	}
}

func TestSnapshotStoreMissingDirListsNothing(t *testing.T) {
	s := NewFileSnapshotStore(filepath.Join(t.TempDir(), "absent"))
	if got, err := s.ListByPackage("winget", "7zip.7zip"); err != nil || len(got) != 0 {
		t.Fatalf("got %+v, %v", got, err)
	}
	if err := s.Prune(time.Hour); err != nil {
		t.Fatal(err)
	}
}

func TestSnapshotStoreFileModes(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix permission bits")
	}
	dir := filepath.Join(t.TempDir(), "patch-outcomes")
	s := NewFileSnapshotStore(dir)
	if err := s.Save(testSnapshot("cmd-1", "7zip.7zip", time.Now())); err != nil {
		t.Fatal(err)
	}
	if fi, _ := os.Stat(dir); fi.Mode().Perm() != 0o700 {
		t.Fatalf("dir mode %v", fi.Mode().Perm())
	}
	files, _ := filepath.Glob(filepath.Join(dir, "*.json"))
	if len(files) != 1 {
		t.Fatalf("files %v", files)
	}
	if fi, _ := os.Stat(files[0]); fi.Mode().Perm() != 0o600 {
		t.Fatalf("file mode %v", fi.Mode().Perm())
	}
}

// A file that cannot be opened (an antivirus lock, a sharing violation) is not
// corrupt: it is skipped and kept.
func TestSnapshotStoreUnopenableFileKept(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("needs unix permission bits and a non-root user")
	}
	dir := t.TempDir()
	s := NewFileSnapshotStore(dir)
	if err := s.Save(testSnapshot("cmd-1", "7zip.7zip", time.Now())); err != nil {
		t.Fatal(err)
	}
	files, _ := filepath.Glob(filepath.Join(dir, "*.json"))
	if err := os.Chmod(files[0], 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(files[0], 0o600) })
	if got, err := s.ListByCommand("cmd-1"); err != nil || len(got) != 0 {
		t.Fatalf("got %+v, %v", got, err)
	}
	if _, err := os.Stat(files[0]); err != nil {
		t.Fatalf("unopenable snapshot removed: %v", err)
	}
}
