//go:build !windows

package bmr

import (
	"os"
	"syscall"
)

// pathOwner returns the owner of the file or folder that path leads to, and
// others who can create something in it. A var for tests.
var pathOwner = func(path string) (owner string, others []string, err error) {
	info, err := os.Stat(path)
	if err != nil {
		return "", nil, err
	}
	owner = unknownOwner
	if st, ok := info.Sys().(*syscall.Stat_t); ok {
		owner = recordedOwner(&manifestFileOwner{UID: int(st.Uid)})
	}
	if info.Mode().Perm()&0o022 != 0 {
		others = []string{unknownOwner}
	}
	return owner, others, nil
}
