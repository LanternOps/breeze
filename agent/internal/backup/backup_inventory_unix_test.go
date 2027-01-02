//go:build unix

package backup

import (
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/seedinventory"
)

func TestCollectInventoryMatchesRunSelection(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"keep", "cache.tmp", "pagefile.sys", "offline"} {
		createTempFile(t, root, name, "data")
	}
	createTempFile(t, root, "Notes.", "data")
	version := filepath.Join(root, "v1 ")
	if err := os.Mkdir(version, 0700); err != nil {
		t.Fatal(err)
	}
	createTempFile(t, version, "draft", "data")
	out := t.TempDir()
	createTempFile(t, out, "secret", "data")
	if err := os.Symlink(out, filepath.Join(root, "linked")); err != nil {
		t.Fatal(err)
	}
	trash := filepath.Join(root, "$RECYCLE.BIN")
	if err := os.Mkdir(trash, 0o700); err != nil {
		t.Fatal(err)
	}
	createTempFile(t, trash, "discard", "data")
	stubWinAttrs(t, map[string]uint32{"offline": winAttrOffline})
	// Exercise both a Unix special file and the Windows mount-point branch.
	mkfifo(t, filepath.Join(root, "pipe"))
	mkfifo(t, filepath.Join(root, "mount"))
	orig := skippedReparsePointFor
	skippedReparsePointFor = func(path string, info os.FileInfo) (skippedReparsePoint, bool) {
		if info.Name() == "mount" {
			return skippedReparsePoint{path: path, kind: reparseKindMountPoint}, true
		}
		return orig(path, info)
	}
	t.Cleanup(func() { skippedReparsePointFor = orig })

	for _, tc := range []struct {
		name              string
		config, run, want []string
	}{
		{"dispatched", nil, []string{"*.tmp", "/pagefile.sys", "$RECYCLE.BIN/**"}, []string{"path_0/Notes.", "path_0/keep", "path_0/linked", "path_0/v1 /draft"}},
		{"empty override", []string{"*"}, []string{}, []string{"path_0/$RECYCLE.BIN/discard", "path_0/Notes.", "path_0/cache.tmp", "path_0/keep", "path_0/linked", "path_0/pagefile.sys", "path_0/v1 /draft"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m := NewBackupManager(BackupConfig{Paths: []string{root}, Excludes: tc.config})
			files, skips, err := m.collectBackupFilesWithSkips(t.Context(), m.config.Paths, newExcludeMatcher(tc.run), nil)
			if err != nil {
				t.Fatal(err)
			}
			var selected, got []string
			for _, f := range files {
				if f.kind != KindDir {
					selected = append(selected, f.snapshotPath)
				}
			}
			slices.Sort(selected)
			if !slices.Equal(selected, tc.want) || skips.byKind[reparseKindMountPoint] != 1 || skips.notLocalTotal != 1 {
				t.Fatalf("unexpected collector selection %v, skips %+v", selected, skips)
			}
			req := &inventoryRequest{
				ctx: t.Context(), stateDir: filepath.Join(t.TempDir(), "state"), layout: "L", filter: "F", excludes: tc.run,
				visit: func(r seedinventory.Record) error {
					got = append(got, r.Path)
					return nil
				},
			}
			if err := m.collectInventory(req); err != nil {
				t.Fatal(err)
			}
			slices.Sort(got)
			if !slices.Equal(got, selected) {
				t.Fatalf("inventory %v, collector %v", got, selected)
			}
		})
	}
}
