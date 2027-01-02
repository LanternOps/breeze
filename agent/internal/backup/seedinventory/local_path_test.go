package seedinventory

import (
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

func TestLocalPath(t *testing.T) {
	for _, tc := range []struct {
		rel           string
		windows, unix bool
	}{
		{"", false, false},
		{".", true, true},
		{"..", false, false},
		{"../a", false, false},
		{"a/..", true, true},
		{"a/../..", false, false},
		{"a/../../b", false, false},
		{"/a", false, false},
		{"//host/share", false, false},
		{"a/b", true, true},
		{"..a/b..", true, true},
		// Real names, which filepath.IsLocal refuses on Windows.
		{"nul", true, true},
		{"NUL.txt", true, true},
		{"a/aux/con", true, true},
		{"com1", true, true},
		{"CONIN$", true, true},
		{"dot.", true, true},
		{"space ", true, true},
		{"...", true, true},
		{"a./b /c", true, true},
		// Only Windows has these separators, drives and streams.
		{`..\a`, false, true},
		{`a\..\..\b`, false, true},
		{`a\..`, true, true},
		{`\a`, false, true},
		{`\\?\C:\a`, false, true},
		{`\\host\share`, false, true},
		{`C:`, false, true},
		{`C:a`, false, true},
		{`C:\a`, false, true},
		{`a\C:\b`, false, true},
		{"file:stream", false, true},
		{`a\nul`, true, true},
	} {
		if got := localPath(tc.rel, true); got != tc.windows {
			t.Errorf("Windows: %q %v", tc.rel, got)
		}
		if got := localPath(tc.rel, false); got != tc.unix {
			t.Errorf("elsewhere: %q %v", tc.rel, got)
		}
		// Apart from the reserved names, nothing differs from the standard rule.
		if got, std := LocalPath(tc.rel), filepath.IsLocal(tc.rel); got != std && (!got || runtime.GOOS != "windows") {
			t.Errorf("%q: %v, filepath.IsLocal %v", tc.rel, got, std)
		}
	}
}

// literal lets a test on Windows use names that Win32 changes or reserves.
func literal(path string) string {
	if runtime.GOOS == "windows" {
		return extendedPath(path)
	}
	return path
}

func putReserved(t *testing.T, root string) []string {
	t.Helper()
	root = literal(root)
	if runtime.GOOS == "windows" {
		t.Cleanup(func() { // before the cleanup of the test folder
			if err := os.RemoveAll(root); err != nil {
				t.Error(err)
			}
		})
	}
	var want []string
	for _, name := range []string{"nul", "aux/con/prn", "con.txt", "dot.", "space ", "dir./file", "dir /file"} {
		p := filepath.Join(root, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("x"), 0600); err != nil {
			t.Fatal(err)
		}
		want = append(want, "path_0/"+name)
	}
	slices.Sort(want)
	return want
}

func TestReservedNamesListed(t *testing.T) {
	o := fixture(t)
	want := putReserved(t, o.Roots[0])
	collect(t, o, want...)
	collect(t, o, want...) // from the finished list
	b, err := os.ReadFile(filepath.Join(o.Dir, "skipped"))
	if err != nil || len(b) != 0 {
		t.Fatalf("skipped %s %v", b, err)
	}
}

// The queue of folders is checked again when an interrupted walk goes on.
func TestReservedNamesResume(t *testing.T) {
	o := fixture(t)
	o.segmentSize = 100 // no report before the first folder is done
	want := putReserved(t, o.Roots[0])
	checkpointRoot(t, o)
	b, err := os.ReadFile(filepath.Join(o.Dir, "directories"))
	if err != nil || !strings.Contains(string(b), "aux") {
		t.Fatalf("no such folder is waiting: %q %v", b, err)
	}
	listed := map[string]int{}
	o.readDir = func(f *os.File, n int) ([]os.DirEntry, error) {
		listed[f.Name()]++
		return f.ReadDir(n)
	}
	collect(t, o, want...)
	if listed[o.Roots[0]] != 0 {
		t.Fatal("listed the selected folder again")
	}
	checks, err := RootIdentities(t.Context(), mustRoot(t, o.Dir), o.Roots, os.Lstat, nil)
	if err != nil || len(checks) != 1 {
		t.Fatal(checks, err)
	}
}

func mustRoot(t *testing.T, dir string) *os.Root {
	t.Helper()
	r, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = r.Close() })
	return r
}

func TestReservedNamesInStateFolder(t *testing.T) {
	o := fixture(t)
	putReserved(t, filepath.Join(o.Roots[0], "state"))
	put(t, o.Roots[0], "keep", "")
	o.StateDirs = []string{filepath.Join(o.Roots[0], "state")}
	collect(t, o, "path_0/keep")
}
