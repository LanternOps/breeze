package backup

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"
)

// Let the standard library handle callback order, partial reads and pruning.
// Only the root listing is synthetic. Opening a listed but absent child
// exercises a real open failure even when tests run as root.
type oracleListing struct {
	fs.FS
	root string
	read func(*os.File, int) ([]fs.DirEntry, error)
}

func (l oracleListing) ReadDir(name string) ([]fs.DirEntry, error) {
	f, err := os.Open(filepath.Join(l.root, name))
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	var entries []fs.DirEntry
	for {
		batch, err := l.read(f, 512)
		entries = append(entries, batch...)
		if err != nil {
			sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
			if err == io.EOF {
				err = nil
			}
			return entries, err
		}
	}
}

func (l oracleListing) walk(root string, visit fs.WalkDirFunc) error {
	return fs.WalkDir(l, ".", func(name string, e fs.DirEntry, err error) error {
		return visit(filepath.Join(root, name), e, err)
	})
}

func TestWalkOracleInjected(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "cancel"), 0700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(root, "sample")
	if err := os.WriteFile(file, nil, 0600); err != nil {
		t.Fatal(err)
	}
	fi, err := os.Stat(file)
	if err != nil {
		t.Fatal(err)
	}
	di, err := os.Stat(filepath.Join(root, "cancel"))
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name      string
		entries   []fs.DirEntry
		readErr   error
		wantFiles int
	}{
		{"partial-info-open", []fs.DirEntry{
			corpusEntry{fi, "z"}, unreadableEntry{corpusEntry{fi, "broken"}},
			corpusEntry{di, "absent"}, corpusEntry{fi, "a"},
		}, fs.ErrPermission, 2},
		{"cancel", []fs.DirEntry{corpusEntry{fi, "z"}, corpusEntry{di, "cancel"}, corpusEntry{fi, "a"}}, nil, 1},
		{"large", nil, nil, 70000},
	} {
		t.Run(tc.name, func(t *testing.T) {
			newRead := func(cancel context.CancelFunc) func(*os.File, int) ([]fs.DirEntry, error) {
				entries := tc.entries
				if tc.name == "large" {
					for i := tc.wantFiles; i > 0; i-- {
						entries = append(entries, corpusEntry{fi, fmt.Sprintf("%08d", i)})
					}
				}
				return func(f *os.File, n int) ([]fs.DirEntry, error) {
					if f.Name() != root {
						cancel()
						return []fs.DirEntry{corpusEntry{fi, "child"}}, io.EOF
					}
					if len(entries) == 0 {
						return nil, io.EOF
					}
					// Return the partial error alongside a nonempty second batch.
					if tc.readErr != nil {
						n = 2
					}
					batch := entries[:min(n, len(entries))]
					entries = entries[len(batch):]
					if len(entries) == 0 {
						return batch, tc.readErr
					}
					return batch, nil
				}
			}
			m := new(BackupManager)
			roots := []string{root}
			refCtx, stopRef := context.WithCancel(t.Context())
			defer stopRef()
			listing := oracleListing{os.DirFS(root), root, newRead(stopRef)}
			want, ws, we := m.referenceWalk(refCtx, roots, nil, nil, oracleFilepath(listing.walk))
			if len(want) != tc.wantFiles || (tc.readErr != nil && strings.Count(fmt.Sprint(we), "\n") != 2) ||
				(tc.name == "cancel" && !errors.Is(we, errBackupStopped)) || (tc.name == "large" && we != nil) {
				t.Fatalf("unexpected reference result: %d files, %v", len(want), we)
			}
			ctx, stop := context.WithCancel(t.Context())
			defer stop()
			sink := &walkSink{options: walkOptions{read: newRead(stop)}}
			gs, ge := m.walkBackupFiles(ctx, roots, nil, nil, sink)
			got := sink.files
			if !errors.Is(ge, errBackupStopped) {
				got = sink.sortedFiles()
			}
			if !reflect.DeepEqual(got, want) || !reflect.DeepEqual(gs, ws) || fmt.Sprint(ge) != fmt.Sprint(we) {
				t.Fatalf("files %d/%d, skips %+v/%+v, errors %v/%v", len(got), len(want), gs, ws, ge, we)
			}
		})
	}
}
