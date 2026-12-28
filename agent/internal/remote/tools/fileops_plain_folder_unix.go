//go:build !windows

package tools

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
)

// openFolderNamed opens the folder path, by the "." in it. Opening anything but
// a folder is an error at once.
func openFolderNamed(path string) (*os.Root, error) { return os.OpenRoot(path + "/.") }

// openHeld opens the folder that root holds; its name is not looked up again.
func openHeld(root *os.Root, _ string) (*os.File, error) { return root.Open(".") }

// openForReading opens the file through its open folder, without waiting when
// it is a named pipe by now.
func (p *PlainFolder) openForReading() (*os.File, error) {
	return p.root.OpenFile(p.name, os.O_RDONLY|syscall.O_NONBLOCK, 0)
}

// administratorUID owns the system, and systemTop is its top folder. A test may
// name others.
var (
	administratorUID uint32
	systemTop        = "/"
)

// administratorLink returns where the link name in parent leads when it is one
// of the system's own: directly in the top folder, which belongs to root and
// which nobody else may write to, and owned by root itself. /home, which leads
// to /var/home on some systems, is one. It returns nothing for any other link,
// and for a target that goes up, because what is above a folder depends on
// where that folder really is.
func administratorLink(parent *os.Root, name, path string, link os.FileInfo) string {
	if filepath.Dir(path) != systemTop || link.Mode()&os.ModeSymlink == 0 || !ownedByAdministrator(link) {
		return ""
	}
	top, err := parent.Stat(".")
	if err != nil || !ownedByAdministrator(top) || top.Mode().Perm()&0o022 != 0 {
		return ""
	}
	target, err := parent.Readlink(name)
	if err != nil || slices.Contains(strings.Split(target, "/"), "..") {
		return ""
	}
	return target
}

func ownedByAdministrator(info os.FileInfo) bool {
	st, ok := info.Sys().(*syscall.Stat_t)
	return ok && st.Uid == administratorUID
}
