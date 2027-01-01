package wayland

import (
	"io"
	"strings"
	"sync/atomic"
	"testing"
)

type trackClose struct {
	r      io.Reader
	closes atomic.Int32
}

func (t *trackClose) Read(p []byte) (int, error) { return t.r.Read(p) }

func (t *trackClose) Close() error {
	t.closes.Add(1)
	return nil
}

func TestDrainPipelineLogClosesReader(t *testing.T) {
	tr := &trackClose{r: strings.NewReader("pipeline warning\n")}
	drainPipelineLog(tr)
	if tr.closes.Load() != 1 {
		t.Fatalf("closes = %d, want 1", tr.closes.Load())
	}
}

func TestOnceReadCloserClosesOnce(t *testing.T) {
	tr := &trackClose{r: strings.NewReader("")}
	o := &onceReadCloser{r: tr, c: tr}
	if err := o.Close(); err != nil {
		t.Fatal(err)
	}
	if err := o.Close(); err != nil {
		t.Fatal(err)
	}
	drainPipelineLog(o)
	if tr.closes.Load() != 1 {
		t.Fatalf("closes = %d, want 1", tr.closes.Load())
	}
}
