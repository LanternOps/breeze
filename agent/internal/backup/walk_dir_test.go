package backup

import (
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
)

func testSpool(t *testing.T) *extsort.Dir {
	return testSpoolAt(t, filepath.Join(t.TempDir(), "spool"))
}

func testSpoolAt(t *testing.T, dir string) *extsort.Dir {
	if _, err := TrustedStateDir(dir); err != nil {
		t.Fatal(err)
	}
	d, err := extsort.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := d.Close(); err != nil {
			t.Error(err)
		}
	})
	return d
}

func TestWalkTree(t *testing.T) {
	d := testSpool(t)
	for _, c := range backupCorpus(t, 8) {
		for _, root := range c.roots {
			for _, stop := range []error{nil, fs.SkipDir, fs.SkipAll} {
				var got, want []string
				callback := func(dst *[]string) fs.WalkDirFunc {
					return func(p string, e fs.DirEntry, err error) error {
						*dst = append(*dst, fmt.Sprint(p, err))
						if e != nil && (e.Name() == "nested" || e.Name() == "A.txt") {
							return stop
						}
						return nil
					}
				}
				a := filepath.WalkDir(root, callback(&want))
				b := walkTree(root, walkOptions{dir: d, limit: 2}, callback(&got), nil)
				if fmt.Sprint(a) != fmt.Sprint(b) || !reflect.DeepEqual(got, want) {
					t.Fatalf("%v %v: %v vs %v", a, b, got, want)
				}
			}
		}
	}
}

type corpusEntry struct {
	fs.FileInfo
	name string
}

func (e corpusEntry) Name() string { return e.name }

func (e corpusEntry) Type() fs.FileMode { return e.Mode().Type() }

func (e corpusEntry) Info() (fs.FileInfo, error) { return e, nil }

// Synthetic listings keep even the million-entry case independent of disk quotas.
func corpusListing(t *testing.T, n int) (string, func(*os.File, int) ([]fs.DirEntry, error)) {
	root := t.TempDir()
	p := filepath.Join(root, "sample")
	if err := os.WriteFile(p, nil, 0600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	return root, func(_ *os.File, count int) ([]fs.DirEntry, error) {
		if count != 512 {
			t.Fatal(count)
		}
		if n == 0 {
			return nil, io.EOF
		}
		batch := make([]fs.DirEntry, min(count, n))
		for i := range batch {
			n--
			batch[i] = corpusEntry{info, fmt.Sprintf("%08d", n)}
		}
		return batch, nil
	}
}

func TestLargeDirectory(t *testing.T) {
	path := filepath.Join(t.TempDir(), "spool")
	d := testSpoolAt(t, path)
	for _, n := range []int{70000, 1000000} {
		root, read := corpusListing(t, n)
		i := 0
		var before, after runtime.MemStats
		runtime.GC()
		runtime.ReadMemStats(&before)
		err := walkTree(root, walkOptions{dir: d, read: read}, func(p string, e fs.DirEntry, err error) error {
			if err != nil || p == root {
				return err
			}
			if i == 0 {
				runtime.GC()
				runtime.ReadMemStats(&after)
				runs, err := os.ReadDir(path)
				if err != nil {
					t.Fatal(err)
				}
				spilled := false
				for _, run := range runs {
					if strings.HasPrefix(run.Name(), ".breeze-run-") {
						info, err := run.Info()
						if err != nil {
							t.Fatal(err)
						}
						spilled = spilled || info.Size() > 0
					}
				}
				if !spilled {
					t.Errorf("%d entries: no nonempty spill run", n)
				}
			}
			if e.Name() != fmt.Sprintf("%08d", i) {
				t.Fatal(i, e.Name())
			}
			i++
			return nil
		}, nil)
		if err != nil || i != n || after.HeapInuse > before.HeapInuse+16<<20 {
			t.Fatal(err, i, before.HeapInuse, after.HeapInuse)
		}
	}
}

func TestPartialListing(t *testing.T) {
	root, read := corpusListing(t, 4)
	var calls []string
	err := walkTree(root, walkOptions{read: func(f *os.File, n int) ([]fs.DirEntry, error) { batch, _ := read(f, n); return batch, fs.ErrPermission }}, func(_ string, e fs.DirEntry, err error) error {
		if err != nil {
			calls = append(calls, err.Error())
		} else if e.IsDir() {
			calls = append(calls, "root")
		} else {
			calls = append(calls, e.Name())
		}
		return nil
	}, nil)
	if err != nil || !reflect.DeepEqual(calls, []string{"root", fs.ErrPermission.Error(), "00000000", "00000001", "00000002", "00000003"}) {
		t.Fatal(calls, err)
	}
}

func TestEmptyReadBatch(t *testing.T) {
	root, read := corpusListing(t, 1)
	first := true
	seen := 0
	err := walkTree(root, walkOptions{read: func(f *os.File, n int) ([]fs.DirEntry, error) {
		if first {
			first = false
			return nil, nil
		}
		return read(f, n)
	}}, func(_ string, _ fs.DirEntry, err error) error { seen++; return err }, nil)
	if seen != 2 || err != nil {
		t.Fatal(seen, err)
	}
}
