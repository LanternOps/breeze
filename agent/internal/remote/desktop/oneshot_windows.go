//go:build windows

package desktop

import (
	"fmt"
	"image"
	"log/slog"
	"time"
)

const (
	oneShotGDIAttempts = 3
	oneShotGDIDelay    = 50 * time.Millisecond
)

// captureCurrentFrame implements oneShotFallbackCapturer for DXGI.
//
// DXGI had no new frame, so read the screen with a short-lived GDI capturer.
// gdiCapturer runs on its own locked OS thread that attaches to the input
// desktop and releases its DC, bitmap and desktop handle on Close, so nothing
// here pins this goroutine's thread or opens a desktop handle of its own.
//
// GDI captures the primary screen only. It is used only when the duplicated
// DXGI output is that screen (its HMONITOR from IDXGIOutput::GetDesc equals
// the primary HMONITOR before and after the blit) and the frame is exactly
// the DXGI capturer's size; otherwise the frame is refused. DisplayIndex
// alone is not trusted: EnumOutputs order does not promise the primary first.
//
// While DXGI is already delegating to its own GDI fallback (secure desktop),
// Capture has just tried GDI, so there is nothing more to try here.
func (c *dxgiCapturer) captureCurrentFrame() (*image.RGBA, error) {
	c.mu.Lock()
	onGDI := c.gdiFallback != nil
	display := c.config.DisplayIndex
	outputMonitor := c.outputMonitor
	w, h := c.width, c.height
	cfg := c.config
	c.mu.Unlock()
	if onGDI || outputMonitor == 0 || w <= 0 || h <= 0 {
		return nil, nil
	}

	// The tools report this DXGI capturer's bounds (w, h) with the frame, so
	// a fallback frame is only usable if it is exactly that size and the
	// duplicated output is the primary screen. The primary-monitor handle is
	// read before and after the blit so a primary switch in between is
	// refused rather than answered with another monitor's pixels.
	primaryBefore := primaryMonitorHandle()
	if primaryBefore == 0 || primaryBefore != outputMonitor {
		return nil, nil
	}

	gdi := &gdiCapturer{config: cfg}
	defer gdi.Close()

	for i := 0; i < oneShotGDIAttempts; i++ {
		if i > 0 {
			time.Sleep(oneShotGDIDelay)
		}
		img, err := gdi.Capture()
		if err != nil {
			return nil, err
		}
		if img == nil {
			continue
		}
		// GDI delivers a frame even when it could not confirm it was taken
		// on the input desktop (e.g. the session locked mid-capture). A
		// one-shot caller has no later frame to correct it, so refuse it.
		if warn := gdi.CaptureWarning(); warn != nil {
			captureImagePool.Put(img)
			return nil, fmt.Errorf("%w (GDI fallback frame not confirmed on the input desktop: %w)", ErrOneShotNoFrame, warn)
		}
		ib := img.Bounds()
		if ib.Dx() != w || ib.Dy() != h || primaryMonitorHandle() != primaryBefore {
			captureImagePool.Put(img)
			slog.Debug("one-shot GDI fallback frame refused: not the requested display",
				"dxgiW", w, "dxgiH", h, "gdiW", ib.Dx(), "gdiH", ib.Dy())
			return nil, fmt.Errorf("%w (GDI fallback frame does not match display %d)", ErrOneShotNoFrame, display)
		}
		return img, nil
	}
	if last := gdi.LastCaptureError(); last != nil {
		return nil, fmt.Errorf("%w (GDI fallback: %w)", ErrOneShotNoFrame, last)
	}
	return nil, nil
}

// primaryMonitorHandle returns the HMONITOR of the primary display (the one
// containing the origin), or 0 if it cannot be read.
func primaryMonitorHandle() uintptr {
	h, _, _ := procMonitorFromPoint.Call(0, monitorDefaultToPrimary) // POINT{0,0} packed into one register on amd64, as in wgc_probe_windows.go
	return h
}
