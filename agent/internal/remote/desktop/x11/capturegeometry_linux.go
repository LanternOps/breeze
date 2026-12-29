//go:build linux

package x11

import (
	"image"
	"time"
)

// geometrySource reads the live root size and RandR monitor list.
type geometrySource interface {
	rootSize() (w, h int, err error)
	monitors() ([]MonitorGeom, error)
}

// captureGeometry is what a capture connection grabs: the root window, or one
// monitor of it (#13052). Both are re-read on the #11754 cadence, so a RandR
// mode change or an unplug mid-session moves the grab with the desktop.
type captureGeometry struct {
	rootW, rootH int
	// monitor is the selected index into the monitor list; <0 is the root.
	monitor int
	// rect is the monitor in root coordinates; empty grabs the whole root.
	rect image.Rectangle
	poll rootGeometryPoll
}

// frame is the rectangle grabbed, in root coordinates.
func (g *captureGeometry) frame() image.Rectangle {
	if g.rect.Empty() {
		return image.Rect(0, 0, g.rootW, g.rootH)
	}
	return g.rect
}

// refresh re-reads the geometry when due (see rootGeometryPoll). rootChanged
// means the root was resized; changed means the grabbed frame moved or
// resized. A failed read keeps what it would have replaced.
func (g *captureGeometry) refresh(src geometrySource, now time.Time, force bool) (rootChanged, changed bool) {
	if !g.poll.due(now, force) {
		return false, false
	}
	before := g.frame()
	if w, h, err := src.rootSize(); err == nil && rootSizeChanged(g.rootW, g.rootH, w, h) {
		g.rootW, g.rootH = w, h
		rootChanged = true
	}
	if g.monitor >= 0 {
		if geoms, err := src.monitors(); err == nil {
			g.rect = monitorCaptureRect(geoms, g.monitor, g.rootW, g.rootH)
		}
	}
	if !g.rect.In(image.Rect(0, 0, g.rootW, g.rootH)) {
		g.rect = image.Rectangle{}
	}
	return rootChanged, g.frame() != before
}

// monitorCaptureRect returns the rectangle to grab for monitor index, or an
// empty rectangle to grab the whole root: one monitor spanning it, an index
// ListMonitors would not offer (an unplugged monitor), or a monitor not
// inside the root.
func monitorCaptureRect(geoms []MonitorGeom, index, rootW, rootH int) image.Rectangle {
	if len(geoms) < 2 || index < 0 || index >= len(geoms) {
		return image.Rectangle{}
	}
	g := geoms[index]
	r := image.Rect(g.X, g.Y, g.X+g.Width, g.Y+g.Height)
	if r.Empty() || !r.In(image.Rect(0, 0, rootW, rootH)) {
		return image.Rectangle{}
	}
	return r
}
