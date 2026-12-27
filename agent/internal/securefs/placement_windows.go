//go:build windows

package securefs

import (
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/windows"
)

func inspect(base, relative string) (Item, error) {
	parent := base
	if dir := filepath.Dir(relative); dir != "." {
		parent = filepath.Join(base, dir)
	}
	chain, err := openVerifiedDir(parent, false, nil, 0)
	if err != nil {
		return Item{}, err
	}
	defer chain.close()
	return itemAt(chain.leaf(), filepath.Base(relative))()
}

func itemAt(parent windows.Handle, name string) func() (Item, error) {
	return func() (Item, error) {
		handle, err := openForAttributes(parent, name)
		if errors.Is(err, windows.STATUS_ACCESS_DENIED) {
			return Item{}, nil
		}
		if err != nil {
			return Item{}, err
		}
		defer func() { _ = windows.CloseHandle(handle) }()
		return itemOf(handle)()
	}
}

// openForAttributes opens an item with the one right that its folder gives to
// whoever may list it, so the item's own access list cannot refuse.
// openRelativeComponent also asks for SYNCHRONIZE, which only the item gives.
func openForAttributes(parent windows.Handle, name string) (windows.Handle, error) {
	if err := validWindowsComponent(name); err != nil {
		return windows.InvalidHandle, err
	}
	objectName, err := windows.NewNTUnicodeString(name)
	if err != nil {
		return windows.InvalidHandle, err
	}
	oa := &windows.OBJECT_ATTRIBUTES{RootDirectory: parent, ObjectName: objectName, Attributes: windows.OBJ_CASE_INSENSITIVE}
	oa.Length = uint32(unsafe.Sizeof(*oa))
	var handle windows.Handle
	var iosb windows.IO_STATUS_BLOCK
	if err := windows.NtCreateFile(&handle, windows.FILE_READ_ATTRIBUTES, oa, &iosb, nil, 0,
		shareFile, windows.FILE_OPEN, windows.FILE_OPEN_REPARSE_POINT|windows.FILE_OPEN_FOR_BACKUP_INTENT, 0, 0); err != nil {
		return windows.InvalidHandle, reportAbsence(err)
	}
	return handle, nil
}

// fileAttributeTagInfo mirrors FILE_ATTRIBUTE_TAG_INFO.
type fileAttributeTagInfo struct {
	FileAttributes uint32
	ReparseTag     uint32
}

// fileIDInfo mirrors FILE_ID_INFO.
type fileIDInfo struct {
	Volume uint64
	Index  [16]byte
}

func itemOf(handle windows.Handle) func() (Item, error) {
	return func() (Item, error) {
		var info windows.ByHandleFileInformation
		if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
			return Item{}, err
		}
		item := Item{Kind: ItemFile, Size: int64(info.FileSizeHigh)<<32 | int64(info.FileSizeLow), ModTime: info.LastWriteTime.Nanoseconds()}
		switch {
		case info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 && isLinkTag(handle):
			item.Kind = ItemLink
		case info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0:
			item.Kind = ItemDir
		}
		// The 64-bit index is not unique on ReFS. A file system that has no
		// 128-bit one refuses the call.
		var id fileIDInfo
		if err := windows.GetFileInformationByHandleEx(handle, windows.FileIdInfo, (*byte)(unsafe.Pointer(&id)), uint32(unsafe.Sizeof(id))); err == nil {
			item.ID = FileID(id)
		} else {
			item.ID.Volume = uint64(info.VolumeSerialNumber)
			binary.LittleEndian.PutUint32(item.ID.Index[:], info.FileIndexLow)
			binary.LittleEndian.PutUint32(item.ID.Index[4:], info.FileIndexHigh)
		}
		return item, nil
	}
}

func isLinkTag(handle windows.Handle) bool {
	var info fileAttributeTagInfo
	if err := windows.GetFileInformationByHandleEx(handle, windows.FileAttributeTagInfo, (*byte)(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info))); err != nil {
		return false
	}
	return info.ReparseTag == windows.IO_REPARSE_TAG_SYMLINK || info.ReparseTag == windows.IO_REPARSE_TAG_MOUNT_POINT
}

func openFolder(base, relative string) (*os.File, error) {
	chain, err := openVerifiedDir(filepath.Join(base, relative), false, nil, 0)
	if err != nil {
		return nil, err
	}
	folder := os.NewFile(uintptr(chain.leaf()), relative)
	chain.handles = chain.handles[:len(chain.handles)-1] // folder closes it
	chain.close()
	return folder, nil
}
