//go:build windows && !cgo

package desktop

import (
	"errors"
	"image"
	"sync/atomic"
	"testing"
)

// The Windows half of the fallback's display rule (#15082): what
// gdiFallbackRegion decides reaches the capturer, and the session is told when
// the picture's origin moves. DXGI and the display list are fakes and nothing
// is captured, so these need no display. test-agent-windows in ci.yml runs
// them by the TestWindowsGDIFallback prefix.

var (
	rectA = image.Rect(1920, 0, 3840, 1080)
	rectB = image.Rect(-1920, 40, 0, 1120)
)

// fakeDisplay is display 1 of a capturer: rect is where it is (empty:
// unplugged), dxgi whether DXGI can capture it.
type fakeDisplay struct {
	rect image.Rectangle
	dxgi bool
}

func fallbackTestCapturer(t *testing.T, d *fakeDisplay) *dxgiCapturer {
	t.Helper()
	c := &dxgiCapturer{
		config: CaptureConfig{DisplayIndex: 1},
		dxgiInit: func(c *dxgiCapturer) error {
			if !d.dxgi {
				return errors.New("no DXGI")
			}
			c.outputRect = d.rect
			return nil
		},
		listMonitors: func() ([]MonitorInfo, error) {
			ms := []MonitorInfo{{Index: 0, Width: 1920, Height: 1080}}
			if !d.rect.Empty() {
				ms = append(ms, MonitorInfo{Index: 1, X: d.rect.Min.X, Y: d.rect.Min.Y, Width: d.rect.Dx(), Height: d.rect.Dy()})
			}
			return ms, nil
		},
	}
	t.Cleanup(func() { _ = c.Close() })
	return c
}

func TestWindowsGDIFallbackCapturesTheDecidedRegion(t *testing.T) {
	c := fallbackTestCapturer(t, &fakeDisplay{rect: rectB})
	c.switchToGDI()
	if c.gdiFallback.region != rectB {
		t.Fatalf("fallback region = %v, want %v", c.gdiFallback.region, rectB)
	}
	if w, h, err := c.GetScreenBounds(); w != rectB.Dx() || h != rectB.Dy() || err != nil {
		t.Fatalf("GetScreenBounds = %d, %d, %v; want the region's size", w, h, err)
	}
	if at, active := c.GDIFallbackOrigin(); at != rectB.Min || !active {
		t.Fatalf("GDIFallbackOrigin = %v, %v; want %v, true", at, active, rectB.Min)
	}
}

// No step captures a frame: only the switch signal can move the input offset.
func TestWindowsGDIFallbackSignalsAMovedOrigin(t *testing.T) {
	type step struct {
		name   string
		to     fakeDisplay
		signal bool
	}
	cases := []struct {
		name  string
		steps []step
	}{
		{"ordinary recovery", []step{
			{"retry fails", fakeDisplay{rectA, false}, false},
			{"recovers", fakeDisplay{rectA, true}, false},
		}},
		{"moved between the fallback and recovery", []step{
			{"recovers elsewhere", fakeDisplay{rectB, true}, true},
		}},
		{"moved, rebuilt there, then recovers", []step{
			{"rebuilt elsewhere", fakeDisplay{rectB, false}, true},
			{"recovers there", fakeDisplay{rectB, true}, false},
		}},
		{"unplugged, then back", []step{
			{"rebuilt on the main display", fakeDisplay{image.Rectangle{}, false}, true},
			{"recovers", fakeDisplay{rectA, true}, true},
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			d := &fakeDisplay{rect: rectA, dxgi: true}
			c := fallbackTestCapturer(t, d)
			if err := c.startDXGILocked(); err != nil {
				t.Fatal(err)
			}
			c.switchToGDI()
			if c.ConsumeDesktopSwitch() {
				t.Fatal("falling back at the same origin signalled a switch")
			}
			for _, s := range tc.steps {
				*d = s.to
				c.settleFallbackLocked(false)
				if (c.gdiFallback == nil) != d.dxgi {
					t.Fatalf("%s: on the fallback %v, DXGI works %v", s.name, c.gdiFallback != nil, d.dxgi)
				}
				if got := c.ConsumeDesktopSwitch(); got != s.signal {
					t.Fatalf("%s: switch signalled %v, want %v", s.name, got, s.signal)
				}
			}
		})
	}
}

// DXGI is lost and the display has moved before the first fallback is built.
func TestWindowsGDIFallbackSignalsWhenBuiltElsewhere(t *testing.T) {
	d := &fakeDisplay{rect: rectA, dxgi: true}
	c := fallbackTestCapturer(t, d)
	if err := c.startDXGILocked(); err != nil {
		t.Fatal(err)
	}
	d.rect = rectB
	c.switchToGDI()
	if !c.ConsumeDesktopSwitch() {
		t.Fatal("a fallback at another origin than DXGI's was not signalled")
	}
}

func TestWindowsGDIFallbackIsRebuiltOnASecureDesktop(t *testing.T) {
	c := fallbackTestCapturer(t, &fakeDisplay{rect: rectA})
	c.switchToGDI()
	c.secureDesktopFlag.Store(true)
	c.settleFallbackLocked(true)
	if c.gdiFallback == nil || !c.gdiFallback.region.Empty() {
		t.Fatalf("fallback on a secure desktop = %+v, want one captured from the origin", c.gdiFallback)
	}
	kept := c.gdiFallback
	c.settleFallbackLocked(true)
	if c.gdiFallback != kept {
		t.Fatal("a fallback already at the origin was rebuilt")
	}
}

// A capturer that cannot start DXGI, as for a display that another capturer
// still duplicates, starts on the display it was made for. On another desktop,
// or when the desktop cannot be read, it starts at the origin.
func TestWindowsGDIFallbackStartsOnItsDisplay(t *testing.T) {
	for _, tc := range []struct {
		name     string
		ordinary bool
		want     image.Rectangle
	}{
		{"ordinary desktop", true, rectB},
		{"another desktop, or not readable", false, image.Rectangle{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var ordinary atomic.Bool
			ordinary.Store(tc.ordinary)
			setOrdinaryDesktop(t, &ordinary)
			fake := fallbackTestCapturer(t, &fakeDisplay{rect: rectB})
			c := newDXGICapturer(fake.config, newFakeDesktops(), func(c *dxgiCapturer) error {
				c.listMonitors = fake.listMonitors
				return errors.New("already duplicated")
			})
			t.Cleanup(func() { _ = c.Close() })

			if c.gdiFallback == nil || c.gdiFallback.region != tc.want {
				t.Fatalf("fallback = %+v, want region %v", c.gdiFallback, tc.want)
			}
			if at, active := c.GDIFallbackOrigin(); at != tc.want.Min || !active {
				t.Errorf("GDIFallbackOrigin = %v, %v; want %v, true", at, active, tc.want.Min)
			}
			if c.OnSecureDesktop() == tc.ordinary {
				t.Errorf("OnSecureDesktop = %v on an ordinary desktop: %v", c.OnSecureDesktop(), tc.ordinary)
			}

			// The first check tells the session on the ordinary desktop, whatever
			// was assumed. The next one, half a second later, does not.
			c.noteDesktopCheckLocked(false, c.OnSecureDesktop())
			if !c.ConsumeDesktopSwitch() {
				t.Error("the first desktop check did not tell the session")
			}
			c.noteDesktopCheckLocked(false, false)
			if c.ConsumeDesktopSwitch() {
				t.Error("the second desktop check told the session again")
			}
		})
	}
}
