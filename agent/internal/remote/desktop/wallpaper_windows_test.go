//go:build windows

package desktop

import (
	"errors"
	"testing"

	"golang.org/x/sys/windows"
)

// #13043: suppressing must not persist the black to the user's profile, or a
// reboot mid-session leaves it black for good; restoring must persist.
func TestWallpaperFlags_SuppressIsSessionOnly(t *testing.T) {
	if wallpaperSuppressFlags&spifUpdateINIFile != 0 {
		t.Fatal("suppress must not use SPIF_UPDATEINIFILE")
	}
	if wallpaperSuppressFlags&spifSendChange == 0 {
		t.Fatal("suppress must still broadcast the change")
	}
	if wallpaperRestoreFlags&spifUpdateINIFile == 0 {
		t.Fatal("restore must persist the original to the profile")
	}
}

func TestWallpaperCallError_MarksNoInteractiveWindowStation(t *testing.T) {
	err := wallpaperCallError("restore wallpaper", windows.ERROR_REQUIRES_INTERACTIVE_WINDOWSTATION)
	if !errors.Is(err, errWallpaperNoInteractiveDesktop) {
		t.Fatalf("%v should be marked as no interactive desktop", err)
	}
	if !errors.Is(err, windows.ERROR_REQUIRES_INTERACTIVE_WINDOWSTATION) {
		t.Fatalf("%v should keep the OS error", err)
	}
	other := wallpaperCallError("restore wallpaper", windows.ERROR_FILE_NOT_FOUND)
	if errors.Is(other, errWallpaperNoInteractiveDesktop) {
		t.Fatalf("%v must stay a counted failure", other)
	}
}
