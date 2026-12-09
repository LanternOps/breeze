//go:build linux

package desktop

import (
	"errors"
	"fmt"
	"image"
	"sync"
	"sync/atomic"

	"github.com/breeze-rmm/agent/internal/remote/desktop/x11"
)

// linuxCapturer mirrors an X11 session over the wire (no CGO). All state is
// per-instance so concurrent capturers (WS + WebRTC, screenshot borrows,
// monitor switch, cursor loop) never share or destroy each other's connection.
type linuxCapturer struct {
	config CaptureConfig

	mu   sync.Mutex
	conn *x11.Conn
	// region is the selected monitor in root coordinates; empty means the
	// whole root window (single monitor, or DisplayIndex not found).
	region image.Rectangle

	cursor      *x11.CursorTracker
	cursorShape atomic.Value // string (CSS cursor)
}

// newPlatformCapturer creates a new Linux screen capturer. It resolves the
// display target itself so standalone tool/probe paths (which never call
// through a session that has already resolved a target) work unmodified.
func newPlatformCapturer(config CaptureConfig) (ScreenCapturer, error) {
	target, err := x11.SelectX11Target()
	if err != nil {
		return nil, mapResolveErr(err)
	}
	conn, err := x11.Open(target)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrDisplayNotFound, err)
	}
	c := &linuxCapturer{config: config, conn: conn}
	w, h := conn.Bounds()
	if geoms, merr := x11.Monitors(conn.XConn(), conn.Root(), w, h); merr == nil {
		c.region = monitorCaptureRect(geoms, config.DisplayIndex, w, h)
	}
	// Cursor tracker is best-effort; capture still works without it.
	if ct, cerr := x11.NewCursorTracker(target); cerr == nil {
		c.cursor = ct
	}
	c.cursorShape.Store("default")
	return c, nil
}

func mapResolveErr(err error) error {
	switch {
	case errors.Is(err, x11.ErrWaylandUnsupported):
		return fmt.Errorf("%w: wayland session not supported", ErrNotSupported)
	default:
		return fmt.Errorf("%w: %v", ErrDisplayNotFound, err)
	}
}

// monitorCaptureRect returns the rectangle to grab for monitor index, or an
// empty rectangle to grab the whole root: one monitor spanning it, an index
// ListMonitors would not offer, or a monitor not inside the root.
func monitorCaptureRect(geoms []x11.MonitorGeom, index, rootW, rootH int) image.Rectangle {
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

// Capture returns the selected monitor's frame as image.RGBA whose Pix is BGRX (see IsBGRA).
func (c *linuxCapturer) Capture() (*image.RGBA, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.conn == nil {
		return nil, ErrNoActiveSession
	}
	if r := c.region; !r.Empty() {
		pix, err := c.conn.CaptureRegionBGRX(r.Min.X, r.Min.Y, r.Dx(), r.Dy())
		if err != nil {
			return nil, err
		}
		return &image.RGBA{Pix: pix, Stride: r.Dx() * 4, Rect: image.Rect(0, 0, r.Dx(), r.Dy())}, nil
	}
	pix, w, h, err := c.conn.CaptureBGRX()
	if err != nil {
		return nil, err
	}
	img := &image.RGBA{
		Pix:    make([]byte, len(pix)),
		Stride: w * 4,
		Rect:   image.Rect(0, 0, w, h),
	}
	copy(img.Pix, pix) // SHM buffer is reused next call — must copy
	return img, nil
}

// CaptureRegion captures a specific region of the screen.
func (c *linuxCapturer) CaptureRegion(x, y, width, height int) (*image.RGBA, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.conn == nil {
		return nil, ErrNoActiveSession
	}
	pix, err := c.conn.CaptureRegionBGRX(x, y, width, height)
	if err != nil {
		return nil, err
	}
	img := &image.RGBA{Pix: pix, Stride: width * 4, Rect: image.Rect(0, 0, width, height)}
	return img, nil
}

// GetScreenBounds returns the selected monitor's dimensions.
func (c *linuxCapturer) GetScreenBounds() (int, int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.conn == nil {
		return 0, 0, ErrNoActiveSession
	}
	if r := c.region; !r.Empty() {
		return r.Dx(), r.Dy(), nil
	}
	w, h := c.conn.Bounds()
	return w, h, nil
}

// Close releases the capture connection and the cursor tracker's connection.
func (c *linuxCapturer) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.cursor != nil {
		c.cursor.Close()
		c.cursor = nil
	}
	if c.conn != nil {
		err := c.conn.Close()
		c.conn = nil
		return err
	}
	return nil
}

// IsBGRA reports that Capture()'s Pix holds BGRX, not RGBA — the encoder skips
// the conversion. (X ZPixmap on little-endian amd64/arm64 is BGRX.)
func (c *linuxCapturer) IsBGRA() bool { return true }

// CursorPosition polls the cursor on the dedicated connection and updates shape.
func (c *linuxCapturer) CursorPosition() (x, y int32, visible bool) {
	c.mu.Lock()
	ct := c.cursor
	c.mu.Unlock()
	if ct == nil {
		return 0, 0, false
	}
	px, py, name, ok := ct.Poll()
	if !ok {
		return 0, 0, false
	}
	c.cursorShape.Store(mapX11CursorToCSS(name))
	return int32(px), int32(py), true
}

// CursorShape implements CursorShapeProvider. The shape is updated as a side
// effect of CursorPosition(), so callers should call CursorPosition first.
func (c *linuxCapturer) CursorShape() string {
	if v, ok := c.cursorShape.Load().(string); ok {
		return v
	}
	return "default"
}

var _ ScreenCapturer = (*linuxCapturer)(nil)
var _ BGRAProvider = (*linuxCapturer)(nil)
var _ CursorProvider = (*linuxCapturer)(nil)
var _ CursorShapeProvider = (*linuxCapturer)(nil)
