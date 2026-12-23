package desktop

import "fmt"

// CaptureSize and PrimaryCaptureSize (capture_size_<os>.go) give the size, in
// pixels, of the frame a screenshot of a display is made from, without opening
// a capturer. They return an error where that size is not known; the caller
// must then not guess one. They describe the capturer a one-shot screenshot
// opens: a capturer that had to fall back to another display (Windows GDI after
// a failed duplication), or the macOS login-window one, can differ.

// windowsCaptureSize is CaptureSize for Windows, on the result of
// ListMonitors. DXGI frames are the display's desktop size (rotation already
// applied, as in ListMonitors) rounded down to even. Display 0 falls back to
// the primary display: when it cannot be listed it cannot be duplicated
// either, and the GDI fallback captures the primary display.
func windowsCaptureSize(monitors []MonitorInfo, listErr error, displayIndex int, primary func() (int, int, error)) (int, int, error) {
	if listErr == nil {
		for _, m := range monitors {
			if m.Index == displayIndex {
				w, h := AlignEven(m.Width, m.Height)
				return checkedSize(w, h)
			}
		}
		listErr = fmt.Errorf("no display with index %d", displayIndex)
	}
	if displayIndex == 0 {
		return primary()
	}
	return 0, 0, listErr
}

func checkedSize(w, h int) (int, int, error) {
	if w <= 0 || h <= 0 {
		return 0, 0, fmt.Errorf("invalid display size %dx%d", w, h)
	}
	return w, h, nil
}
