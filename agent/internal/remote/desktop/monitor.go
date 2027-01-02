package desktop

import "fmt"

// MonitorInfo describes a connected display output.
type MonitorInfo struct {
	Index     int    `json:"index"`
	Name      string `json:"name"`
	Width     int    `json:"width"`
	Height    int    `json:"height"`
	X         int    `json:"x"`
	Y         int    `json:"y"`
	IsPrimary bool   `json:"isPrimary"`
}

// defaultMonitors is the single placeholder display reported when the
// platform cannot enumerate any.
var defaultMonitors = []MonitorInfo{{Index: 0, Name: "Default", Width: 1920, Height: 1080, IsPrimary: true}} //nolint:unused // used by the darwin and fallback builds

// GetScreenOrigin returns where the given monitor sits in virtual screen space.
// An unknown index is (0, 0), matching capture's fall back to the whole screen.
func GetScreenOrigin(displayIndex int) (int, int) {
	x, y, _ := FindScreenOrigin(displayIndex)
	return x, y
}

// FindScreenOrigin is GetScreenOrigin for callers that must tell a display at
// (0, 0) from one whose origin cannot be read.
func FindScreenOrigin(displayIndex int) (int, int, error) {
	monitors, err := ListMonitors()
	if err != nil {
		return 0, 0, fmt.Errorf("list displays: %w", err)
	}
	return monitorOrigin(monitors, displayIndex)
}

// OnSecureInputDesktop reports whether a secure desktop (UAC, lock screen,
// screen saver) has the input now. That desktop is captured from the primary
// display's origin whatever display is asked for. A desktop whose name cannot
// be read counts as the normal one.
func OnSecureInputDesktop() bool {
	return isSecureDesktop(getCurrentInputDesktopName())
}

func monitorOrigin(monitors []MonitorInfo, displayIndex int) (int, int, error) {
	for _, m := range monitors {
		if m.Index == displayIndex {
			return m.X, m.Y, nil
		}
	}
	return 0, 0, fmt.Errorf("no display with index %d", displayIndex)
}
