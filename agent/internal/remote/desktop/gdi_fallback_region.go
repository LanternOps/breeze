package desktop

import (
	"fmt"
	"image"
)

// Which display the streaming GDI fallback captures, and where input goes
// while it does (#15082).
//
// One value decides both: the region the fallback was built with. Its Min is
// the input and cursor offset, so picture and input cannot refer to different
// displays, whatever the monitor list says a moment later.

// gdiFallbackRegion returns the part of the virtual screen the GDI fallback
// captures for displayIndex. Empty, whose Min is 0,0, means the main display:
//   - on a secure desktop, which is always captured from the origin (the
//     display list is not read there);
//   - when the selected display is the main one, so its size keeps being read
//     per frame;
//   - when the display's rectangle cannot be read; err then says why.
//
// The size is rounded down to even, like every captured frame.
func gdiFallbackRegion(onSecure bool, displayIndex int, listMonitors func() ([]MonitorInfo, error)) (image.Rectangle, error) {
	if onSecure {
		return image.Rectangle{}, nil
	}
	monitors, err := listMonitors()
	if err != nil {
		return image.Rectangle{}, err
	}
	for _, m := range monitors {
		if m.Index != displayIndex {
			continue
		}
		w, h := AlignEven(m.Width, m.Height)
		if w <= 0 || h <= 0 {
			return image.Rectangle{}, fmt.Errorf("display %d has no usable size (%dx%d)", displayIndex, m.Width, m.Height)
		}
		if m.X == 0 && m.Y == 0 {
			return image.Rectangle{}, nil
		}
		return image.Rect(m.X, m.Y, m.X+w, m.Y+h), nil
	}
	return image.Rectangle{}, fmt.Errorf("display %d: %w", displayIndex, ErrDisplayNotFound)
}

// pictureOrigin is where the capturer's current source, DXGI or the fallback,
// starts in the virtual screen. A source can be replaced by one at another
// origin without a frame in between, and then no frame tells the session to
// move the input offset.
type pictureOrigin struct {
	at    image.Point
	known bool
}

// moved records the origin of a new source and reports whether it differs from
// the previous source's. The first source has nothing to differ from.
func (p *pictureOrigin) moved(next image.Point) bool {
	was := *p
	*p = pictureOrigin{at: next, known: true}
	return was.known && was.at != next
}

// gdiFallbackOriginReporter is a capturer that can be on a GDI fallback.
// origin is where the fallback's picture starts in the virtual screen; active
// is false while the capturer is not on the fallback.
//
// Not CaptureOriginReporter: implementing that one also declares that the
// capturer cannot stand in for another monitor in CaptureScreenshot.
type gdiFallbackOriginReporter interface {
	GDIFallbackOrigin() (origin image.Point, active bool)
}

// gdiFallbackOrigin is cap's fallback origin, or 0,0 and false when cap is not on
// a GDI fallback.
func gdiFallbackOrigin(cap ScreenCapturer) (image.Point, bool) {
	if r, ok := cap.(gdiFallbackOriginReporter); ok {
		if origin, active := r.GDIFallbackOrigin(); active {
			return origin, true
		}
	}
	return image.Point{}, false
}

// fallbackOffsetStale reports whether cap is on the GDI fallback on the normal
// desktop with a picture that starts somewhere other than the applied input
// offset. DXGI can fail, and the display can move or be unplugged, without a
// desktop switch, so the capture loop checks this per frame. A secure desktop
// is left to handleDesktopSwitch.
func (s *Session) fallbackOffsetStale(cap ScreenCapturer) bool {
	if s.inputHandler == nil {
		return false
	}
	origin, active := gdiFallbackOrigin(cap)
	if !active {
		return false
	}
	if dsn, ok := cap.(DesktopSwitchNotifier); ok && dsn.OnSecureDesktop() {
		return false
	}
	return origin != image.Pt(int(s.cursorOffsetX.Load()), int(s.cursorOffsetY.Load()))
}
