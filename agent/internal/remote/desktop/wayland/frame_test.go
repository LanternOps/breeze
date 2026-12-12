package wayland

import (
	"context"
	"errors"
	"image"
	"io"
	"math/bits"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/remote/desktop"
)

func TestHostileFrameSizeIsRejectedBeforeAllocation(t *testing.T) {
	if _, err := frameByteSize(1_000_000, 1_000_000); err == nil {
		t.Fatal("a million-by-million frame must be rejected")
	}
	if _, err := frameByteSize(0, 10); err == nil {
		t.Fatal("a zero dimension must be rejected")
	}
	if _, err := frameByteSize(-1, 10); err == nil {
		t.Fatal("a negative dimension must be rejected")
	}
	if bits.UintSize >= 64 {
		w := int(uint64(1) << 32)
		if _, err := frameByteSize(w, w); err == nil {
			t.Fatal("dimensions whose product overflows int64 must be rejected")
		}
	}
	n, err := frameByteSize(7680, 4320)
	if err != nil || n != 7680*4320*4 {
		t.Fatalf("8K frame = %d, %v; want %d bytes", n, err, 7680*4320*4)
	}
	if _, err := startFramePump(context.Background(), io.NopCloser(emptyReader{}), 1_000_000, 1_000_000, time.Second); err == nil {
		t.Fatal("startFramePump allocated a hostile frame")
	}
}

type emptyReader struct{}

func (emptyReader) Read([]byte) (int, error) { return 0, io.EOF }

// gateReader yields one payload and then blocks until Close.
type gateReader struct {
	data []byte
	off  int
	stop chan struct{}
	once sync.Once
}

func newGateReader(data []byte) *gateReader {
	return &gateReader{data: data, stop: make(chan struct{})}
}

func (g *gateReader) Read(p []byte) (int, error) {
	if g.off < len(g.data) {
		n := copy(p, g.data[g.off:])
		g.off += n
		return n, nil
	}
	<-g.stop
	return 0, io.EOF
}

func (g *gateReader) Close() error {
	g.once.Do(func() { close(g.stop) })
	return nil
}

func solidFrame(w, h int, fill byte) []byte {
	buf := make([]byte, w*h*4)
	for i := range buf {
		buf[i] = fill
	}
	return buf
}

func TestWaylandBackend_StalledPeerDropsTheLastFrame(t *testing.T) {
	frame := solidFrame(2, 2, 0xAB)
	r := newGateReader(frame)
	pump, err := startFramePump(context.Background(), r, 2, 2, 40*time.Millisecond)
	if err != nil {
		t.Fatal(err)
	}
	defer pump.stop()
	select {
	case <-pump.done:
	case <-time.After(time.Second):
		t.Fatal("stalled peer did not end the share")
	}
	img, err := pump.snapshot()
	if img != nil || !errors.Is(err, errCaptureStalled) {
		t.Fatalf("snapshot = %v, %v; a stalled peer must not keep serving the last frame", img, err)
	}
}

func TestStreamEndAfterAFrameIsShareStopped(t *testing.T) {
	r := io.NopCloser(&memReader{data: solidFrame(2, 2, 1)})
	pump, err := startFramePump(context.Background(), r, 2, 2, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer pump.stop()
	select {
	case <-pump.done:
	case <-time.After(time.Second):
		t.Fatal("peer close did not end the share")
	}
	img, err := pump.snapshot()
	if img != nil || !errors.Is(err, desktop.ErrShareStopped) {
		t.Fatalf("snapshot = %v, %v; want ErrShareStopped and no frame", img, err)
	}
}

func TestStreamEndBeforeAFrameIsNotAShare(t *testing.T) {
	pump, err := startFramePump(context.Background(), io.NopCloser(emptyReader{}), 2, 2, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer pump.stop()
	select {
	case <-pump.done:
	case <-time.After(time.Second):
		t.Fatal("empty peer did not end the share")
	}
	_, err = pump.snapshot()
	if errors.Is(err, desktop.ErrShareStopped) || errors.Is(err, errCaptureStalled) {
		t.Fatalf("err = %v, want a capture-ended error", err)
	}
	if err == nil {
		t.Fatal("empty peer returned a frame")
	}
}

type memReader struct {
	data []byte
	off  int
}

func (m *memReader) Read(p []byte) (int, error) {
	if m.off >= len(m.data) {
		return 0, io.EOF
	}
	n := copy(p, m.data[m.off:])
	m.off += n
	return n, nil
}

func TestSnapshotCopiesTheFrame(t *testing.T) {
	frame := solidFrame(2, 2, 7)
	r := newGateReader(append(frame, frame...)) // two frames, then block
	pump, err := startFramePump(context.Background(), r, 2, 2, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer pump.stop()
	select {
	case <-pump.ready:
	case <-time.After(time.Second):
		t.Fatal("first frame did not arrive")
	}
	img, err := pump.snapshot()
	if err != nil || img == nil || img.Pix[0] != 7 {
		t.Fatalf("snapshot = %v, %v", img, err)
	}
	img.Pix[0] = 0
	again, err := pump.snapshot()
	if err != nil || again.Pix[0] != 7 {
		t.Fatalf("caller mutation leaked into the pump: %v %v", again, err)
	}
	if again.Rect != image.Rect(0, 0, 2, 2) {
		t.Fatalf("bounds = %v", again.Rect)
	}
}
