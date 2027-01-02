//go:build windows

package backup

import (
	"encoding/binary"
	"io/fs"
	"os"
	"syscall"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/literalpath"
)

// Keep the listing data even if the NTFS file record has since changed.
type listedInfo struct {
	name string
	data listingData
}
type listingData struct {
	Attributes     syscall.Win32FileAttributeData
	Size, Modified int64
	Mode           fs.FileMode
}

func (e listedInfo) Name() string { return e.name }

func (e listedInfo) Mode() fs.FileMode { return e.data.Mode }

func (e listedInfo) IsDir() bool { return e.Mode().IsDir() }

func (e listedInfo) Size() int64 { return e.data.Size }

func (e listedInfo) ModTime() time.Time { return time.Unix(0, e.data.Modified) }

func (e listedInfo) Sys() any { return &e.data.Attributes }

func encodeDirEntry(e fs.DirEntry) ([]byte, error) {
	info, err := e.Info()
	if err != nil {
		return nil, err
	}
	attrs, ok := info.Sys().(*syscall.Win32FileAttributeData)
	if !ok {
		return nil, errInvalidWalkRecord
	}
	return binary.Append(dirHeader(e), walkOrder, listingData{*attrs, info.Size(), info.ModTime().UnixNano(), info.Mode()})
}

func decodeDirEntry(_ string, b []byte) (fs.DirEntry, error) {
	name := walkKey(b)
	if len(name) == 0 {
		return nil, errInvalidWalkRecord
	}
	fi := listedInfo{name: string(name)}
	n, err := binary.Decode(b[4+len(name):], walkOrder, &fi.data)
	if err != nil || n != len(b)-4-len(name) {
		return nil, errInvalidWalkRecord
	}
	return fs.FileInfoToDirEntry(fi), nil
}

func openWalkDir(path string) (*os.File, error) { return literalpath.Open(path) }
