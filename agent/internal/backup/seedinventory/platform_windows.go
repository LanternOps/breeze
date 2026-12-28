package seedinventory

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var queryVolume = windows.NewLazySystemDLL("ntdll.dll").NewProc("NtQueryVolumeInformationFile")

func available(dir *os.File) (uint64, uint64, error) {
	const fileFsFullSizeInformation = 7
	var info struct {
		Total, CallerAvailable, ActualAvailable int64
		SectorsPerUnit, BytesPerSector          uint32
	}
	var iosb windows.IO_STATUS_BLOCK
	status, _, _ := queryVolume.Call(dir.Fd(), uintptr(unsafe.Pointer(&iosb)), uintptr(unsafe.Pointer(&info)), unsafe.Sizeof(info), fileFsFullSizeInformation)
	runtime.KeepAlive(dir)
	if status != 0 {
		return 0, 0, windows.NTStatus(status)
	}
	unit := uint64(info.SectorsPerUnit) * uint64(info.BytesPerSector)
	return uint64(info.CallerAvailable) * unit, uint64(info.Total) * unit, nil
}

func isFull(err error) bool {
	return errors.Is(err, windows.ERROR_DISK_FULL) || errors.Is(err, windows.ERROR_HANDLE_DISK_FULL)
}

func reparse(fi os.FileInfo) bool {
	return fi.Sys().(*syscall.Win32FileAttributeData).FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0
}

func identity(path string, _ os.FileInfo) (volume uint64, id [16]byte, err error) {
	defer func() {
		if errors.Is(err, windows.ERROR_SHARING_VIOLATION) || errors.Is(err, windows.ERROR_ACCESS_DENIED) {
			volume, id, err = 0, [16]byte{}, nil
		}
	}()
	p, err := windows.UTF16PtrFromString(extendedPath(path))
	if err != nil {
		return 0, id, err
	}
	h, err := windows.CreateFile(p, 0, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return 0, id, err
	}
	defer windows.CloseHandle(h)
	return handleIdentity(h)
}

func handleIdentity(h windows.Handle) (volume uint64, id [16]byte, err error) {
	var full struct {
		Volume uint64
		ID     [16]byte
	}
	if err = windows.GetFileInformationByHandleEx(h, windows.FileIdInfo, (*byte)(unsafe.Pointer(&full)), uint32(unsafe.Sizeof(full))); err == nil {
		return full.Volume, full.ID, nil
	}
	if !errors.Is(err, windows.ERROR_INVALID_PARAMETER) && !errors.Is(err, windows.ERROR_NOT_SUPPORTED) && !errors.Is(err, windows.ERROR_INVALID_FUNCTION) && !errors.Is(err, windows.ERROR_CALL_NOT_IMPLEMENTED) {
		return 0, id, err
	}
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &info); err != nil {
		return 0, id, err
	}
	order.PutUint64(id[:], uint64(info.FileIndexHigh)<<32|uint64(info.FileIndexLow))
	return uint64(info.VolumeSerialNumber), id, nil
}

// Use the listing handle as the NT root. OBJ_DONT_REPARSE refuses
// intermediate junctions, FILE_OPEN_REPARSE_POINT opens the leaf itself.
func openRelativeDirectory(parent *os.File, rel string, access uint32) (*os.File, error) {
	name, err := windows.NewNTUnicodeString(rel)
	if err != nil {
		return nil, err
	}
	defer runtime.KeepAlive(parent)
	oa := windows.OBJECT_ATTRIBUTES{RootDirectory: windows.Handle(parent.Fd()), ObjectName: name, Attributes: windows.OBJ_DONT_REPARSE}
	oa.Length = uint32(unsafe.Sizeof(oa))
	var h windows.Handle
	var status windows.IO_STATUS_BLOCK
	err = windows.NtCreateFile(&h, access|windows.SYNCHRONIZE, &oa, &status, nil, windows.FILE_ATTRIBUTE_NORMAL,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, windows.FILE_OPEN,
		windows.FILE_DIRECTORY_FILE|windows.FILE_OPEN_REPARSE_POINT|windows.FILE_SYNCHRONOUS_IO_NONALERT, 0, 0)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(h), filepath.Join(parent.Name(), rel)), nil
}

func openRootDirectory(root string, access uint32) (*os.File, error) {
	p, err := windows.UTF16PtrFromString(extendedPath(root))
	if err != nil {
		return nil, err
	}
	h, err := windows.CreateFile(p, access, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(h), root), nil
}

func directoryTag(f *os.File, fi os.FileInfo) (uint32, error) {
	if !reparse(fi) {
		return 0, nil
	}
	defer runtime.KeepAlive(f)
	var info struct{ Attributes, Tag uint32 }
	err := windows.GetFileInformationByHandleEx(windows.Handle(f.Fd()), windows.FileAttributeTagInfo, (*byte)(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info)))
	return info.Tag, err
}

func observedDirectory(parent *os.File, path string, _ os.FileInfo) (directoryID, error) {
	var f *os.File
	var err error
	if parent == nil {
		f, err = openRootDirectory(path, windows.FILE_READ_ATTRIBUTES)
	} else {
		f, err = openRelativeDirectory(parent, filepath.Base(path), windows.FILE_READ_ATTRIBUTES)
	}
	if err != nil {
		return directoryID{}, err
	}
	defer f.Close()
	return verifiedDirectoryID(f)
}

func openedDirectoryID(f *os.File, _ os.FileInfo) (directoryID, error) {
	defer runtime.KeepAlive(f)
	volume, file, err := handleIdentity(windows.Handle(f.Fd()))
	return directoryID{volume, file}, err
}

func openDirectory(root, rel string) (*os.File, error) {
	const access = windows.FILE_READ_ATTRIBUTES | windows.FILE_LIST_DIRECTORY
	base, err := openRootDirectory(root, access)
	if err != nil || rel == "" {
		return base, err
	}
	// Open one component at a time so cloud directories can be ancestors
	// without allowing NT to resolve any intermediate name surrogate.
	for part := range strings.SplitSeq(rel, string(filepath.Separator)) {
		if _, err := verifiedDirectoryID(base); err != nil {
			_ = base.Close()
			return nil, err
		}
		next, err := openRelativeDirectory(base, part, access)
		_ = base.Close()
		if err != nil {
			return nil, err
		}
		base = next
	}
	return base, nil
}

// Windows ReadDir supplies metadata directly from the directory handle.
func verifyEntry(*os.File, string, os.FileInfo) error { return nil }
