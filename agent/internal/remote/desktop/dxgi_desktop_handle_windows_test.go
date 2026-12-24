//go:build windows && !cgo

package desktop

import (
	"errors"
	"testing"
)

// Capturer create/close with the desktop calls faked (#14648). The standalone
// screenshot and computer-action paths build and close one capturer per
// capture, and each used to leave one Desktop handle open in the helper.
//
// remote/desktop is excluded from the Test Agent (Windows) CI job (#2523), so
// this runs by hand on a Windows host:
//
//	CGO_ENABLED=0 go test ./internal/remote/desktop/ -run 'DXGICapturerDesktopHandle' -v
//
// desktop_handle_attach_test.go asserts the same rule on every platform.

func assertCapturerCyclesBalance(t *testing.T, initDXGI func(*dxgiCapturer) error) {
	t.Helper()
	setSecureDesktop(t, false)
	f := newFakeDesktops()
	const captures = 50
	for i := range captures {
		c := newDXGICapturer(CaptureConfig{}, f, initDXGI)
		if f.thread != f.initial {
			t.Fatalf("capture %d: constructor left the thread on desktop 0x%X, want 0x%X", i, f.thread, f.initial)
		}
		if err := c.Close(); err != nil {
			t.Fatalf("capture %d: Close: %v", i, err)
		}
	}
	if f.opens != captures {
		t.Fatalf("opens = %d, want %d", f.opens, captures)
	}
	if f.closes != f.opens || f.leaked() != 0 || f.refusedCloses != 0 {
		t.Fatalf("after %d capturers: %d opened, %d closed, %d refused, %d still open; want every handle closed",
			captures, f.opens, f.closes, f.refusedCloses, f.leaked())
	}
}

func TestDXGICapturerDesktopHandleClosedAfterCapturerClose(t *testing.T) {
	assertCapturerCyclesBalance(t, func(*dxgiCapturer) error { return nil })
}

// initDXGI failing takes the constructor's GDI-fallback branch, whose Close
// returns early through the fallback; the handle must still be released.
func TestDXGICapturerDesktopHandleClosedOnGDIFallback(t *testing.T) {
	assertCapturerCyclesBalance(t, func(*dxgiCapturer) error { return errors.New("no DXGI") })
}

// initDXGI runs while the thread is on the input desktop it opened.
func TestDXGICapturerDesktopHandleInitRunsOnInputDesktop(t *testing.T) {
	setSecureDesktop(t, false)
	f := newFakeDesktops()
	var during uintptr
	c := newDXGICapturer(CaptureConfig{}, f, func(*dxgiCapturer) error {
		during = f.thread
		return nil
	})
	defer c.Close()
	if during == f.initial || !f.open[during] {
		t.Fatalf("initDXGI ran on desktop 0x%X, want the opened input desktop", during)
	}
	if c.currentDesktop != during {
		t.Fatalf("currentDesktop = 0x%X, want the init handle 0x%X", c.currentDesktop, during)
	}
}

// A failed attach leaves the capturer with no handle, and Close closes nothing.
func TestDXGICapturerDesktopHandleAttachFailure(t *testing.T) {
	setSecureDesktop(t, false)
	f := newFakeDesktops()
	f.openErr = errors.New("no input desktop")
	ran := false
	c := newDXGICapturer(CaptureConfig{}, f, func(*dxgiCapturer) error { ran = true; return nil })
	if !ran || c.currentDesktop != 0 {
		t.Fatalf("init ran %v, currentDesktop 0x%X; want init run and no handle", ran, c.currentDesktop)
	}
	if err := c.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if f.opens != 0 || f.refusedCloses != 0 {
		t.Fatalf("opens %d refused closes %d, want none", f.opens, f.refusedCloses)
	}
}

// When the thread cannot be moved back, the capturer still takes the handle;
// Close's CloseDesktop is refused (the thread is on it) and Close succeeds.
func TestDXGICapturerDesktopHandleRestoreFailure(t *testing.T) {
	setSecureDesktop(t, false)
	f := newFakeDesktops()
	f.restoreErr = errors.New("busy")
	c := newDXGICapturer(CaptureConfig{}, f, func(*dxgiCapturer) error { return nil })
	if c.currentDesktop == 0 || c.currentDesktop != f.thread {
		t.Fatalf("currentDesktop 0x%X, thread 0x%X; want the capturer to hold the handle the thread is on", c.currentDesktop, f.thread)
	}
	if err := c.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if c.currentDesktop != 0 || f.refusedCloses != 1 || f.leaked() != 1 {
		t.Fatalf("currentDesktop 0x%X refused %d open %d; want one refused close, one handle left", c.currentDesktop, f.refusedCloses, f.leaked())
	}
}
