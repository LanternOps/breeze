//go:build darwin && cgo

package desktop

/*
#cgo LDFLAGS: -framework CoreGraphics

#include <CoreGraphics/CoreGraphics.h>
#include <math.h>

// mainDisplayPixelSize is the main display's size in points times its mode's
// pixels per point, which is how the ScreenCaptureKit output is sized
// (sckBuildFilter) and what the input handler divides by. It is read live:
// NSScreen can lag a mode change in a process without an AppKit run loop.
static void mainDisplayPixelSize(int *width, int *height) {
    *width = 0;
    *height = 0;
    CGDirectDisplayID display = CGMainDisplayID();
    CGDisplayModeRef mode = CGDisplayCopyDisplayMode(display);
    if (mode == NULL) return;
    size_t pixelWidth = CGDisplayModeGetPixelWidth(mode);
    size_t pointWidth = CGDisplayModeGetWidth(mode);
    CGDisplayModeRelease(mode);
    if (pixelWidth == 0 || pointWidth == 0) return;
    double scale = (double)pixelWidth / (double)pointWidth;
    CGRect bounds = CGDisplayBounds(display);
    *width = (int)llround(bounds.size.width * scale);
    *height = (int)llround(bounds.size.height * scale);
}
*/
import "C"

import "fmt"

// CaptureSize returns the size of the frame captured for display 0, the main
// display, in pixels (twice the points on Retina). Other displays are an
// error: AI computer-action input always goes to the main display on macOS.
func CaptureSize(displayIndex int) (int, int, error) {
	if displayIndex != 0 {
		return 0, 0, fmt.Errorf("the size of display %d is not read on macOS", displayIndex)
	}
	var w, h C.int
	C.mainDisplayPixelSize(&w, &h)
	return checkedSize(int(w), int(h))
}

// PrimaryCaptureSize returns the size of the frame captured for display 0.
func PrimaryCaptureSize() (int, int, error) { return CaptureSize(0) }
