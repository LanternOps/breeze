//go:build !windows

package security

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestFilePlaceRestoreGivesTheModeBack(t *testing.T) {
	for _, mode := range []os.FileMode{0o755, 0o640, 0o444, 0o755 | os.ModeSetuid, 0o644 | os.ModeSticky} {
		file := placeFile(t, filepath.Join(t.TempDir(), "bin", "tool"), "#!/bin/sh\n", mode)
		if _, err := RestoreQuarantined(quarantined(t, file), file); err != nil {
			t.Fatal(err)
		}
		if info, err := os.Stat(file); err != nil || info.Mode() != mode {
			t.Errorf("mode %v, want %v (%v)", info.Mode(), mode, err)
		}
	}
	// An entry without a manifest was moved as it was: it has its own mode.
	entry := placeFile(t, filepath.Join(t.TempDir(), "q", "tool-1"), "legacy", 0o755)
	target := filepath.Join(t.TempDir(), "bin", "tool")
	if _, err := RestoreQuarantined(entry, target); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(target); err != nil || info.Mode() != 0o755 {
		t.Errorf("mode %v, want 0755 (%v)", info.Mode(), err)
	}
}

func TestFilePlaceRestoreNeedsTheRecordedOwner(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root may give a file to anybody")
	}
	file := placeFile(t, filepath.Join(t.TempDir(), "bin", "tool"), "x", 0o755)
	dest := quarantined(t, file)
	raw, err := os.ReadFile(dest + ".json")
	if err != nil {
		t.Fatal(err)
	}
	var manifest QuarantineManifest
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatal(err)
	}
	if manifest.UID == nil || int(*manifest.UID) != os.Geteuid() {
		t.Fatalf("recorded owner %v", manifest.UID)
	}
	other := uint32(0)
	manifest.UID = &other
	if raw, err = json.Marshal(manifest); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dest+".json", raw, 0o600); err != nil {
		t.Fatal(err)
	}
	refusedRestore(t, dest, file, "cannot give the file its former owner and mode")
	if _, err := os.Lstat(file); !os.IsNotExist(err) {
		t.Fatalf("the file stayed behind with another owner: %v", err)
	}
	stillQuarantined(t, dest)
}

// The mode and owner of the record count only for a copy in the agent's own
// folder.
func TestFilePlaceRestoreTakesRightsOnlyFromTheOwnFolder(t *testing.T) {
	file := placeFile(t, filepath.Join(t.TempDir(), "bin", "tool"), "x", 0o755|os.ModeSetuid)
	dest := quarantinedIn(t, file, filepath.Join(t.TempDir(), "kept"))
	if _, err := RestoreQuarantined(dest, file); err != nil {
		t.Fatal(err)
	}
	holds(t, file, "x")
	if info, err := os.Stat(file); err != nil || info.Mode() != 0o600 {
		t.Errorf("mode %v, want 0600 (%v)", info.Mode(), err)
	}
}

func TestFilePlaceRestoreAsRootGivesOwnerAndSetIDBack(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("only root may give a file to somebody else")
	}
	want := 0o755 | os.ModeSetuid | os.ModeSetgid
	for _, own := range []bool{true, false} {
		file := placeFile(t, filepath.Join(t.TempDir(), "bin", "tool"), "x", 0o755)
		if err := os.Chown(file, 1000, 1001); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(file, want); err != nil {
			t.Fatal(err)
		}
		dest := quarantined(t, file)
		if !own {
			ownQuarantineDir = DefaultQuarantineDir
		}
		if _, err := RestoreQuarantined(dest, file); err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(file)
		if err != nil {
			t.Fatal(err)
		}
		st := info.Sys().(*syscall.Stat_t)
		if own && (st.Uid != 1000 || st.Gid != 1001 || info.Mode() != want) {
			t.Errorf("mode %v owner %d:%d", info.Mode(), st.Uid, st.Gid)
		}
		if !own && (st.Uid != 0 || info.Mode() != 0o600) {
			t.Errorf("from another folder: mode %v owner %d:%d", info.Mode(), st.Uid, st.Gid)
		}
	}
}

// returnsWithPipe runs do, which comes back at once with pipe in its way.
func returnsWithPipe(t *testing.T, pipe string, do func() error) error {
	t.Helper()
	done := make(chan error, 1)
	go func() { done <- do() }()
	select {
	case err := <-done:
		return err
	case <-time.After(5 * time.Second):
		t.Error("the operation waits for a writer of the pipe")
	}
	if f, err := os.OpenFile(pipe, os.O_WRONLY|syscall.O_NONBLOCK, 0); err == nil {
		_ = f.Close()
	}
	return <-done
}

func TestFilePlaceRestoreReadsTheManifestOnlyFromAFile(t *testing.T) {
	file := placeFile(t, filepath.Join(t.TempDir(), "docs", "tool.bin"), "content", 0o644)
	dest := quarantinedIn(t, file, filepath.Join(t.TempDir(), "kept"))
	manifest := dest + ".json"
	if err := os.Remove(manifest); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(manifest, 0o666); err != nil {
		t.Fatal(err)
	}
	err := returnsWithPipe(t, manifest, func() error { _, err := RestoreQuarantined(dest, file); return err })
	if err == nil || !strings.Contains(err.Error(), "is not a file") {
		t.Errorf("%v", err)
	}
	holdsOnly(t, filepath.Dir(file))
}

func TestAutoQuarantineTakesOnlyAFile(t *testing.T) {
	dir := t.TempDir()
	p, sum := writeVictim(t, dir, "v.bin")
	if err := os.Remove(p); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(p, 0o666); err != nil {
		t.Fatal(err)
	}
	threats := []Threat{{Name: "a", Path: p, SHA256: sum, RuleSetID: "s1", autoQuarantine: true}}
	err := returnsWithPipe(t, p, func() error {
		(&SecurityScanner{QuarantineDir: filepath.Join(dir, "q")}).autoQuarantine(threats)
		return nil
	})
	if err != nil || !threats[0].QuarantineFailed || !strings.Contains(threats[0].QuarantineError, "is not a file") {
		t.Errorf("%+v", threats[0])
	}
}
