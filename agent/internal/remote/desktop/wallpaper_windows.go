//go:build windows

package desktop

import (
	"errors"
	"fmt"
	"log/slog"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const (
	spiGetDeskWallpaper = 0x0073
	spiSetDeskWallpaper = 0x0014
	spifUpdateINIFile   = 0x01
	spifSendChange      = 0x02
	maxWallpaperPath    = 260
)

// Suppress changes the wallpaper for the running session only: without
// SPIF_UPDATEINIFILE the user's profile keeps the original, so a reboot
// mid-session brings it back by itself (#13043). Restore persists, which also
// puts the original back in the profile for a record whose suppress (before
// #13043) persisted the black.
const (
	wallpaperSuppressFlags = spifSendChange
	wallpaperRestoreFlags  = spifUpdateINIFile | spifSendChange
)

// wallpaperCallError wraps a failed SystemParametersInfoW call. Failing for
// want of an interactive window station (session 0) is the process's fault,
// not the record's, so it is marked for crash recovery not to count.
func wallpaperCallError(op string, err error) error {
	if errors.Is(err, windows.ERROR_REQUIRES_INTERACTIVE_WINDOWSTATION) {
		return fmt.Errorf("%s: %w: %w", op, errWallpaperNoInteractiveDesktop, err)
	}
	return err
}

var (
	// Reuse user32 LazyDLL from input_windows.go (same package).
	procSystemParametersInfoW = user32.NewProc("SystemParametersInfoW")
)

type windowsWallpaperBackend struct{}

func newWallpaperBackend() wallpaperBackend {
	return &windowsWallpaperBackend{}
}

func (b *windowsWallpaperBackend) GetCurrent() (*WallpaperState, error) {
	buf := make([]uint16, maxWallpaperPath)
	ret, _, err := procSystemParametersInfoW.Call(
		spiGetDeskWallpaper,
		uintptr(maxWallpaperPath),
		uintptr(unsafe.Pointer(&buf[0])),
		0,
	)
	if ret == 0 {
		return nil, wallpaperCallError("read wallpaper", err)
	}
	return &WallpaperState{
		WallpaperPath: originalWallpaperPath(syscall.UTF16ToString(buf), profileWallpaperPath),
	}, nil
}

// profileWallpaperPath is the wallpaper the signed-in user's profile names,
// or "" when there is none or it cannot be read. It is read from
// HKEY_USERS\<SID> because the helper runs as SYSTEM.
func profileWallpaperPath() string {
	sid, ok := wallpaperRecordOwner()
	if !ok || sid == "" {
		return ""
	}
	k, err := registry.OpenKey(registry.USERS, sid+`\Control Panel\Desktop`, registry.QUERY_VALUE)
	if err != nil {
		slog.Warn("Cannot read the profile wallpaper", "error", err.Error())
		return ""
	}
	defer func() { _ = k.Close() }()
	path, _, err := k.GetStringValue("WallPaper")
	if err != nil {
		if !errors.Is(err, registry.ErrNotExist) {
			slog.Warn("Cannot read the profile wallpaper", "error", err.Error())
		}
		return ""
	}
	return vettedProfileWallpaper(sid, path)
}

func (b *windowsWallpaperBackend) SetSolidBlack() error {
	// Setting wallpaper to empty string removes the image, showing the
	// desktop solid color (which defaults to black on most configurations).
	empty := [1]uint16{0}
	ret, _, err := procSystemParametersInfoW.Call(
		spiSetDeskWallpaper,
		0,
		uintptr(unsafe.Pointer(&empty[0])),
		wallpaperSuppressFlags,
	)
	if ret == 0 {
		return wallpaperCallError("suppress wallpaper", err)
	}
	return nil
}

func (b *windowsWallpaperBackend) Restore(state *WallpaperState) error {
	if state.WallpaperPath == "" {
		return nil // was already empty
	}
	path, err := syscall.UTF16PtrFromString(state.WallpaperPath)
	if err != nil {
		return err
	}
	ret, _, sysErr := procSystemParametersInfoW.Call(
		spiSetDeskWallpaper,
		0,
		uintptr(unsafe.Pointer(path)),
		wallpaperRestoreFlags,
	)
	if ret == 0 {
		return wallpaperCallError("restore wallpaper", sysErr)
	}
	return nil
}
