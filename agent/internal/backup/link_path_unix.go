//go:build !windows

package backup

import (
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

// linkPathReader finds the PathUsers of links. The folders on the way repeat
// from link to link, so it keeps those of the last path. It looks at all of
// them again when it comes to another folder, and at the folder itself for
// every link. The zero value is ready. It is not for concurrent use.
type linkPathReader struct{ folders []folderOnPath }

// folderOnPath is one name of a path and everything learned up to there.
type folderOnPath struct {
	name string // as the path spells it, "" for the root folder
	real string // the folder it leads to, without links
	id   folderID
	PathUsers
}

// folderID tells one folder, with one owner and mode, from another.
type folderID struct {
	dev, ino uint64
	uid      uint32
	mode     fs.FileMode
}

func idOfFolder(info os.FileInfo) (folderID, bool) {
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !info.IsDir() {
		return folderID{}, false
	}
	return folderID{uint64(st.Dev), st.Ino, st.Uid, info.Mode()}, true
}

// users returns who can exchange the way to the link at path. link is what
// stands there, and target where it leads.
func (r *linkPathReader) users(path string, link os.FileInfo, target string) *PathUsers {
	for range 2 { // Again from the root if a folder is not the one it was.
		if last := r.look(path, link, target); last != nil {
			return &PathUsers{UIDs: last.UIDs, Unknown: last.Unknown}
		}
		r.folders = nil
	}
	return &PathUsers{Unknown: true}
}

// look returns nil if the way could not be read, or if a folder on it was
// exchanged since it was looked at.
func (r *linkPathReader) look(path string, link os.FileInfo, target string) *folderOnPath {
	dir := filepath.Dir(path)
	if !filepath.IsAbs(dir) {
		return nil
	}
	names, known := strings.Split(strings.TrimSuffix(dir, "/"), "/"), 0 // The first is "".
	for known < min(len(names), len(r.folders)) && names[known] == r.folders[known].name {
		known++
	}
	r.folders = r.folders[:known]
	for _, name := range names[known:] {
		if !r.add(name) {
			return nil
		}
	}
	if known < len(names) { // One could have been exchanged while the next was looked at.
		for i := range r.folders {
			if info, err := os.Lstat(r.folders[i].real); err != nil || !r.folders[i].is(info) {
				return nil
			}
		}
	}
	// The folder itself says whether it holds the link.
	folder, err := openWalkDir(dir)
	if err != nil {
		return nil
	}
	defer func() { _ = folder.Close() }() // Read-only.
	var here unix.Stat_t
	if err := unix.Fstatat(int(folder.Fd()), filepath.Base(path), &here, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		return nil
	}
	st, ok := link.Sys().(*syscall.Stat_t)
	if !ok || here.Ino != st.Ino || uint64(here.Dev) != uint64(st.Dev) {
		return nil
	}
	// The target was read by path too, perhaps from another link of that name.
	leads := make([]byte, len(target)+1)
	if n, err := unix.Readlinkat(int(folder.Fd()), filepath.Base(path), leads); err != nil || string(leads[:n]) != target {
		return nil
	}
	last := &r.folders[len(r.folders)-1]
	if info, err := folder.Stat(); err != nil || !last.is(info) {
		return nil
	}
	return last
}

// is reports whether info is of the folder that was looked at, with the same
// owner and mode.
func (f *folderOnPath) is(info os.FileInfo) bool {
	id, ok := idOfFolder(info)
	return ok && id == f.id
}

// add looks at the next name of the path, and through every link there.
func (r *linkPathReader) add(name string) bool {
	next := folderOnPath{name: name, real: "/", PathUsers: PathUsers{UIDs: []int{}}}
	if n := len(r.folders); n > 0 {
		next.real, next.PathUsers = r.folders[n-1].real, r.folders[n-1].PathUsers
	}
	names := []string{name}
	var seen os.FileInfo
	for links := 0; len(names) > 0; {
		name, names = names[0], names[1:]
		if name == ".." {
			next.real, seen = filepath.Dir(next.real), nil // Its owner was on the way here.
			continue
		}
		at := filepath.Join(next.real, name) // Also for "" and ".".
		info, err := os.Lstat(at)
		if err != nil {
			return false
		}
		owner := fileOwner(info)
		if owner == nil {
			return false
		}
		if info.Mode()&os.ModeSymlink == 0 {
			if !info.IsDir() {
				return false
			}
			next.real, seen = at, info
			next.met(owner.UID, info.Mode()&0o002 != 0 && info.Mode()&os.ModeSticky == 0 || othersOnList(at, info))
			continue
		}
		next.met(owner.UID, false)
		target, err := os.Readlink(at)
		if links++; err != nil || links > 40 { // As the system does.
			return false
		}
		if filepath.IsAbs(target) {
			next.real = "/"
		}
		names = append(strings.Split(target, "/"), names...)
	}
	if seen == nil {
		var err error
		if seen, err = os.Lstat(next.real); err != nil {
			return false
		}
	}
	var ok bool
	next.id, ok = idOfFolder(seen)
	r.folders = append(r.folders, next)
	return ok
}

// othersOnList reports whether the access list of a folder can let others than
// its owner write there. The mode then has the most that the list gives to
// anybody named in it as the permission of the group.
func othersOnList(folder string, info os.FileInfo) bool {
	if info.Mode()&0o020 == 0 {
		return false
	}
	_, err := unix.Lgetxattr(folder, "system.posix_acl_access", nil) // Only Linux has it.
	return err == nil
}

// met takes note of what stands on the way.
func (f *folderOnPath) met(uid int, everybody bool) {
	if f.Unknown || everybody {
		f.PathUsers = PathUsers{Unknown: true}
		return
	}
	if i, known := slices.BinarySearch(f.UIDs, uid); uid != 0 && !known {
		f.UIDs = slices.Insert(slices.Clone(f.UIDs), i, uid)
	}
}
