// Package volinfo answers which volume holds a path, how much of it is free,
// how big it is, and whether it is the system volume. The path need not exist
// yet (a staging or output directory about to be created): every answer is for
// its nearest existing ancestor, never the drive root, so a volume mounted as a
// folder is measured as itself.
package volinfo

import (
	"fmt"
	"os"
	"path/filepath"
)

// Info is one free-space read of the volume holding a path.
type Info struct {
	Root  string // the volume's root, as VolumeRoot returns it
	Free  int64  // bytes free to the caller
	Total int64  // the volume's size in bytes
}

// NearestExistingDir walks dir upward until it names an existing directory.
// A component that exists as a regular file is skipped like a missing one.
func NearestExistingDir(dir string) (string, error) {
	for d := dir; ; d = filepath.Dir(d) {
		if fi, err := os.Stat(d); err == nil && fi.IsDir() {
			return d, nil
		}
		if filepath.Dir(d) == d {
			return "", fmt.Errorf("no existing directory above %s", dir)
		}
	}
}

// Space reads free and total bytes for the volume holding dir.
func Space(dir string) (Info, error) {
	existing, err := NearestExistingDir(dir)
	if err != nil {
		return Info{}, err
	}
	root, err := VolumeRoot(existing)
	if err != nil {
		return Info{}, err
	}
	free, total, err := usage(existing)
	if err != nil {
		return Info{}, err
	}
	return Info{Root: root, Free: free, Total: total}, nil
}
