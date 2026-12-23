//go:build windows && !cgo

package desktop

import (
	"fmt"
	"image"
	"log/slog"
	"time"
	"unsafe"
)

const (
	oneShotGDIAttempts = 3
	oneShotGDIDelay    = 50 * time.Millisecond
)

var _ ownDisplayCapturer = (*dxgiCapturer)(nil)

// capturesOwnDisplayOnly implements ownDisplayCapturer: a dxgiCapturer
// duplicates one output and keeps its state per instance.
func (c *dxgiCapturer) capturesOwnDisplayOnly() {}

// captureCurrentFrame implements oneShotFallbackCapturer for DXGI.
//
// DXGI had no new frame, so read the same output's pixels with a short-lived
// GDI capturer. gdiCapturer runs on its own locked OS thread that attaches to
// the input desktop and releases its DC, bitmap and desktop handle on Close,
// so nothing here pins this goroutine's thread or opens a desktop handle of
// its own.
//
// The GDI capturer blits exactly the duplicated output's desktop rectangle
// (IDXGIOutput::GetDesc, recorded at init) out of the all-monitor display DC,
// so the fallback answers for whichever output DisplayIndex selected, primary
// or not. The frame is used only when that output's HMONITOR still reports
// the same rectangle before and after the blit (a display change in between
// is refused, not answered with whatever now occupies those coordinates) and
// the frame is exactly the DXGI capturer's size; otherwise it is refused.
//
// While DXGI is already delegating to its own GDI fallback (secure desktop),
// Capture has just tried GDI, so there is nothing more to try here.
func (c *dxgiCapturer) captureCurrentFrame() (*image.RGBA, error) {
	c.mu.Lock()
	onGDI := c.gdiFallback != nil
	display := c.config.DisplayIndex
	outputMonitor := c.outputMonitor
	outputRect := c.outputRect
	w, h := c.width, c.height
	cfg := c.config
	c.mu.Unlock()
	if onGDI || outputMonitor == 0 || outputRect.Empty() || w <= 0 || h <= 0 {
		return nil, nil
	}
	// The DXGI bounds are the output's desktop size rounded down to even
	// (AlignEven); anything else means the recorded rectangle is not the
	// output this capturer duplicates.
	if aw, ah := AlignEven(outputRect.Dx(), outputRect.Dy()); aw != w || ah != h {
		return nil, nil
	}
	if r, ok := monitorRect(outputMonitor); !ok || r != outputRect {
		return nil, nil
	}

	// Capture only the even-aligned part, so the frame matches w x h.
	region := image.Rect(outputRect.Min.X, outputRect.Min.Y, outputRect.Min.X+w, outputRect.Min.Y+h)
	gdi := &gdiCapturer{config: cfg, region: region}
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
		after, ok := monitorRect(outputMonitor)
		if ib.Dx() != w || ib.Dy() != h || !ok || after != outputRect {
			captureImagePool.Put(img)
			slog.Debug("one-shot GDI fallback frame refused: not the requested display",
				"dxgiW", w, "dxgiH", h, "gdiW", ib.Dx(), "gdiH", ib.Dy(),
				"outputRect", outputRect.String(), "monitorRectAfter", after.String(), "monitorValid", ok)
			return nil, fmt.Errorf("%w (GDI fallback frame does not match display %d)", ErrOneShotNoFrame, display)
		}
		return img, nil
	}
	if last := gdi.LastCaptureError(); last != nil {
		return nil, fmt.Errorf("%w (GDI fallback: %w)", ErrOneShotNoFrame, last)
	}
	return nil, nil
}

// monitorRect returns a monitor's rectangle in virtual-screen coordinates, or
// ok=false when the HMONITOR is no longer valid (the display was removed).
func monitorRect(hmon uintptr) (image.Rectangle, bool) {
	var info monitorInfoExW
	info.CbSize = uint32(unsafe.Sizeof(info))
	ret, _, _ := procGetMonitorInfoW.Call(hmon, uintptr(unsafe.Pointer(&info)))
	if ret == 0 {
		return image.Rectangle{}, false
	}
	return image.Rect(int(info.RcMonitor[0]), int(info.RcMonitor[1]), int(info.RcMonitor[2]), int(info.RcMonitor[3])), true
}
