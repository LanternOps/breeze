//go:build !windows

package backup

import (
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
)

type lazyEntry struct {
	parent, name string
	kind         fs.FileMode
}

func (e lazyEntry) Name() string { return e.name }

func (e lazyEntry) Type() fs.FileMode { return e.kind }

func (e lazyEntry) IsDir() bool { return e.kind.IsDir() }

func (e lazyEntry) Info() (fs.FileInfo, error) { return os.Lstat(filepath.Join(e.parent, e.name)) }

func encodeDirEntry(e fs.DirEntry) ([]byte, error) {
	return walkOrder.AppendUint32(dirHeader(e), uint32(e.Type())), nil
}

func decodeDirEntry(parent string, b []byte) (fs.DirEntry, error) {
	name := walkKey(b)
	if len(name) == 0 || len(b) != 8+len(name) {
		return nil, errInvalidWalkRecord
	}
	return lazyEntry{parent, string(name), fs.FileMode(walkOrder.Uint32(b[4+len(name):]))}, nil
}

// Match os.ReadDir, including refusal of a directory replaced by a FIFO.
func openWalkDir(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_DIRECTORY, 0)
}
