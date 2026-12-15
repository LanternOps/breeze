//go:build linux

package securefs

import (
	"errors"
	"os"
	"strconv"
)

func anchorDir(root *os.Root) (string, func(), error) {
	dir, err := root.Open(".")
	if err != nil {
		return "", nil, err
	}
	path := "/proc/self/fd/" + strconv.FormatUint(uint64(dir.Fd()), 10)
	if err := sameDirAsRoot(root, path); err != nil {
		return "", nil, errors.Join(err, dir.Close())
	}
	return path, func() { _ = dir.Close() }, nil
}

func pinDir(*os.Root) (func(), error) { return func() {}, nil }
