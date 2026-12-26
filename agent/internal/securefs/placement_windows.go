//go:build windows

package securefs

import (
	"encoding/binary"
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
		handle, err := openRelativeComponent(parent, name, windows.FILE_READ_ATTRIBUTES,
			shareFile, windows.FILE_OPEN, windows.FILE_OPEN_REPARSE_POINT|windows.FILE_SYNCHRONOUS_IO_NONALERT, nil)
		if err != nil {
			return Item{}, err
		}
		defer func() { _ = windows.CloseHandle(handle) }()
		return itemOf(handle)()
	}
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
	tag, _ := readReparsePoint(handle)
	return tag == windows.IO_REPARSE_TAG_SYMLINK || tag == windows.IO_REPARSE_TAG_MOUNT_POINT
}
