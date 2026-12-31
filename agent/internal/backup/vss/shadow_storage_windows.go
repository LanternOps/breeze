//go:build windows

package vss

import (
	"context"
	"fmt"
	"time"

	"github.com/yusufpapurcu/wmi"
	"golang.org/x/sys/windows"

	"github.com/breeze-rmm/agent/internal/backup/hosttool"
	"github.com/breeze-rmm/agent/internal/procspawn"
)

// ReadShadowStorage asks WMI. It does not touch the session's COM thread, so it
// can run while the provider holds a shadow copy.
func (p *WindowsProvider) ReadShadowStorage(shadows map[string]string) (map[string]ShadowStorage, error) {
	client := &wmi.Client{NonePtrZero: true}
	var rows []shadowStorageRow
	if err := client.Query("SELECT Volume, DiffVolume, MaxSpace, UsedSpace FROM Win32_ShadowStorage", &rows); err != nil {
		return nil, fmt.Errorf("query Win32_ShadowStorage: %w", err)
	}
	var copies []shadowCopyRow
	err := client.Query("SELECT VolumeName, DeviceObject, InstallDate FROM Win32_ShadowCopy", &copies)
	if err != nil {
		copies, err = nil, fmt.Errorf("query Win32_ShadowCopy: %w", err)
	}
	return shadowStorageOf(shadows, rows, copies, volumeNames{id: volumeID, name: driveOfVolume, free: freeOnVolume}), err
}

// ShadowCopyLoss reads the System log with wevtutil.
func (p *WindowsProvider) ShadowCopyLoss(ctx context.Context, volume, root string, since time.Time) (ShadowLoss, error) {
	cmd := procspawn.CommandContext(ctx, hosttool.SystemTool("wevtutil.exe"), volsnapQuery(since)...)
	cmd.WaitDelay = time.Second
	events, err := cmd.Output()
	if err != nil {
		return ShadowLossUnknown, fmt.Errorf("wevtutil: %w", err)
	}
	return shadowLossOf(events, volume, root)
}

// volumeID is the id of the volume behind a drive: `\\?\Volume{…}\` for "C:".
func volumeID(drive string) (string, error) {
	root, err := windows.UTF16PtrFromString(drive + `\`)
	if err != nil {
		return "", err
	}
	var id [windows.MAX_PATH]uint16
	if err := windows.GetVolumeNameForVolumeMountPoint(root, &id[0], uint32(len(id))); err != nil {
		return "", err
	}
	return windows.UTF16ToString(id[:]), nil
}

// driveOfVolume is the drive letter of a volume, "" when it has none.
func driveOfVolume(id string) string {
	name, err := windows.UTF16PtrFromString(id)
	if err != nil {
		return ""
	}
	paths := make([]uint16, windows.MAX_LONG_PATH) // each ends in 0, the list in another
	var n uint32
	if err := windows.GetVolumePathNamesForVolumeName(name, &paths[0], uint32(len(paths)), &n); err != nil {
		return ""
	}
	for rest := paths; len(rest) > 0 && rest[0] != 0; {
		path := windows.UTF16ToString(rest)
		if len(path) == 3 && path[1:] == `:\` {
			return path[:2]
		}
		rest = rest[min(len(windows.StringToUTF16(path)), len(rest)):]
	}
	return ""
}

func freeOnVolume(id string) (int64, error) {
	root, err := windows.UTF16PtrFromString(id)
	if err != nil {
		return 0, err
	}
	var free uint64
	if err := windows.GetDiskFreeSpaceEx(root, nil, nil, &free); err != nil {
		return 0, err
	}
	return int64(free), nil
}
