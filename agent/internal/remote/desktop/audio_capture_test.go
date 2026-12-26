package desktop

import (
	"errors"
	"runtime/debug"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// fakeDevice records the calls it gets. It fails a test when two run at the
// same time, when they come from more than one goroutine, or when one comes
// after the thread was given back.
type fakeDevice struct {
	t       *testing.T
	comHR   uint32
	openErr error
	// at is called on entering each step.
	at func(step string)
	// reads gives the result of read n, counted from 0.
	reads func(n int) (int, *captureError)

	busy  atomic.Bool
	owner string // the goroutine of the first call
	mu    sync.Mutex
	steps []string
	n     int
}

func (d *fakeDevice) step(name string) {
	if !d.busy.CompareAndSwap(false, true) {
		d.t.Errorf("%s while another call runs", name)
	}
	defer d.busy.Store(false)
	d.mu.Lock()
	if d.owner == "" {
		d.owner = goroutine()
	}
	if got := goroutine(); got != d.owner {
		d.t.Errorf("%s on %s, the calls before on %s", name, got, d.owner)
	}
	if slices.Contains(d.steps, "unlock") {
		d.t.Errorf("%s after the thread was given back", name)
	}
	if len(d.steps) == 0 || d.steps[len(d.steps)-1] != name {
		d.steps = append(d.steps, name)
	}
	d.mu.Unlock()
	if d.at != nil {
		d.at(name)
	}
}

// goroutine names the calling goroutine, as "goroutine 12".
func goroutine() string {
	name, _, _ := strings.Cut(string(debug.Stack()), " [")
	return name
}

func (d *fakeDevice) order() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return strings.Join(d.steps, " ")
}

func (d *fakeDevice) lockThread()        { d.step("lock") }
func (d *fakeDevice) initCOM() uint32    { d.step("init"); return d.comHR }
func (d *fakeDevice) open() (int, error) { d.step("open"); return pcmuRate, d.openErr }
func (d *fakeDevice) close()             { d.step("close") }
func (d *fakeDevice) uninitCOM()         { d.step("uninit") }
func (d *fakeDevice) unlockThread()      { d.step("unlock") }
func (d *fakeDevice) read(enc *pcmuEncoder) (int, *captureError) {
	d.step("read")
	n := d.n
	d.n++
	if d.reads == nil {
		return 0, nil
	}
	frames, err := d.reads(n)
	enc.writeSilence(frames)
	return frames, err
}

const wholeLife = "lock init open read close uninit unlock"

func fakeCapture(d *fakeDevice) (c *threadCapturer, ended chan string) {
	c = newThreadCapturer(d)
	c.tick = 50 * time.Microsecond
	return c, make(chan string, 4)
}

// noMoreEnds fails when ended was called again.
func noMoreEnds(t *testing.T, ended chan string) {
	t.Helper()
	select {
	case <-ended:
		t.Fatal("ended was called once too often")
	case <-time.After(20 * time.Millisecond):
	}
}

func await(t *testing.T, what string, c <-chan string) string {
	t.Helper()
	select {
	case s := <-c:
		return s
	case <-time.After(5 * time.Second):
		t.Fatalf("no %s", what)
		return ""
	}
}

func TestCaptureThatEndsByItself(t *testing.T) {
	transient := &captureError{call: "GetBuffer", hr: 0x88890001}
	for _, tc := range []struct {
		name  string
		reads func(n int) (int, *captureError)
		last  int // reads until the end
	}{
		{"the device is gone", func(int) (int, *captureError) { return 0, &captureError{hr: 0x88890004} }, 1},
		{"a buffer that cannot be given back", func(int) (int, *captureError) { return 0, &captureError{hr: 0x88890001, final: true} }, 1},
		{"too many failed reads", func(n int) (int, *captureError) {
			if n == 5 { // one that works starts the count again
				return 0, nil
			}
			return 0, transient
		}, 6 + captureErrorLimit},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := &fakeDevice{t: t, reads: tc.reads}
			c, ended := fakeCapture(d)
			if err := c.Start(func([]byte) {}, func() { ended <- d.order() }); err != nil {
				t.Fatal(err)
			}
			// Everything is released before the end is reported.
			if got := await(t, "end", ended); got != wholeLife {
				t.Fatalf("steps %q, want %q", got, wholeLife)
			}
			if d.n != tc.last {
				t.Fatalf("ended after %d reads, want %d", d.n, tc.last)
			}
			c.Stop()
			c.Stop()
			if got := d.order(); got != wholeLife {
				t.Fatalf("Stop touched the device after its end: %q", got)
			}
			noMoreEnds(t, ended)
		})
	}
}

func TestCaptureStop(t *testing.T) {
	for _, tc := range []struct{ during, steps string }{
		{"lock", "lock init uninit unlock"},
		{"init", "lock init uninit unlock"},
		{"open", "lock init open close uninit unlock"},
		{"read", wholeLife},
	} {
		t.Run("during "+tc.during, func(t *testing.T) {
			d := &fakeDevice{t: t}
			c, ended := fakeCapture(d)
			stopped := make(chan string, 1)
			d.at = func(step string) {
				if step != tc.during || c.stopping() {
					return
				}
				go func() { c.Stop(); stopped <- d.order() }()
				for !c.stopping() {
					time.Sleep(time.Millisecond)
				}
			}
			err := c.Start(func([]byte) {}, func() { ended <- "" })
			if wantErr := tc.during != "read"; wantErr != errors.Is(err, errCaptureStopped) {
				t.Fatalf("Start: %v", err)
			}
			// Stop returned only after the whole life.
			if got := await(t, "end of Stop", stopped); got != tc.steps {
				t.Fatalf("steps %q, want %q", got, tc.steps)
			}
			noMoreEnds(t, ended)
		})
	}
}

// Stop comes while the capture gives everything back because it ended itself.
func TestCaptureStopWhileItEnds(t *testing.T) {
	for _, during := range []string{"close", "uninit", "unlock"} {
		t.Run("during "+during, func(t *testing.T) {
			d := &fakeDevice{t: t, reads: func(int) (int, *captureError) { return 0, &captureError{final: true} }}
			c, ended := fakeCapture(d)
			stopped := make(chan string, 1)
			d.at = func(step string) {
				if step == during {
					go func() { c.Stop(); stopped <- d.order() }()
					for !c.stopping() {
						time.Sleep(time.Millisecond)
					}
				}
			}
			if err := c.Start(func([]byte) {}, func() { ended <- "" }); err != nil {
				t.Fatal(err)
			}
			if got := await(t, "end of Stop", stopped); got != wholeLife {
				t.Fatalf("steps %q, want %q", got, wholeLife)
			}
			noMoreEnds(t, ended)
		})
	}
}

func TestCaptureThatDoesNotStart(t *testing.T) {
	broken := errors.New("no playback device")
	for _, tc := range []struct {
		name  string
		d     *fakeDevice
		err   string
		steps string
	}{
		{"COM fails", &fakeDevice{comHR: 0x8007000E}, "0x8007000E", "lock init unlock"},
		{"opening fails half way", &fakeDevice{openErr: broken}, broken.Error(), "lock init open close uninit unlock"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := tc.d
			d.t = t
			c, ended := fakeCapture(d)
			err := c.Start(func([]byte) {}, func() { ended <- "" })
			if err == nil || !strings.Contains(err.Error(), tc.err) {
				t.Fatalf("Start: %v, want %q", err, tc.err)
			}
			// Start reports it once everything is released.
			if got := d.order(); got != tc.steps {
				t.Fatalf("steps %q, want %q", got, tc.steps)
			}
			c.Stop()
			if got := d.order(); got != tc.steps {
				t.Fatalf("Stop touched a device that is closed: %q", got)
			}
			noMoreEnds(t, ended)
		})
	}
}

func TestCaptureUninitialisesOnlyWhatItInitialised(t *testing.T) {
	for _, tc := range []struct {
		name, steps string
		hr          uint32
	}{
		{"S_OK", wholeLife, 0},
		{"S_FALSE", wholeLife, 1},
		{"RPC_E_CHANGED_MODE", "lock init open read close unlock", 0x80010106},
	} {
		t.Run(tc.name, func(t *testing.T) {
			read := make(chan string, 1)
			d := &fakeDevice{t: t, comHR: tc.hr, reads: func(n int) (int, *captureError) {
				if n == 1 {
					read <- ""
				}
				return 0, nil
			}}
			c, _ := fakeCapture(d)
			if err := c.Start(func([]byte) {}, func() {}); err != nil {
				t.Fatal(err)
			}
			await(t, "read", read)
			c.Stop()
			if got := d.order(); got != tc.steps {
				t.Fatalf("steps %q, want %q", got, tc.steps)
			}
		})
	}
}

func TestCaptureIsUsedOnce(t *testing.T) {
	d := &fakeDevice{t: t}
	c, _ := fakeCapture(d)
	c.Stop() // never started: nothing to wait for
	if err := c.Start(func([]byte) {}, func() {}); err == nil {
		t.Fatal("a stopped capturer started")
	}
	if d.order() != "" {
		t.Fatalf("steps %q, want none", d.order())
	}

	c, _ = fakeCapture(d)
	if err := c.Start(func([]byte) {}, func() {}); err != nil {
		t.Fatal(err)
	}
	defer c.Stop()
	if err := c.Start(func([]byte) {}, func() {}); err == nil {
		t.Fatal("a capturer started twice")
	}
}

// Every packet that waits is read at once, not one with each tick. After the
// last one the capture waits for the next tick.
func TestCaptureReadsAllThatWaits(t *testing.T) {
	d := &fakeDevice{t: t, reads: func(n int) (int, *captureError) {
		if n < 3 {
			return pcmuFrameSize, nil
		}
		return 0, nil
	}}
	c, _ := fakeCapture(d)
	c.tick = 200 * time.Millisecond
	var frames []time.Time
	got := make(chan string, 1)
	if err := c.Start(func(f []byte) {
		if !slices.Equal(f, slices.Repeat([]byte{0xFF}, pcmuFrameSize)) {
			t.Errorf("frame % x is not silence", f)
		}
		if frames = append(frames, time.Now()); len(frames) == 3 {
			got <- ""
		}
	}, func() {}); err != nil {
		t.Fatal(err)
	}
	await(t, "third frame", got)
	time.Sleep(20 * time.Millisecond)
	c.Stop()
	if d.n > 5 {
		t.Fatalf("%d reads for three packets", d.n)
	}
	if d := frames[2].Sub(frames[0]); d > 100*time.Millisecond {
		t.Fatalf("three waiting packets took %v", d)
	}
}
