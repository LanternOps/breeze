package tools

import (
	"fmt"
	"os"
	"path/filepath"

	"github.com/breeze-rmm/agent/internal/wire"
)

// refuseSameFile returns an error when both handles are open on one file. It
// asks the handles, not the names: a file has as many names as it has hard
// links, symbolic links and, on some file systems, spellings.
func refuseSameFile(source, destination *os.File, displayPath string) error {
	src, err := source.Stat()
	if err != nil {
		return fmt.Errorf("stat source: %w", err)
	}
	dst, err := destination.Stat()
	if err != nil {
		return fmt.Errorf("stat destination: %w", err)
	}
	if os.SameFile(src, dst) {
		return errorCodef(wire.ErrCodeCopyIntoSelf, "source and destination are the same file, nothing was copied: %s", displayPath)
	}
	return nil
}

// movesOntoItself reports whether moving oldPath to newPath would move nothing
// (the same entry, or two hard links to one file, which rename(2) leaves both
// in place) or put a symbolic link in the place of the file it points to.
//
// Changing only the spelling of a name, such as its case, is a real rename: the
// two paths reach one file, but the folder does not list the new spelling yet.
func movesOntoItself(oldPath, newPath string) bool {
	dst, err := os.Lstat(newPath)
	if err != nil {
		return false
	}
	src, err := os.Lstat(oldPath)
	if err != nil {
		return false
	}
	if !os.SameFile(src, dst) {
		if src.Mode()&os.ModeSymlink == 0 {
			return false
		}
		target, err := os.Stat(oldPath)
		return err == nil && os.SameFile(target, dst)
	}
	entries, err := os.ReadDir(filepath.Dir(newPath))
	if err != nil {
		return true
	}
	for _, entry := range entries {
		if entry.Name() == filepath.Base(newPath) {
			return true
		}
	}
	return false
}

// isInFolder reports whether path is folder or lies in it, whatever the two are
// called: a folder can be reached under another case, through a link or through
// a junction. Parts of path that do not exist yet are passed over, so this can
// be asked before anything is created.
func isInFolder(folder os.FileInfo, path string) bool {
	existing, isIt := nearestExisting(folder, path)
	if isIt {
		return true
	}
	// The parents of the place a link leads to are not the parents of the link.
	resolved, err := filepath.EvalSymlinks(existing)
	if err != nil {
		return false
	}
	for {
		if info, err := os.Stat(resolved); err == nil && os.SameFile(folder, info) {
			return true
		}
		parent := filepath.Dir(resolved)
		if parent == resolved {
			return false
		}
		resolved = parent
	}
}

// nearestExisting goes from path to the root and returns the first part of it
// that exists. The second result is true when any part on the way is folder.
func nearestExisting(folder os.FileInfo, path string) (string, bool) {
	existing := ""
	for {
		if info, err := os.Stat(path); err == nil {
			if os.SameFile(folder, info) {
				return path, true
			}
			if existing == "" {
				existing = path
			}
		}
		parent := filepath.Dir(path)
		if parent == path {
			break
		}
		path = parent
	}
	if existing == "" {
		existing = path
	}
	return existing, false
}
