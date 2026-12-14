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
	root := t.TempDir()
	createTempFile(t, root, "base", "x")
	mgr := NewBackupManager(BackupConfig{Paths: []string{root}})
	one := inventoryRequest{ctx: t.Context(), stateDir: state, layout: "one", filter: "F", visit: func(seedinventory.Record) error { return nil }}
	two := one
	two.layout = "two"

	// Nest opens inside visits so both layout locks are held deterministically.
	overlapped := false
	active := one
	active.visit = func(seedinventory.Record) error {
		nested := two
		nested.visit = func(seedinventory.Record) error {
			overlapped = true
			if err := mgr.collectInventory(&one); !errors.Is(err, ErrLockBusy) {
				t.Fatalf("reopening active layout: %v", err)
			}
			return nil
		}
		return mgr.collectInventory(&nested)
	}
	if err := mgr.collectInventory(&active); err != nil {
		t.Errorf("overlapping layouts: %v", err)
	} else if !overlapped {
		t.Fatal("second layout never visited a record")
	}

	createTempFile(t, root, "later", "x")
	if err := mgr.collectInventory(&two); err != nil {
		t.Fatal(err)
	}
	var paths []string
	one.visit = func(r seedinventory.Record) error {
		paths = append(paths, r.Path)
		return nil
	}
	if err := mgr.collectInventory(&one); err != nil {
		t.Fatal(err)
	}
	if len(paths) != 1 || paths[0] != "path_0/base" {
		t.Fatalf("expected original inventory, got %v", paths)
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
	createTempFile(t, target, "segments", "untouched")
	if err := RemoveInventory(state, "one"); !errors.Is(err, ErrUntrustedStateDir) {
		t.Fatal(err)
	}
	if err := mgr.collectInventory(req); !errors.Is(err, ErrUntrustedStateDir) {
		t.Fatal(err)
	}
	req.layout = "two"
	if err := mgr.collectInventory(req); err != nil {
		t.Errorf("opening sibling layout: %v", err)
	}
	if data, err := os.ReadFile(filepath.Join(target, "segments")); err != nil || string(data) != "untouched" {
		t.Fatalf("symlink target changed: %q, %v", data, err)
	}
}

func TestCollectInventoryRunExclusionsInvalidateCache(t *testing.T) {
	root := t.TempDir()
	createTempFile(t, root, "pagefile.sys", "data")
	m := NewBackupManager(BackupConfig{Paths: []string{root}})
	var paths []string
	req := &inventoryRequest{
		ctx: t.Context(), stateDir: filepath.Join(t.TempDir(), "state"), layout: "L", filter: "F",
		visit: func(r seedinventory.Record) error {
			paths = append(paths, r.Path)
			return nil
		},
	}
	if err := m.collectInventory(req); err != nil || len(paths) != 1 {
		t.Fatalf("initial inventory: %v, %v", paths, err)
	}
	paths = nil
	req.excludes = []string{"/pagefile.sys"}
	if err := m.collectInventory(req); err != nil || len(paths) != 0 {
		t.Fatalf("inventory after policy change: %v, %v", paths, err)
	}
}

func TestCollectInventoryRootNormalization(t *testing.T) {
	const shadow = `\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy12`
	for _, tc := range []struct{ input, want string }{
		{`C:\`, `C:\`}, {shadow, shadow + `\`}, {shadow + `\`, shadow + `\`},
		{`\\?\C:\`, `\\?\C:\`}, {`\\server\share\`, `\\server\share\`},
		{"/", string(filepath.Separator)}, {"/normal/./dir/", filepath.FromSlash("/normal/dir")},
	} {
		if got := cleanBackupRoot(tc.input); got != tc.want {
			t.Errorf("root %q = %q, want %q", tc.input, got, tc.want)
		}
	}
}
