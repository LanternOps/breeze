//go:build windows

package bmr

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup"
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

// Content that was backed up through a junction comes back as a folder where
// the junction was recorded. A junction that already stands there and leads
// outside is never written through.
func TestRecoveryLinks_ContentBehindAJunctionOnWindows(t *testing.T) {
	withRecoverHost(t, "windows")
	junctions := []backup.SnapshotJunction{{SourcePath: `C:\Src\Cur`, Target: `C:\Src\v1`}, {SourcePath: `C:\Src\plain`, Target: `C:\Src\v1`}}
	content := []linkFile{{path: `C:\Src\v1\b.txt`, content: "b"}, {path: `c:\src\cur\a.txt`, content: "a"}}

	dst := t.TempDir()
	res := recoverLinks(t, false, map[string]string{`C:\Src`: dst}, junctions, content...)
	if res.Status != "completed" || res.FilesRestored != 3 || res.FailedFiles != 0 || !strings.Contains(linkNotes(res), `C:\Src\Cur`) {
		t.Fatalf("result = %+v", res)
	}
	wantFile(t, filepath.Join(dst, "cur", "a.txt"), "a")
	if got, err := os.ReadFile(filepath.Join(dst, "plain", "b.txt")); err != nil || string(got) != "b" {
		t.Fatalf("read through the other junction = %q %v", got, err)
	}

	dst, outside := t.TempDir(), t.TempDir()
	plantJunction(t, dst, "cur", outside)
	res = recoverLinks(t, false, map[string]string{`C:\Src`: dst}, junctions, content...)
	if res.Status != "partial" || res.FailedFiles == 0 {
		t.Fatalf("result = %+v, want the content refused", res)
	}
	if left, err := os.ReadDir(outside); err != nil || len(left) != 0 {
		t.Fatalf("something was written through the junction: %v %v", left, err)
	}
}

// A junction as the only content below a link spelled in another case: the
// link gives way, and the junction is created in a real folder.
func TestRecoveryLinks_JunctionBelowALinkOnWindows(t *testing.T) {
	withRecoverHost(t, "windows")
	dst := t.TempDir()
	junctions := []backup.SnapshotJunction{{SourcePath: `C:\Src\Cur`, Target: `C:\Src\v1`}, {SourcePath: `c:\src\cur\inner`, Target: `C:\Src\v1`}}
	res := recoverLinks(t, false, map[string]string{`C:\Src`: dst}, junctions, linkFile{path: `C:\Src\v1\b.txt`, content: "b"})
	if res.Status != "completed" || res.FilesRestored != 2 || res.FailedFiles != 0 || !strings.Contains(linkNotes(res), `C:\Src\Cur`) {
		t.Fatalf("result = %+v", res)
	}
	if got, err := os.ReadFile(filepath.Join(dst, "Cur", "inner", "b.txt")); err != nil || string(got) != "b" {
		t.Fatalf("read through the inner junction = %q %v", got, err)
	}
}

// In place, content below a recorded junction goes back behind it if the
// junction stands. Otherwise the junction gives way: nobody recorded whose it
// was.
func TestRecoveryLinks_InPlaceAJunctionCarriesItsContentOnWindows(t *testing.T) {
	withRecoverHost(t, "windows")
	for name, prepare := range map[string]func(root, elsewhere string){
		"nothing":       func(string, string) {},
		"the junction":  func(root, _ string) { plantJunction(t, root, "cur", filepath.Join(root, "v1")) },
		"another":       func(root, elsewhere string) { plantJunction(t, root, "cur", elsewhere) },
		"empty folder":  func(root, _ string) { _ = os.MkdirAll(filepath.Join(root, "cur"), 0o755) },
		"a folder link": func(root, elsewhere string) { symlinkOrSkip(t, elsewhere, filepath.Join(root, "cur")) },
	} {
		root, elsewhere := t.TempDir(), t.TempDir()
		cur, v1 := filepath.Join(root, "cur"), filepath.Join(root, "v1")
		prepare(root, elsewhere)
		res := recoverLinks(t, false, nil, []backup.SnapshotJunction{{SourcePath: cur, Target: v1}},
			linkFile{path: filepath.Join(cur, "sub", "a.txt"), content: "a"}, linkFile{path: filepath.Join(v1, "b.txt"), content: "b"})
		if res.Status != "completed" || res.FailedFiles != 0 {
			t.Fatalf("%s: result = %+v", name, res)
		}
		wantFile(t, filepath.Join(cur, "sub", "a.txt"), "a")
		if name == "the junction" {
			wantFile(t, filepath.Join(v1, "sub", "a.txt"), "a")
			if got, err := os.ReadFile(filepath.Join(cur, "b.txt")); err != nil || string(got) != "b" || linkNotes(res) != "" {
				t.Fatalf("read through the junction = %q %v, notes %q", got, err, linkNotes(res))
			}
		} else if info, err := os.Lstat(cur); err != nil || !info.IsDir() || !strings.Contains(linkNotes(res), cur) {
			t.Fatalf("%s: %v %v, notes %q", name, info, err, linkNotes(res))
		}
		if left, err := os.ReadDir(elsewhere); err != nil || len(left) != 0 {
			t.Fatalf("%s: something was written elsewhere: %v %v", name, left, err)
		}
	}
}

// `mklink /D link \Data\X` leads to the root of the drive of the link.
func TestFollow_RootedTargetOnWindows(t *testing.T) {
	if got := linkDestination(`C:\Users\bob\l`, `\Data\X`); got != `C:\Data\X` {
		t.Fatalf("destination = %s", got)
	}
	if got := linkDestination(`C:\Users\bob\l`, `\\srv\share\X`); got != `\\srv\share\X` {
		t.Fatalf("destination = %s", got)
	}
	dir := t.TempDir()
	link, missing := filepath.Join(dir, "l"), filepath.Join(dir, "missing", "X")
	symlinkOrSkip(t, missing[len(filepath.VolumeName(missing)):], link)
	want, err := follow(missing, nil)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := follow(link, nil); err != nil || !strings.EqualFold(got, want) {
		t.Fatalf("follow = %s %v, want %s", got, err, want)
	}
}
