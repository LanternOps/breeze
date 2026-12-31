//go:build linux

package desktop

import (
	"fmt"

	"github.com/breeze-rmm/agent/internal/remote/desktop/x11"
)

// CaptureSize returns the size of the frame captured for a display: that
// monitor, or the whole root window when linuxCapturer grabs the root. It
// selects the monitor with the capturer's own code. ListMonitors is no
// substitute: it does not say when the root is grabbed.
func CaptureSize(displayIndex int) (int, int, error) {
	target, err := x11.SelectX11Target()
	if err != nil {
		return 0, 0, fmt.Errorf("select x11 target: %w", err)
	}
	conn, err := x11.OpenBare(target)
	if err != nil {
		return 0, 0, fmt.Errorf("open x11 connection: %w", err)
	}
	defer func() { _ = conn.Close() }()
	conn.SelectMonitor(displayIndex)
	return checkedSize(conn.FrameSize())
}

// PrimaryCaptureSize returns the size of the frame captured for display 0.
func PrimaryCaptureSize() (int, int, error) { return CaptureSize(0) }
