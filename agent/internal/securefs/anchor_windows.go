//go:build windows

package securefs

import (
	"errors"
	"os"

	"golang.org/x/sys/windows"
)

func anchorDir(root *os.Root) (string, func(), error) {
	release, err := pinDir(root)
	if err != nil {
		return "", nil, err
	}
	return root.Name(), release, nil
}

// pinDir opens root's directory by name without FILE_SHARE_DELETE: a rename
// or delete needs DELETE access, which that share mode refuses while the pin
// is open. The pin is checked to be root's own directory, so a swap before
// it was taken is refused.
func pinDir(root *os.Root) (func(), error) {
	name, err := windows.UTF16PtrFromString(root.Name())
	if err != nil {
		return nil, err
	}
	handle, err := windows.CreateFile(name, windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil, windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, err
	}
	pin := os.NewFile(uintptr(handle), root.Name())
	got, err := pin.Stat()
	if err == nil {
		var want os.FileInfo
		if want, err = rootDirInfo(root); err == nil && !os.SameFile(want, got) {
			err = errors.New("directory pin does not hold the opened directory")
		}
	}
	if err != nil {
		return nil, errors.Join(err, pin.Close())
	}
	return func() { _ = pin.Close() }, nil
}
