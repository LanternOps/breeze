package literalpath

import (
	"os"

	"golang.org/x/sys/windows"
)

// openLiteral opens name for reading as os.Open does, a folder too, and gives
// the file the ordinary name for the errors of later reads.
func openLiteral(name, ordinary string) (*os.File, error) {
	p, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: ordinary, Err: err}
	}
	h, err := windows.CreateFile(p, windows.GENERIC_READ,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil,
		windows.OPEN_EXISTING, windows.FILE_ATTRIBUTE_NORMAL|windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: ordinary, Err: err}
	}
	return os.NewFile(uintptr(h), ordinary), nil
}
