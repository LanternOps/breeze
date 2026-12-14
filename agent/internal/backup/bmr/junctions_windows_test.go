//go:build windows

package bmr

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Real-junction tests for #13338: they run only on Windows (CI's Windows
// job), against the real securefs junction calls, no seams.

// A mapped junction is created under the mapping's target, pointing at the
// restored copy of its target.
func TestJunctionPassCreatesMappedJunctionOnWindows(t *testing.T) {
	dst := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dst, "real"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dst, "real", "f.txt"), []byte("restored"), 0o644); err != nil {
		t.Fatal(err)
	}
	j := []manifestJunction{{SourcePath: `C:\Src\link`, Target: `C:\Src\real`}}
	manifest := &snapshotManifest{Junctions: j}
	plan, err := planTargetPaths(manifest, map[string]string{`C:\Src`: dst})
	if err != nil {
		t.Fatalf("plan: %v", err)
	}
	out := planJunctions(j, plan, "windows").install(context.Background())
	if out.restored != 1 || out.failed != 0 || out.skipped != 0 {
		t.Fatalf("outcome = %+v", out)
	}
	info, err := os.Lstat(filepath.Join(dst, "link"))
	if err != nil || info.Mode().IsDir() || info.Mode().IsRegular() {
		t.Fatalf("lstat link: mode=%v err=%v, want a reparse point", info, err)
	}
	got, err := os.ReadFile(filepath.Join(dst, "link", "f.txt"))
	if err != nil || string(got) != "restored" {
		t.Fatalf("read through the junction = %q, %v; want the restored copy", got, err)
	}
}

// An existing reparse point at the destination is refused, never followed
// or replaced.
func TestJunctionPassRefusesExistingReparsePointOnWindows(t *testing.T) {
	dst, outside := t.TempDir(), t.TempDir()
	plantJunction(t, dst, "link", outside)
	j := []manifestJunction{{SourcePath: `C:\Src\link`, Target: `C:\Src\real`}}
	plan, err := planTargetPaths(&snapshotManifest{Junctions: j}, map[string]string{`C:\Src`: dst})
	if err != nil {
		t.Fatalf("plan: %v", err)
	}
	out := planJunctions(j, plan, "windows").install(context.Background())
	if out.failed != 1 || out.restored != 0 {
		t.Fatalf("outcome = %+v, want the junction refused", out)
	}
	entries, err := os.ReadDir(outside)
	if err != nil || len(entries) != 0 {
		t.Fatalf("outside dir entries = %v, %v; want it untouched", entries, err)
	}
}

// A rewritten target that resolves through a junction is skipped.
func TestJunctionPassSkipsTargetThroughJunctionOnWindows(t *testing.T) {
	dst, outside := t.TempDir(), t.TempDir()
	plantJunction(t, dst, "Data", outside)
	j := []manifestJunction{{SourcePath: `C:\Src\link`, Target: `C:\Src\Data\x`}}
	plan, err := planTargetPaths(&snapshotManifest{Junctions: j}, map[string]string{`C:\Src`: dst})
	if err != nil {
		t.Fatalf("plan: %v", err)
	}
	out := planJunctions(j, plan, "windows").install(context.Background())
	if out.skipped != 1 || out.restored != 0 || !strings.Contains(strings.Join(out.warnings, "\n"), "resolves through a link") {
		t.Fatalf("outcome = %+v", out)
	}
	if _, err := os.Lstat(filepath.Join(dst, "link")); !os.IsNotExist(err) {
		t.Fatalf("lstat link err = %v, want no junction created", err)
	}
}
