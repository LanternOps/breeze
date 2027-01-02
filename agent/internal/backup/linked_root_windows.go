//go:build windows

package backup

import (
	"path/filepath"
	"strings"

	"github.com/breeze-rmm/agent/internal/backup/literalpath"

	"golang.org/x/sys/windows"
)

// folderBehind returns the folder that the link at path leads to, by a path
// without links and with the long names. filepath.EvalSymlinks does not go
// through junctions.
func folderBehind(path string) (string, error) {
	name, err := windows.UTF16PtrFromString(literalpath.For(path))
	if err != nil {
		return "", err
	}
	h, err := windows.CreateFile(name, 0, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil,
		windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return "", err
	}
	defer func() { _ = windows.CloseHandle(h) }()
	for buf := make([]uint16, 512); ; {
		n, err := windows.GetFinalPathNameByHandle(h, &buf[0], uint32(len(buf)), 0)
		if err != nil {
			return "", err
		}
		if int(n) < len(buf) {
			place := windows.UTF16ToString(buf[:n])
			if share, ok := strings.CutPrefix(place, `\\?\UNC\`); ok {
				return filepath.Clean(`\\` + share), nil
			}
			// The root of a volume without a letter ends in a separator.
			return filepath.Clean(strings.TrimPrefix(place, `\\?\`)), nil
		}
		buf = make([]uint16, n+1)
	}
}
