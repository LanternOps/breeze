package desktop

import (
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/remote/rtcguard"
)

// captureTick is how often the capture is read.
const captureTick = 10 * time.Millisecond

var errCaptureStopped = errors.New("audio capture stopped while it was opening")

// audioDevice is what the platform does for one capture. All of it is called
// on one OS thread, in the order that capture has.
type audioDevice interface {
	lockThread()
	// initCOM returns the HRESULT of CoInitializeEx.
	initCOM() uint32
	// open gives the sample rate. What it got before it failed, close releases.
	open() (rate int, err error)
	// read writes the next packet to enc; 0 frames means that none is waiting.
	read(enc *pcmuEncoder) (frames int, err *captureError)
	// close stops the device and releases every object, the last one first.
	close()
	uninitCOM()
	unlockThread()
}

// captureError is a failed read.
type captureError struct {
	call string
	hr   uint32
	// final: the device cannot be read again after it.
	final bool
}

// threadCapturer is an AudioCapturer whose device lives on one goroutine with
// one OS thread, from the first call to the last. COM objects are never touched
// from another thread, nor after COM was uninitialised.
type threadCapturer struct {
	device audioDevice
	tick   time.Duration

	mu      sync.Mutex
	started bool
	stopped bool
	stop    chan struct{} // closed by the first Stop
	over    chan struct{} // closed when the goroutine has released everything
}

func newThreadCapturer(device audioDevice) *threadCapturer {
	return &threadCapturer{device: device, tick: captureTick, stop: make(chan struct{}), over: make(chan struct{})}
}

func (c *threadCapturer) Start(callback func([]byte), ended func()) error {
	c.mu.Lock()
	if c.started || c.stopped {
		c.mu.Unlock()
		return errors.New("audio capturer already used")
	}
	c.started = true
	c.mu.Unlock()

	opened := make(chan error, 1)
	go rtcguard.Func("audio capture", func() {
		defer close(c.over)
		started, err := c.capture(callback, opened)
		if !started {
			opened <- err
		} else if !c.stopping() {
			ended()
		}
	})()
	return <-opened
}

// Stop signals and waits. The capture's own goroutine releases everything.
func (c *threadCapturer) Stop() {
	c.mu.Lock()
	if !c.stopped {
		c.stopped = true
		close(c.stop)
	}
	started := c.started
	c.mu.Unlock()
	if started {
		<-c.over
	}
}

func (c *threadCapturer) stopping() bool {
	select {
	case <-c.stop:
		return true
	default:
		return false
	}
}

// capture is the whole life of the device. It sends nil to opened once the
// device is open; when it does not get there, started is false.
func (c *threadCapturer) capture(callback func([]byte), opened chan<- error) (started bool, err error) {
	c.device.lockThread()
	defer c.device.unlockThread()

	owed, err := comInitResult(c.device.initCOM())
	if err != nil {
		return false, err
	}
	if owed {
		defer c.device.uninitCOM()
	}
	if c.stopping() {
		return false, errCaptureStopped
	}

	defer c.device.close()
	rate, err := c.device.open()
	if err != nil {
		return false, err
	}
	if c.stopping() {
		return false, errCaptureStopped
	}
	opened <- nil
	c.read(newPCMUEncoder(rate, callback))
	return true, nil
}

// read reads until Stop, or until the device gives no more sound.
func (c *threadCapturer) read(enc *pcmuEncoder) {
	var errs captureErrors
	ticker := time.NewTicker(c.tick)
	defer ticker.Stop()
	for {
		select {
		case <-c.stop:
			return
		case <-ticker.C:
		}
		for !c.stopping() {
			frames, err := c.device.read(enc)
			if err != nil {
				if err.final || errs.failed(err.hr) {
					slog.Warn("Audio capture lost, stopping it", "call", err.call, "hr", fmt.Sprintf("0x%08X", err.hr))
					return
				}
				slog.Debug("Audio capture: a read failed", "call", err.call, "hr", fmt.Sprintf("0x%08X", err.hr))
				break // again on the next tick
			}
			errs.read()
			if frames == 0 {
				break
			}
		}
	}
}

// comInitResult tells what a CoInitializeEx result means for its thread:
// whether COM can be used, and whether CoUninitialize is owed.
func comInitResult(hr uint32) (owed bool, err error) {
	const changedMode = 0x80010106 // RPC_E_CHANGED_MODE
	switch {
	case hr == changedMode: // initialised by someone else, for another apartment
		return false, nil
	case int32(hr) < 0:
		return false, fmt.Errorf("CoInitializeEx failed: 0x%08X", hr)
	default: // S_OK, and S_FALSE: initialised before, and counted once more
		return true, nil
	}
}
