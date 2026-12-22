package desktop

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

// GetScreenResolution returns the width and height for the given monitor index.
// Returns (0, 0) if the monitor can't be enumerated.
func GetScreenResolution(displayIndex int) (int, int) {
	monitors, err := ListMonitors()
	if err != nil || len(monitors) == 0 {
		return 0, 0
	}
	for _, m := range monitors {
		if m.Index == displayIndex {
			return m.Width, m.Height
		}
	}
	// Fall back to primary
	return monitors[0].Width, monitors[0].Height
}

// GetScreenOrigin returns where the given monitor sits in virtual screen space.
// An unknown index is (0, 0), matching capture's fall back to the whole screen.
func GetScreenOrigin(displayIndex int) (int, int) {
	monitors, err := ListMonitors()
	if err != nil {
		return 0, 0
	}
	return monitorOrigin(monitors, displayIndex)
}

func monitorOrigin(monitors []MonitorInfo, displayIndex int) (int, int) {
	for _, m := range monitors {
		if m.Index == displayIndex {
			return m.X, m.Y
		}
	}
	return 0, 0
}
