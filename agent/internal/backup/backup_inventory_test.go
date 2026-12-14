package backup

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/seedinventory"
)

func TestCollectInventory(t *testing.T) {
	root := t.TempDir()
	state := filepath.Join(root, "state")
	if _, err := TrustedStateDir(state); err != nil {
		t.Fatal(err)
	}
	createTempFile(t, state, "secret", "private")
	createTempFile(t, root, "a", "x")
	createTempFile(t, root, "skip.tmp", "xx")
	mgr := NewBackupManager(BackupConfig{Paths: []string{root}, Excludes: []string{"*.tmp"}})
	var progress seedinventory.Progress
	var paths []string
	req := &inventoryRequest{ctx: t.Context(), stateDir: state, layout: "L", filter: "F", progress: func(p seedinventory.Progress) { progress = p }, visit: func(r seedinventory.Record) error { paths = append(paths, r.Path); return nil }}
	if _, err := mgr.collectBackupFiles(req); err != nil {
		t.Fatal(err)
	}
	if len(paths) != 1 || paths[0] != "path_0/a" {
		t.Fatal(paths)
	}
	data, err := json.Marshal(progress)
	var fields map[string]any
	if err != nil || json.Unmarshal(data, &fields) != nil || fields["seedPhase"] != "inventorying" || fields["seedInventoryComplete"] != true || fields["seedFilesInventoried"] != float64(1) || fields["seedBytesInventoried"] != float64(1) {
		t.Fatalf("%s %v", data, err)
	}
	files, err := mgr.collectBackupFiles()
	if err != nil || len(files) < 2 {
		t.Fatalf("ordinary collector: %v %v", files, err)
	}
	req.stateDir = filepath.Join(root, "a")
	if _, err := mgr.collectBackupFiles(req); !errors.Is(err, ErrUntrustedStateDir) {
		t.Fatal(err)
	}
	req.stateDir = filepath.Join(root, "link")
	if err := os.Symlink(state, req.stateDir); err != nil {
		t.Skip(err)
	}
	if _, err := mgr.collectBackupFiles(req); !errors.Is(err, ErrUntrustedStateDir) {
		t.Fatal(err)
	}
}

func TestCollectInventoryCleanup(t *testing.T) {
	state := filepath.Join(t.TempDir(), "state")
	mgr := NewBackupManager(BackupConfig{Paths: []string{t.TempDir()}})
	req := &inventoryRequest{ctx: t.Context(), stateDir: state, layout: "one", filter: "F", visit: func(seedinventory.Record) error { return nil }}
	if e := mgr.collectInventory(req); e != nil {
		t.Fatal(e)
	}
	old, e := filepath.Glob(filepath.Join(state, "inventory-*"))
	if e != nil || len(old) != 1 {
		t.Fatal(old, e)
	}
	req.layout = "two"
	if e := mgr.collectInventory(req); e != nil {
		t.Fatal(e)
	}
	if _, e := os.Lstat(old[0]); !errors.Is(e, os.ErrNotExist) {
		t.Fatal("old inventory remains", e)
	}
}

func TestCollectInventoryRemoval(t *testing.T) {
	state := filepath.Join(t.TempDir(), "state")
	mgr := NewBackupManager(BackupConfig{Paths: []string{t.TempDir()}})
	req := &inventoryRequest{ctx: t.Context(), stateDir: state, layout: "one", filter: "F", visit: func(seedinventory.Record) error { return nil }}
	if e := mgr.collectInventory(req); e != nil {
		t.Fatal(e)
	}
	dirs, e := filepath.Glob(filepath.Join(state, "inventory-*"))
	if e != nil || len(dirs) != 1 {
		t.Fatal(dirs, e)
	}
	release, e := AcquireFileLock(filepath.Join(dirs[0], "inventory.lock"))
	if e != nil {
		t.Fatal(e)
	}
	e = RemoveInventory(state, "one")
	release()
	if !errors.Is(e, ErrLockBusy) {
		t.Fatal(e)
	}
	for range 2 {
		if e := RemoveInventory(state, "one"); e != nil {
			t.Fatal(e)
		}
	}
	if _, e := os.Lstat(dirs[0]); !errors.Is(e, os.ErrNotExist) {
		t.Fatal(e)
	}
	target := t.TempDir()
	if e := os.Symlink(target, dirs[0]); e != nil {
		t.Skip(e)
	}
	req.layout = "two"
	if e := mgr.collectInventory(req); !errors.Is(e, ErrUntrustedStateDir) {
		t.Fatal(e)
	}
	if e := RemoveInventory(state, "one"); !errors.Is(e, ErrUntrustedStateDir) {
		t.Fatal(e)
	}
}
