//go:build unix

package backup

import (
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/seedinventory"
)

func TestSeedCoverageJoinKeys(t *testing.T) {
	root := t.TempDir()
	makeTree := func(dir string) string {
		sub := filepath.Join(dir, "same")
		if err := os.Mkdir(sub, 0700); err != nil {
			t.Fatal(err)
		}
		return createTempFile(t, sub, "file", "data")
	}
	file, other := makeTree(root), makeTree(t.TempDir())
	sub := filepath.Dir(file)
	link := filepath.Join(root, "link")
	linkedDir := filepath.Join(t.TempDir(), "linked")
	for name, target := range map[string]string{link: file, linkedDir: sub} {
		if err := os.Symlink(target, name); err != nil {
			t.Fatal(err)
		}
	}
	backslash := createTempFile(t, root, `a\b`, "data")
	live := filepath.Join(t.TempDir(), "live")
	for _, tc := range []struct {
		name    string
		roots   []string
		shadows map[string]string
		want    []string
	}{
		{"slash", []string{root + "/"}, nil, []string{file, link, backslash}},
		{"double slash", []string{root + "//"}, nil, []string{file, link, backslash}},
		{"overlap", []string{root, sub}, nil, []string{file, file, link, backslash}},
		{"same basename", []string{sub, filepath.Dir(other)}, nil, []string{file, other}},
		{"individual", []string{file}, nil, []string{file}},
		{"symlink directory root", []string{linkedDir}, nil, []string{linkedDir}},
		{"shadow", []string{sub}, map[string]string{live: root}, []string{filepath.Join(live, "same", "file")}},
	} {
		t.Run(tc.name, func(t *testing.T) { checkSeedJoinKeys(t, tc.roots, tc.shadows, tc.want) })
	}
	if runtime.GOOS == "linux" {
		t.Run("non UTF-8", func(t *testing.T) {
			dir := t.TempDir()
			// The binary inventory and both walks preserve the raw filename byte.
			// This comparison ends before JSON manifest encoding replaces it with U+FFFD.
			path := filepath.Join(dir, "raw-\xff")
			if err := os.WriteFile(path, nil, 0600); err != nil {
				t.Skipf("filesystem rejected non-UTF-8 name: %v", err)
			}
			checkSeedJoinKeys(t, []string{dir}, nil, []string{path})
		})
	}
}

func checkSeedJoinKeys(t *testing.T, roots []string, shadows map[string]string, want []string) {
	t.Helper()
	m := NewBackupManager(BackupConfig{Paths: roots})
	excl := newExcludeMatcher(nil)
	files, _, err := m.collectBackupFilesWithSkips(t.Context(), roots, excl, nil)
	if err != nil {
		t.Fatal(err)
	}
	originalPathsForVSS(files, shadows)
	sink := new(walkSink)
	if _, err := m.walkBackupFiles(t.Context(), roots, excl, nil, sink, &streamRun{shadows: shadows}); err != nil {
		t.Fatal(err)
	}
	keys := func(files []backupFile) map[string]string {
		out := make(map[string]string)
		for _, f := range files {
			if f.kind == KindDir {
				continue
			}
			label := f.snapshotPath
			// The walk labels a directory symlink root "path_0", while
			// inventory treats it as a file root and includes its basename.
			if !strings.Contains(label, "/") {
				label += "/" + filepath.Base(f.sourcePath)
			}
			out[label] = journalLookupKey(f)
		}
		return out
	}
	legacy := keys(files)
	got := slices.Sorted(maps.Values(legacy))
	slices.Sort(want)
	if !slices.Equal(got, want) {
		t.Fatalf("legacy keys %q, want %q", got, want)
	}
	if stream := keys(sink.files); !maps.Equal(stream, legacy) {
		t.Errorf("stream keys %q, legacy %q", stream, legacy)
	}

	// Leave one ordinal pending per replay to pair the exact scan key with
	// its inventory path. Comparing sets alone would miss swapped roots.
	scanned := make(map[string]string)
	state := filepath.Join(t.TempDir(), "state")
	for ordinal := range len(want) {
		var key string
		err = m.collectInventory(&inventoryRequest{
			ctx: t.Context(), stateDir: state, layout: "L", filter: "F", shadows: shadows,
			coverage: func(done []byte, scan func(func(string, int) error) error) error {
				return scan(func(k string, i int) error {
					if i >= len(want) {
						t.Fatalf("extra scan key %q at ordinal %d", k, i)
					}
					if i == ordinal {
						key = k
					} else {
						done[i/8] |= 1 << (i % 8)
					}
					return nil
				})
			},
			visit: func(r seedinventory.Record) error { scanned[r.Path] = key; return nil },
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	if !maps.Equal(scanned, legacy) {
		t.Errorf("scanKeys %q, legacy %q", scanned, legacy)
	}
}
