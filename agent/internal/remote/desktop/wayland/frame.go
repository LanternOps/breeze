package wayland

import (
	"context"
	"errors"
	"fmt"
	"image"
	"io"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"github.com/breeze-rmm/agent/internal/remote/desktop"
)

const (
	// maxFramePixels bounds one raw frame. 40 megapixels still covers an
	// 8K desktop (7680x4320 is about 33 MP) and caps the BGRx buffer at
	// about 160 MiB. The size is rejected before that buffer is allocated.
	maxFramePixels int64 = 40_000_000

	// defaultFrameWait is how long one raw frame may take to arrive before
	// the share is treated as stalled. The pipeline runs at 10 fps.
	defaultFrameWait = 5 * time.Second
)

var (
	errCaptureStalled = errors.New("wayland capture stalled")
	errCaptureEnded   = errors.New("wayland capture ended before a frame")
	errCaptureClosed  = errors.New("wayland capture is closed")
	errNoFrameYet     = errors.New("wayland capture produced no frame")
)

// frameByteSize is the BGRx byte length of a w×h frame, or an error when
// the dimensions are unusable. It does not allocate.
func frameByteSize(w, h int) (int, error) {
	if w <= 0 || h <= 0 {
		return 0, fmt.Errorf("frame dimensions %dx%d", w, h)
	}
	// Multiply in int64 and reject a wrapped product. A wrapped area can
	// look smaller than the cap and then allocate the wrong buffer.
	area := int64(w) * int64(h)
	if area/int64(h) != int64(w) || area > maxFramePixels {
		return 0, fmt.Errorf("frame dimensions %dx%d", w, h)
	}
	return int(area * 4), nil
}

// framePump reads fixed-size BGRx frames from r. A peer that declares a
// hostile size is rejected before the read starts. A peer that stops
// mid-frame fails the pump, and Capture then returns that error instead of
// the last complete frame.
type framePump struct {
	r    io.ReadCloser
	w, h int
	wait time.Duration

	ctx    context.Context
	cancel context.CancelFunc

	mu        sync.Mutex
	frame     *image.RGBA
	err       error
	done      chan struct{}
	ready     chan struct{}
	readyOnce sync.Once
	doneOnce  sync.Once
	closeRead sync.Once
	closing   atomic.Bool
}

func startFramePump(parent context.Context, r io.Reader, w, h int, wait time.Duration) (*framePump, error) {
	if _, err := frameByteSize(w, h); err != nil {
		return nil, err
	}
	if parent == nil {
		parent = context.Background()
	}
	if wait <= 0 {
		wait = defaultFrameWait
	}
	rc, ok := r.(io.ReadCloser)
	if !ok {
		rc = io.NopCloser(r)
	}
	ctx, cancel := context.WithCancel(parent)
	p := &framePump{
		r:      rc,
		w:      w,
		h:      h,
		wait:   wait,
		ctx:    ctx,
		cancel: cancel,
		done:   make(chan struct{}),
		ready:  make(chan struct{}),
	}
	go p.loop()
	return p, nil
}

func (p *framePump) loop() {
	n, err := frameByteSize(p.w, p.h)
	if err != nil {
		p.fail(err)
		return
	}
	buf := make([]byte, n)
	saw := false
	for {
		err := p.readFrame(buf)
		if err != nil {
			if p.closing.Load() || (p.ctx != nil && p.ctx.Err() != nil) {
				p.signalReady()
				return
			}
			p.fail(classifyStreamErr(err, saw))
			return
		}
		saw = true
		p.publish(buf)
	}
}

func (p *framePump) readFrame(buf []byte) error {
	if d, ok := p.r.(interface{ SetReadDeadline(time.Time) error }); ok {
		if err := d.SetReadDeadline(time.Now().Add(p.wait)); err == nil {
			defer func() { _ = d.SetReadDeadline(time.Time{}) }()
			_, err := io.ReadFull(p.r, buf)
			if errors.Is(err, os.ErrDeadlineExceeded) {
				return errCaptureStalled
			}
			return err
		}
	}
	done := make(chan error, 1)
	go func() {
		_, err := io.ReadFull(p.r, buf)
		done <- err
	}()
	timer := time.NewTimer(p.wait)
	defer timer.Stop()
	select {
	case err := <-done:
		return err
	case <-timer.C:
	case <-p.ctx.Done():
		p.closeReader()
		// The in-flight read is unblocked by closing the reader. Its error
		// is the close, and the caller already has the context error.
		<-done
		return p.ctx.Err()
	}
	select {
	case err := <-done:
		return err
	default:
		p.closeReader()
		<-done
		return errCaptureStalled
	}
}

func (p *framePump) closeReader() {
	p.closeRead.Do(func() { _ = p.r.Close() })
}

func (p *framePump) publish(buf []byte) {
	p.mu.Lock()
	if p.err == nil {
		if p.frame == nil || len(p.frame.Pix) != len(buf) {
			p.frame = &image.RGBA{
				Pix:    make([]byte, len(buf)),
				Stride: p.w * 4,
				Rect:   image.Rect(0, 0, p.w, p.h),
			}
		}
		copy(p.frame.Pix, buf)
	}
	p.mu.Unlock()
	p.signalReady()
}

func (p *framePump) fail(err error) {
	if err == nil {
		err = errCaptureEnded
	}
	p.mu.Lock()
	p.frame = nil
	if p.err == nil {
		p.err = err
	}
	p.mu.Unlock()
	p.signalReady()
	p.signalDone()
}

func (p *framePump) signalReady() {
	p.readyOnce.Do(func() { close(p.ready) })
}

func (p *framePump) signalDone() {
	p.doneOnce.Do(func() { close(p.done) })
}

// stop ends a pump the session itself is closing. It does not signal Done:
// Done is the source ending on its own.
func (p *framePump) stop() {
	p.closing.Store(true)
	if p.cancel != nil {
		p.cancel()
	}
	p.mu.Lock()
	if p.err == nil {
		p.err = errCaptureClosed
	}
	p.frame = nil
	p.mu.Unlock()
	p.signalReady()
	p.closeReader()
}

func (p *framePump) snapshot() (*image.RGBA, error) {
	select {
	case <-p.ready:
	case <-p.done:
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.err != nil {
		return nil, p.err
	}
	if p.frame == nil {
		return nil, errNoFrameYet
	}
	dst := image.NewRGBA(p.frame.Rect)
	copy(dst.Pix, p.frame.Pix)
	return dst, nil
}

func (p *framePump) bounds() (int, int, error) {
	img, err := p.snapshot()
	if err != nil {
		return 0, 0, err
	}
	return img.Rect.Dx(), img.Rect.Dy(), nil
}

func (p *framePump) currentErr() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.err
}

func classifyStreamErr(err error, sawFrame bool) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, errCaptureStalled) || errors.Is(err, os.ErrDeadlineExceeded) {
		return errCaptureStalled
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		if sawFrame {
			return desktop.ErrShareStopped
		}
		return errCaptureEnded
	}
	return fmt.Errorf("wayland capture: %w", err)
}
