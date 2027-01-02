package backup

import (
	"cmp"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/literalpath"
)

const directoryLimit = 65536

type walkOptions struct {
	dir   *extsort.Dir // nil keeps H1's live path entirely in memory
	limit int
	read  func(*os.File, int) ([]fs.DirEntry, error)
}

// walkTree follows filepath.WalkDir's callback and skip rules. leave runs
// after the last child, including for a pruned directory.
func walkTree(root string, o walkOptions, visit fs.WalkDirFunc, leave func(string) error) error {
	info, err := literalpath.Lstat(root)
	if err != nil {
		err = visit(root, nil, err)
	} else {
		err = o.walk(root, fs.FileInfoToDirEntry(info), visit, leave)
	}
	if err == fs.SkipDir || err == fs.SkipAll {
		return nil
	}
	return err
}

func (o walkOptions) walk(path string, e fs.DirEntry, visit fs.WalkDirFunc, leave func(string) error) error {
	err := visit(path, e, nil)
	if !e.IsDir() {
		return err
	}
	if err == nil {
		err = o.children(path, func(err error) error { return visit(path, e, err) }, func(child fs.DirEntry) error {
			return o.walk(filepath.Join(path, child.Name()), child, visit, leave)
		})
	}
	if err != nil && err != fs.SkipDir {
		return err
	}
	if leave != nil {
		return leave(path)
	}
	return nil
}

// Only a directory read failure goes to report. A damaged or unwritable
// spool is fatal even when callers accept partial filesystem listings.
func (o walkOptions) children(path string, report func(error) error, visit func(fs.DirEntry) error) (err error) {
	f, err := openWalkDir(path)
	if err != nil {
		return report(err)
	}
	if o.read == nil {
		o.read = (*os.File).ReadDir
	}
	if o.limit == 0 {
		o.limit = directoryLimit
	}
	var entries []fs.DirEntry
	var runs *extsort.Sorter
	defer func() {
		if runs != nil {
			if closeErr := runs.Close(); closeErr != nil {
				err = errors.Join(err, closeErr)
			}
		}
	}()
	spill := func(e fs.DirEntry) error {
		b, err := encodeDirEntry(e)
		if err != nil {
			return err
		}
		return runs.Add(b)
	}
	readErr, fatal := func() (error, error) {
		defer func() { _ = f.Close() }() // read-only, as in os.ReadDir
		for {
			batch, readErr := o.read(f, 512)
			for _, e := range batch {
				if runs == nil && o.dir != nil && len(entries) >= o.limit {
					runs = o.dir.New(2<<20, walkLess)
					for _, old := range entries {
						if err := spill(old); err != nil {
							return nil, err
						}
					}
					entries = nil
				}
				if runs != nil {
					if err := spill(e); err != nil {
						return nil, err
					}
				} else {
					entries = append(entries, e)
				}
			}
			// A batch of vanished entries can yield (empty, nil).
			if readErr == io.EOF {
				return nil, nil
			}
			if readErr != nil {
				return readErr, nil
			}
		}
	}()
	if fatal != nil {
		return fatal
	}
	if readErr != nil {
		if err := report(readErr); err != nil {
			return err
		}
	}
	if runs != nil {
		if err := runs.Flush(); err != nil {
			return err
		}
		return runs.Drain(func(b []byte) error {
			e, err := decodeDirEntry(path, b)
			if err != nil {
				return err
			}
			return visit(e)
		})
	}
	slices.SortFunc(entries, func(a, b fs.DirEntry) int { return cmp.Compare(a.Name(), b.Name()) })
	for _, entry := range entries {
		if err := visit(entry); err != nil {
			return err
		}
	}
	return nil
}

func dirHeader(e fs.DirEntry) []byte {
	return append(walkOrder.AppendUint32(nil, uint32(len(e.Name()))), e.Name()...)
}
