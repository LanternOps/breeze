package wayland

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// probeDeps is what a capture probe needs. The Linux helper fills it from
// the user session it is already running in. Tests fill it without starting
// a process or opening a bus.
type probeDeps struct {
	gst    func() bool
	plugin func() bool
	portal func(context.Context) (bool, error)
}

func probeCapture(ctx context.Context, d probeDeps) error {
	switch {
	case d.gst == nil || !d.gst():
		return errors.New("gst-launch-1.0 is not installed")
	case d.plugin == nil || !d.plugin():
		return errors.New("gstreamer pipewire plugin is not installed")
	case d.portal == nil:
		return errors.New("remote desktop portal is not available")
	}
	ok, err := d.portal(ctx)
	if err != nil {
		return fmt.Errorf("remote desktop portal: %w", err)
	}
	if !ok {
		return errors.New("remote desktop portal is not available")
	}
	return nil
}

// pipewireLibRoots are the library directories that may hold the gstreamer
// pipewire plugin. A file check replaces running gst-inspect, which loads
// every system plugin.
var pipewireLibRoots = []string{"/usr/lib", "/usr/lib64", "/lib", "/lib64"}

func pipewirePluginIn(roots []string) bool {
	const name = "libgstpipewire.so"
	for _, root := range roots {
		if regularFile(filepath.Join(root, "gstreamer-1.0", name)) {
			return true
		}
		entries, err := os.ReadDir(root)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if !e.IsDir() {
				continue
			}
			if regularFile(filepath.Join(root, e.Name(), "gstreamer-1.0", name)) {
				return true
			}
		}
	}
	return false
}

func regularFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
}

// gstRawArgs is the gstreamer pipeline that writes raw BGRx frames to stdout.
// fd 3 is the PipeWire remote the portal handed this process. There is no
// JPEG stage: the desktop encoder consumes the bytes directly.
func gstRawArgs(node uint32) []string {
	return []string{
		"-q",
		"pipewiresrc", "fd=3", fmt.Sprintf("path=%d", node), "do-timestamp=true",
		"!", "videoconvert",
		"!", "videorate",
		"!", "video/x-raw,format=BGRx,framerate=10/1",
		"!", "fdsink", "fd=1", "sync=false",
	}
}
