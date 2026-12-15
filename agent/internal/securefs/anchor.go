package securefs

import (
	"errors"
	"os"
)

// AnchorDir returns a pathname for root's directory that is resolved through
// the open handle rather than through the directory's name, for code that can
// only be given a path (a storage provider's Download, say). Renaming the
// directory, or planting a link at its old name, cannot redirect a path built
// on the anchor. release closes what the anchor holds; the anchor is invalid
// after release or after root is closed.
//
//   - Linux: /proc/self/fd/<fd> of a handle to the directory.
//   - macOS: /.vol/<device>/<inode>, which the kernel resolves by identity.
//   - Windows: root's own name, with the directory held open without
//     FILE_SHARE_DELETE so it cannot be renamed or deleted until release.
//     Its ancestors are not held.
//
// The anchor is checked to resolve to root's directory before it is returned.
func AnchorDir(root *os.Root) (path string, release func(), err error) {
	if root == nil {
		return "", nil, errors.New("directory root is required")
	}
	return anchorDir(root)
}

// PinDir holds root's directory so it cannot be renamed or deleted until
// release, where the platform supports that (Windows: a handle without
// FILE_SHARE_DELETE). Elsewhere it holds nothing: there a rename cannot be
// refused, and callers reach the directory through root instead.
func PinDir(root *os.Root) (release func(), err error) {
	if root == nil {
		return nil, errors.New("directory root is required")
	}
	return pinDir(root)
}

// rootDirInfo describes root's directory from a handle, so its file
// identity is read from the handle on every platform.
func rootDirInfo(root *os.Root) (os.FileInfo, error) {
	dir, err := root.Open(".")
	if err != nil {
		return nil, err
	}
	info, err := dir.Stat()
	return info, errors.Join(err, dir.Close())
}

// sameDirAsRoot reports whether path currently resolves to root's directory.
func sameDirAsRoot(root *os.Root, path string) error {
	want, err := rootDirInfo(root)
	if err != nil {
		return err
	}
	got, err := os.Stat(path)
	if err != nil {
		return err
	}
	if !os.SameFile(want, got) {
		return errors.New("directory anchor does not resolve to the opened directory")
	}
	return nil
}
