//go:build darwin

package securefs

import (
	"errors"
	"fmt"
	"os"
	"syscall"
)

func anchorDir(root *os.Root) (string, func(), error) {
	// Holding the directory open keeps its inode from being reused while
	// the anchor names it.
	dir, err := root.Open(".")
	if err != nil {
		return "", nil, err
	}
	info, err := dir.Stat()
	if err != nil {
		return "", nil, errors.Join(err, dir.Close())
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return "", nil, errors.Join(errors.New("directory identity unavailable"), dir.Close())
	}
	path := fmt.Sprintf("/.vol/%d/%d", st.Dev, st.Ino)
	if err := sameDirAsRoot(root, path); err != nil {
		return "", nil, errors.Join(err, dir.Close())
	}
	return path, func() { _ = dir.Close() }, nil
}

func pinDir(*os.Root) (func(), error) { return func() {}, nil }
