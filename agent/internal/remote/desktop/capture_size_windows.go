//go:build windows

package desktop

// GetSystemMetrics indexes of the primary display's size.
const (
	metricPrimaryWidth  = 0 // SM_CXSCREEN
	metricPrimaryHeight = 1 // SM_CYSCREEN
)

// CaptureSize returns the size of the frame captured for a display.
func CaptureSize(displayIndex int) (int, int, error) {
	monitors, err := ListMonitors()
	return windowsCaptureSize(monitors, err, displayIndex, PrimaryCaptureSize)
}

// PrimaryCaptureSize returns the size of the frame GDI captures: the primary
// display, rounded down to even. That is every frame of a secure desktop.
func PrimaryCaptureSize() (int, int, error) {
	w, _, _ := getSystemMetrics.Call(metricPrimaryWidth)
	h, _, _ := getSystemMetrics.Call(metricPrimaryHeight)
	return checkedSize(AlignEven(int(w), int(h)))
}
