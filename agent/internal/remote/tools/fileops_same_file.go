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
	// filepath.EvalSymlinks would stop at a junction on Windows.
	resolved, ok := resolveForContainment(existing)
	if !ok {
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

// refuseReplacingParent refuses a target that exists and is the folder the
// source lies in. Replacing it means writing over the source while it is read.
func refuseReplacingParent(source, target string) error {
	info, err := os.Stat(target)
	if err != nil || !info.IsDir() || !isInFolder(info, filepath.Dir(source)) {
		return nil
	}
	return errorCodef(wire.ErrCodeCopyIntoSelf, "the source lies in the destination it would replace, nothing was changed: %s -> %s", source, target)
}

// checkCopyTarget looks at everything the target of a folder copy already has
// under the names that will be written, before anything is written. A link
// there can lead back into the source, or to a folder around it: the copy would
// then change what it still has to read, or go on into its own output. And a
// name can be the short name of another file.
//
// What the target does not have yet is made by the copy and leads nowhere else,
// so the parts of the source that are new to the target are not walked.
func checkCopyTarget(src string, source os.FileInfo, dst string) error {
	return filepath.Walk(src, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return nil // The copy itself meets this again, and reports it.
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return fmt.Errorf("compute relative path: %w", err)
		}
		target := filepath.Join(dst, rel)
		entry, err := os.Lstat(target)
		if err != nil {
			if info.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if err := refuseShortName(target); err != nil {
			return err
		}
		if info.IsDir() {
			if isInFolder(source, target) {
				return errorCodef(wire.ErrCodeCopyIntoSelf, "a folder in the destination leads into the source, nothing was copied: %s", target)
			}
			return refuseReplacingParent(src, target)
		}
		if !entry.Mode().IsRegular() && isInFolder(source, target) {
			return errorCodef(wire.ErrCodeCopyIntoSelf, "a link in the destination leads into the source, nothing was copied: %s", target)
		}
		return nil
	})
}
