//go:build windows

package backup

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/breeze-rmm/agent/internal/securefs"
)

func TestRestoreWithoutWorkRoot(t *testing.T) {
	base := t.TempDir()
	t.Setenv("TMP", base)
	t.Setenv("TEMP", base)
	provider, id := setupRestoreTestSnapshotWithSD(t, []sdTestFile{{name: "probe.txt", content: "data", sourcePath: `C:\probe.txt`}}, nil)
	target := t.TempDir()
	checked := false
	result, err := RestoreFromSnapshot(provider, RestoreConfig{SnapshotID: id, TargetPath: target}, func(phase string, _, _ int64, _ string) {
		if phase != "starting" {
			return
		}
		roots, err := filepath.Glob(filepath.Join(base, "breeze-restore-work-*"))
		if err != nil || len(roots) != 1 {
			t.Fatalf("work roots %v: %v", roots, err)
		}
		if err := securefs.VerifyPrivateDir(roots[0]); err != nil {
			t.Fatal(err)
		}
		checked = true
	})
	if err != nil || !checked || result.FilesRestored != 1 {
		t.Fatalf("restore: %+v, %v", result, err)
	}
	data, err := os.ReadFile(restoredPathForTest(t, target, `C:\probe.txt`))
	if err != nil || string(data) != "data" {
		t.Fatalf("restored %q: %v", data, err)
	}
}
