package desktop

import "fmt"

// macOSDefaultDesktopPath is what NSWorkspace desktopImageURLForScreen returns
// when the selected wallpaper is not a picture file, such as an animated aerial
// (#15936). It can also be the user's real wallpaper; the two look the same.
const macOSDefaultDesktopPath = "/System/Library/CoreServices/DefaultDesktop.heic"

// checkMacOSWallpaperRestorable reports whether path can be saved and set again
// later. When it cannot, the desktop must be left alone: blacking it out would
// lose the user's wallpaper.
func checkMacOSWallpaperRestorable(path string) error {
	switch path {
	case "":
		return fmt.Errorf("leaving the wallpaper alone: no current picture to restore")
	case macOSDefaultDesktopPath:
		return fmt.Errorf("leaving the wallpaper alone: macOS reports %s, which may stand in for a wallpaper that cannot be restored", path)
	}
	return nil
}
