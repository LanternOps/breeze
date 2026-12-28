package desktop

import (
	"bytes"
	"errors"
	"fmt"
	"image"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
)

// These tests run the real capture loops in a synctest bubble and count what
// reaches the viewer: the frames written to the RTP stream of the video track.

type sentFrame struct {
	at  time.Time
	key bool
	px  byte // first pixel byte of the encoded picture
	n   int  // bytes
}

func (f sentFrame) String() string {
	return fmt.Sprintf("{%s key=%v picture=%d}", f.at.Format("05.000"), f.key, f.px)
}

// frameSink is the RTP stream of a bound track.
type frameSink struct {
	mu     sync.Mutex
	frames []sentFrame
	fail   bool
}

func (k *frameSink) WriteRTP(h *rtp.Header, payload []byte) (int, error) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.fail {
		return 0, errors.New("stream closed")
	}
	nal, px := payload[0], payload[1]
	if nal&0x1f == 28 { // FU-A: one frame in several packets
		if payload[1]&0x80 == 0 {
			if n := len(k.frames); n > 0 {
				k.frames[n-1].n += len(payload)
			}
			return len(payload), nil
		}
		nal, px = payload[1], payload[2]
	}
	k.frames = append(k.frames, sentFrame{at: time.Now(), key: nal&0x1f == 5, px: px, n: len(payload)})
	return len(payload), nil
}
func (k *frameSink) Write(b []byte) (int, error) { return len(b), nil }
func (k *frameSink) setFail(v bool) {
	k.mu.Lock()
	k.fail = v
	k.mu.Unlock()
}

// take returns the frames since the last take.
func (k *frameSink) take() []sentFrame {
	k.mu.Lock()
	defer k.mu.Unlock()
	f := k.frames
	k.frames = nil
	return f
}

type sinkBinding struct{ sink *frameSink }

func (b sinkBinding) CodecParameters() []webrtc.RTPCodecParameters {
	return []webrtc.RTPCodecParameters{{
		RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH264, ClockRate: 90000},
		PayloadType:        102,
	}}
}
func (b sinkBinding) HeaderExtensions() []webrtc.RTPHeaderExtensionParameter { return nil }
func (b sinkBinding) SSRC() webrtc.SSRC                                      { return 1 }
func (b sinkBinding) SSRCRetransmission() webrtc.SSRC                        { return 0 }
func (b sinkBinding) SSRCForwardErrorCorrection() webrtc.SSRC                { return 0 }
func (b sinkBinding) WriteStream() webrtc.TrackLocalWriter                   { return b.sink }
func (b sinkBinding) ID() string                                             { return "sink" }
func (b sinkBinding) RTCPReader() interceptor.RTCPReader                     { return nil }

// fakeScreen is a capturer without optional interfaces, as on Linux: every
// capture returns the current picture.
type fakeScreen struct {
	mu        sync.Mutex
	w, h      int
	px        byte
	dirty     bool // DXGI: there is a picture that was not delivered yet
	tight     bool
	noRepaint bool // DXGI: a desktop without windows, a repaint changes nothing
	slow      time.Duration
	acquired  bool // a texture was delivered and not released
	dead      bool
	busy      bool
	closed    int
	closedBad bool // closed while capturing
}

func newFakeScreen(px byte) *fakeScreen {
	return &fakeScreen{w: 16, h: 16, px: px, dirty: true, tight: true}
}

func (c *fakeScreen) set(f func()) { c.mu.Lock(); f(); c.mu.Unlock() }
func (c *fakeScreen) draw(px byte) { c.set(func() { c.px = px; c.dirty = true }) }
func (c *fakeScreen) picture() *image.RGBA {
	img := image.NewRGBA(image.Rect(0, 0, c.w, c.h))
	for i := range img.Pix {
		img.Pix[i] = c.px
	}
	return img
}
func (c *fakeScreen) Capture() (*image.RGBA, error) {
	c.set(func() { c.busy = true })
	c.mu.Lock()
	slow := c.slow
	c.mu.Unlock()
	time.Sleep(time.Millisecond + slow)
	c.mu.Lock()
	defer c.mu.Unlock()
	c.busy = false
	if c.dead {
		return nil, errors.New("display gone")
	}
	c.dirty = false
	return c.picture(), nil
}
func (c *fakeScreen) CaptureRegion(int, int, int, int) (*image.RGBA, error) { return c.Capture() }
func (c *fakeScreen) GetScreenBounds() (int, int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.w, c.h, nil
}
func (c *fakeScreen) Close() error {
	c.set(func() { c.closed++; c.closedBad = c.closedBad || c.busy })
	return nil
}
func (c *fakeScreen) IsBGRA() bool { return true }

// fakeDXGI delivers each picture once and then "no new frame".
type fakeDXGI struct{ *fakeScreen }

func (c fakeDXGI) TightLoop() bool { c.mu.Lock(); defer c.mu.Unlock(); return c.tight }
func (c fakeDXGI) next() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	d := c.dirty || !c.tight
	c.dirty = false
	return d
}
func (c fakeDXGI) Capture() (*image.RGBA, error) {
	if !c.next() {
		time.Sleep(16 * time.Millisecond) // AcquireNextFrame's timeout
		return nil, nil
	}
	return c.fakeScreen.Capture()
}

// fakeGPU delivers textures; the handle is the pixel value.
type fakeGPU struct{ fakeDXGI }

func (c fakeGPU) CaptureTexture() (uintptr, error) {
	if !c.next() {
		time.Sleep(16 * time.Millisecond)
		return 0, nil
	}
	c.mu.Lock()
	slow, px, bad := c.slow, c.px, c.acquired
	c.acquired = true
	c.mu.Unlock()
	if bad {
		return 0, errors.New("previous DXGI frame not released")
	}
	time.Sleep(slow)
	return uintptr(px), nil
}
func (c fakeGPU) ReleaseTexture()          { c.set(func() { c.acquired = false }) }
func (c fakeGPU) GetD3D11Device() uintptr  { return uintptr(c.px) }
func (c fakeGPU) GetD3D11Context() uintptr { return uintptr(c.px) }

// fakeLatest is a capturer like macOS's stream: Capture returns nil while the
// screen is still, CaptureLatest the retained picture.
type fakeLatest struct{ fakeDXGI }

func (c fakeLatest) TightLoop() bool { return false }
func (c fakeLatest) Capture() (*image.RGBA, error) {
	c.mu.Lock()
	d := c.dirty
	c.dirty = false
	c.mu.Unlock()
	if !d {
		return nil, nil
	}
	return c.fakeScreen.Capture()
}
func (c fakeLatest) CaptureLatest() (*image.RGBA, error) { return c.fakeScreen.Capture() }

// fakeH264 returns one IDR or P slice per picture, `hold` pictures late, and
// swallows the next `drop` pictures like a rate control that skips frames.
type fakeH264 struct {
	stubEncoder
	mu      sync.Mutex
	gpu     bool
	w, h    int
	key     bool
	forced  int
	hold    int
	drop    int
	stalled bool
	device  uintptr
	setDims int
	queue   [][]byte
	keySize int // bytes of a keyframe, if not 0
	encodes int
	last    byte // the picture given in last, 0 for none
}

func (e *fakeH264) encode(px byte) ([]byte, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.last = px
	e.encodes++
	if e.stalled {
		return nil, nil
	}
	if e.drop > 0 {
		e.drop--
		e.key = false
		return nil, nil
	}
	nal := byte(0x41)
	if e.key {
		nal, e.key = 0x65, false
	}
	pic := []byte{0, 0, 0, 1, nal, px, px, px}
	if nal == 0x65 && e.keySize > len(pic) {
		pic = append(pic, bytes.Repeat([]byte{px | 0x80}, e.keySize-len(pic))...)
	}
	e.queue = append(e.queue, pic)
	if len(e.queue) <= e.hold {
		return nil, nil
	}
	out := e.queue[0]
	e.queue = e.queue[1:]
	return out, nil
}
func (e *fakeH264) Encode(frame []byte) ([]byte, error) {
	e.mu.Lock()
	w, h := e.w, e.h
	e.mu.Unlock()
	if _, err := FitRGBAFrame(frame, w, h); err != nil {
		return nil, err
	}
	return e.encode(frame[0])
}
func (e *fakeH264) EncodeTexture(tex uintptr) ([]byte, error) { return e.encode(byte(tex)) }
func (e *fakeH264) SupportsGPUInput() bool                    { e.mu.Lock(); defer e.mu.Unlock(); return e.gpu }
func (e *fakeH264) SetDimensions(w, h int) error {
	e.mu.Lock()
	e.w, e.h = w, h
	e.setDims++
	e.mu.Unlock()
	return nil
}
func (e *fakeH264) SetD3D11Device(dev, _ uintptr) { e.mu.Lock(); e.device = dev; e.mu.Unlock() }
func (e *fakeH264) ForceKeyframe() error {
	e.mu.Lock()
	e.key = true
	e.forced++
	e.mu.Unlock()
	return nil
}

// loopKind is one way through the capture loops.
type loopKind struct {
	name string
	cap  func(*fakeScreen) ScreenCapturer
	gpu  bool
}

var loopKinds = []loopKind{
	{"ticker", func(c *fakeScreen) ScreenCapturer { return c }, false},
	{"ticker, still screen gives no frame", func(c *fakeScreen) ScreenCapturer { return fakeLatest{fakeDXGI{c}} }, false},
	{"DXGI, CPU branch", func(c *fakeScreen) ScreenCapturer { return fakeDXGI{c} }, false},
	{"DXGI, GPU branch", func(c *fakeScreen) ScreenCapturer { return fakeGPU{fakeDXGI{c}} }, true},
}

type freshRig struct {
	t        *testing.T
	s        *Session
	kind     loopKind
	screen   *fakeScreen
	enc      *fakeH264
	sink     *frameSink
	loop     chan struct{}
	repaints int
}

// newFreshRig builds a streaming session; its loop is not started yet. Must run
// in a synctest bubble.
func newFreshRig(t *testing.T, kind loopKind) *freshRig {
	t.Helper()
	r := &freshRig{t: t, kind: kind, screen: newFakeScreen(1), sink: &frameSink{}, enc: &fakeH264{gpu: kind.gpu}}
	ve := &VideoEncoder{backend: r.enc}
	if err := ve.SetDimensions(16, 16); err != nil {
		t.Fatal(err)
	}
	cap := kind.cap(r.screen)
	s := &Session{
		id: "fresh", isActive: true, done: make(chan struct{}),
		capturer: cap, cursorSource: cap,
		captureCap: cap, captureW: 16, captureH: 16,
		metrics: newStreamMetrics(), differ: newFrameDiffer(), encoderPF: PixelFormatBGRA,
		inputHandler: NewSafeInput(&workerRecorder{}, "fresh"),
	}
	s.encoder.Store(ve)
	track, err := webrtc.NewTrackLocalStaticSample(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH264}, "video", "fresh")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := track.Bind(sinkBinding{r.sink}); err != nil {
		t.Fatal(err)
	}
	s.videoTrack = track
	r.s = s

	prev := requestDesktopRepaint
	requestDesktopRepaint = func() {
		s.mu.RLock()
		cur := s.capturer
		s.mu.RUnlock()
		scr := screenOf(cur)
		scr.set(func() {
			r.repaints++
			if !scr.noRepaint {
				scr.dirty = true
			}
		})
	}
	t.Cleanup(func() { requestDesktopRepaint = prev })
	// A real encoder has its own threads: on macOS, VideoToolbox calls back from
	// outside the synctest bubble, and that ends the test process.
	useHardwareEncoders(t)
	return r
}

// useHardwareEncoders replaces the hardware encoders of this machine.
func useHardwareEncoders(t *testing.T, factories ...taggedFactory) {
	t.Helper()
	hardwareFactoriesMu.Lock()
	defer hardwareFactoriesMu.Unlock()
	prev := hardwareFactories
	hardwareFactories = factories
	t.Cleanup(func() {
		hardwareFactoriesMu.Lock()
		defer hardwareFactoriesMu.Unlock()
		hardwareFactories = prev
	})
}

func (c *fakeScreen) screen() *fakeScreen { return c }

func screenOf(c ScreenCapturer) *fakeScreen { return c.(interface{ screen() *fakeScreen }).screen() }

// start runs the loop on a still screen until the first pictures are out and
// the idle tracking of the DXGI loop has settled.
func (r *freshRig) start() {
	r.loop = make(chan struct{})
	go func() { defer close(r.loop); r.s.captureLoop() }()
	time.Sleep(10 * time.Second)
	if len(r.sink.take()) == 0 {
		r.t.Fatal("no first picture")
	}
}

// stop ends the session the way StopWithReason does for the capture side.
func (r *freshRig) stop() {
	close(r.s.done)
	<-r.loop
	r.screen.set(func() {
		if r.screen.acquired {
			r.t.Error("a texture was not released")
		}
	})
	r.s.doCleanup()
}

func (r *freshRig) request() { r.s.handleControlMessage([]byte(`{"type":"request_keyframe"}`)) }

func eachLoop(t *testing.T, f func(t *testing.T, r *freshRig)) {
	for _, k := range loopKinds {
		t.Run(k.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) { f(t, newFreshRig(t, k)) })
		})
	}
}

func keyframes(f []sentFrame) (n int) {
	for _, x := range f {
		if x.key {
			n++
		}
	}
	return n
}

func TestStillScreenSendsNothingUnasked(t *testing.T) {
	eachLoop(t, func(t *testing.T, r *freshRig) {
		r.start()
		time.Sleep(10 * time.Second)
		if got := r.sink.take(); len(got) != 0 {
			t.Errorf("%d frames in 10 s of a still screen, want 0", len(got))
		}
		r.stop()
	})
}

func TestRequestOnStillScreenSendsOneKeyframe(t *testing.T) {
	eachLoop(t, func(t *testing.T, r *freshRig) {
		r.start()
		asked := time.Now()
		r.request()
		time.Sleep(10 * time.Second)
		got := r.sink.take()
		if len(got) != 1 || !got[0].key || got[0].px != 1 {
			t.Errorf("frames = %+v, want one keyframe of the current picture", got)
			r.stop()
			return
		}
		if d := got[0].at.Sub(asked); d > 200*time.Millisecond {
			t.Errorf("answered after %v", d)
		}
		r.stop()
	})
}

func TestManyRequestsFoldIntoTwoKeyframes(t *testing.T) {
	eachLoop(t, func(t *testing.T, r *freshRig) {
		r.start()
		for range 10 {
			r.request()
			time.Sleep(10 * time.Millisecond)
		}
		time.Sleep(10 * time.Second)
		got := r.sink.take()
		if len(got) != 2 || keyframes(got) != 2 {
			t.Errorf("ten requests in 100 ms sent %+v, want two keyframes", got)
			r.stop()
			return
		}
		if d := got[1].at.Sub(got[0].at); d < 500*time.Millisecond || d > 700*time.Millisecond {
			t.Errorf("second keyframe %v after the first, want about 500 ms", d)
		}
		r.stop()
	})
}

// A viewer that asks all the time gets at most two keyframes a second.
func TestConstantRequestsStayAtTwoKeyframesASecond(t *testing.T) {
	eachLoop(t, func(t *testing.T, r *freshRig) {
		r.start()
		for range 500 { // 10 s
			r.request()
			time.Sleep(20 * time.Millisecond)
		}
		got := r.sink.take()
		if n := len(got); n < 15 || n > 21 {
			t.Errorf("%d frames in 10 s, want about 20 and not more than 21", n)
		}
		for i := 1; i < len(got); i++ {
			if d := got[i].at.Sub(got[i-1].at); d < 499*time.Millisecond {
				t.Errorf("keyframes %v apart", d)
			}
		}
		r.stop()
	})
}

// The cached encoded frame is never the answer: the picture is encoded anew.
func TestRequestAnswersWithTheCurrentPicture(t *testing.T) {
	eachLoop(t, func(t *testing.T, r *freshRig) {
		r.start()
		r.screen.draw(9)
		time.Sleep(3 * time.Second)
		r.sink.take()
		r.request()
		time.Sleep(3 * time.Second)
		if got := r.sink.take(); len(got) != 1 || !got[0].key || got[0].px != 9 {
			t.Errorf("frames = %+v, want one keyframe of picture 9", got)
		}
		r.stop()
	})
}

// An encoder that drops the marked frame, or gives it out late, still answers.
func TestRequestIsDoneOnlyWhenAKeyframeWasWritten(t *testing.T) {
	for name, tune := range map[string]func(*fakeH264){
		"drops the marked frame": func(e *fakeH264) { e.drop = 1 },
		"holds two frames":       func(e *fakeH264) { e.hold = 2 },
	} {
		t.Run(name, func(t *testing.T) {
			eachLoop(t, func(t *testing.T, r *freshRig) {
				r.start()
				r.enc.mu.Lock()
				tune(r.enc)
				r.enc.mu.Unlock()
				r.request()
				time.Sleep(10 * time.Second)
				if got := r.sink.take(); keyframes(got) != 1 {
					t.Errorf("frames = %+v, want one keyframe", got)
				}
				r.stop()
			})
		})
	}
}

// Nothing comes out of the encoder: the request ends after a second, and the
// next one works again.
func TestRequestThatCannotBeAnsweredIsGivenUp(t *testing.T) {
	eachLoop(t, func(t *testing.T, r *freshRig) {
		r.start()
		setStalled := func(v bool) { r.enc.mu.Lock(); r.enc.stalled = v; r.enc.mu.Unlock() }
		setStalled(true)
		r.enc.mu.Lock()
		before := r.enc.forced
		r.enc.mu.Unlock()
		r.request()
		time.Sleep(5 * time.Second)
		setStalled(false)
		time.Sleep(10 * time.Second)
		if got := r.sink.take(); len(got) != 0 {
			t.Errorf("a request given up still sent %+v", got)
		}
		r.enc.mu.Lock()
		if n := r.enc.forced - before; n < 2 || n > 5 {
			t.Errorf("keyframe marked %d times in the second of the request", n)
		}
		r.enc.mu.Unlock()
		r.request()
		time.Sleep(time.Second)
		if got := r.sink.take(); keyframes(got) != 1 {
			t.Errorf("next request sent %+v, want one keyframe", got)
		}
		r.stop()
	})
}

// GPU branch on a desktop where a repaint brings no frame: the tries end.
func TestRepaintsForARequestAreLimited(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newFreshRig(t, loopKinds[3])
		r.start()
		r.screen.set(func() { r.screen.noRepaint = true; r.repaints = 0 })
		r.request()
		time.Sleep(10 * time.Second)
		r.stop()
		if r.repaints < 3 || r.repaints > 5 {
			t.Errorf("%d repaints for one request, want about 4", r.repaints)
		}
	})
}

// A write that fails does not count as an answer.
func TestRequestSurvivesAFailedWrite(t *testing.T) {
	eachLoop(t, func(t *testing.T, r *freshRig) {
		r.start()
		r.sink.setFail(true)
		r.request()
		time.Sleep(300 * time.Millisecond)
		r.sink.setFail(false)
		time.Sleep(5 * time.Second)
		if got := r.sink.take(); keyframes(got) != 1 {
			t.Errorf("frames = %+v, want one keyframe", got)
		}
		r.stop()
	})
}

// A request while the session is paused waits for it to be active.
func TestRequestWhilePausedIsAnsweredAfterwards(t *testing.T) {
	eachLoop(t, func(t *testing.T, r *freshRig) {
		r.start()
		setActive := func(v bool) { r.s.mu.Lock(); r.s.isActive = v; r.s.mu.Unlock() }
		setActive(false)
		r.request()
		time.Sleep(2 * time.Second)
		if got := r.sink.take(); len(got) != 0 {
			t.Errorf("paused session sent %+v", got)
		}
		setActive(true)
		time.Sleep(2 * time.Second)
		if got := r.sink.take(); len(got) != 1 || !got[0].key {
			t.Errorf("frames = %+v, want one keyframe", got)
		}
		r.stop()
	})
}

// A request before the peer connection is up is answered by the first frame.
func TestRequestBeforeStreamingStarts(t *testing.T) {
	eachLoop(t, func(t *testing.T, r *freshRig) {
		r.request()
		time.Sleep(5 * time.Second) // not connected yet
		r.loop = make(chan struct{})
		go func() { defer close(r.loop); r.s.captureLoop() }()
		time.Sleep(5 * time.Second)
		if got := r.sink.take(); len(got) == 0 || !got[0].key || keyframes(got) != 1 {
			t.Errorf("frames = %+v, want them to begin with the only keyframe", got)
		}
		r.stop()
	})
}

func TestPictureLossOnStillScreenSendsAKeyframe(t *testing.T) {
	for name, pkt := range map[string]rtcp.Packet{
		"PLI": &rtcp.PictureLossIndication{}, "FIR": &rtcp.FullIntraRequest{},
	} {
		t.Run(name, func(t *testing.T) {
			eachLoop(t, func(t *testing.T, r *freshRig) {
				r.start()
				var pli pliLimiter
				r.s.answerPictureLoss([]rtcp.Packet{&rtcp.ReceiverReport{}}, &pli)
				time.Sleep(time.Second)
				if got := r.sink.take(); len(got) != 0 {
					t.Errorf("a receiver report sent %+v", got)
				}
				for range 10 {
					r.s.answerPictureLoss([]rtcp.Packet{pkt}, &pli)
					time.Sleep(10 * time.Millisecond)
				}
				time.Sleep(5 * time.Second)
				if got := r.sink.take(); len(got) != 2 || keyframes(got) != 2 {
					t.Errorf("frames = %+v, want two keyframes", got)
				}
				r.stop()
			})
		})
	}
}

func TestPLILimiter(t *testing.T) {
	t0 := time.Unix(100, 0)
	a, b := &VideoEncoder{}, &VideoEncoder{}
	var l pliLimiter
	for _, tc := range []struct {
		at   time.Duration
		enc  *VideoEncoder
		want time.Duration
	}{
		{0, a, 0},
		{100 * time.Millisecond, a, 500 * time.Millisecond},
		{400 * time.Millisecond, a, 500 * time.Millisecond},
		{450 * time.Millisecond, b, 450 * time.Millisecond}, // new encoder
		{600 * time.Millisecond, b, 950 * time.Millisecond},
		{950 * time.Millisecond, b, 950 * time.Millisecond},
	} {
		if got := l.due(t0.Add(tc.at), tc.enc).Sub(t0); got != tc.want {
			t.Errorf("PLI at %v is due at %v, want %v", tc.at, got, tc.want)
		}
	}
}

func TestRequestFreshFrameKeepsTheEarliest(t *testing.T) {
	s := &Session{}
	t0 := time.Unix(100, 0)
	for _, at := range []time.Duration{5, 2, 7} {
		s.requestFreshFrame(t0.Add(at * time.Second))
	}
	if s.takeFreshFrameRequest(t0.Add(time.Second)) {
		t.Fatal("taken before it is due")
	}
	if !s.takeFreshFrameRequest(t0.Add(2*time.Second)) || s.takeFreshFrameRequest(t0.Add(time.Hour)) {
		t.Fatal("want it taken once, at the earliest time")
	}
}

// switchTo runs the control handler's monitor switch to a new still screen.
func (r *freshRig) switchTo(kind loopKind, px byte, w, h int) *fakeScreen {
	r.t.Helper()
	scr := newFakeScreen(px)
	scr.w, scr.h = w, h
	prev := openDisplayCapturer
	openDisplayCapturer = func(CaptureConfig) (ScreenCapturer, error) { return kind.cap(scr), nil }
	defer func() { openDisplayCapturer = prev }()
	r.s.switchMonitor(1)
	return scr
}

func wantClosedOutsideCapture(t *testing.T, name string, c *fakeScreen) {
	t.Helper()
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed != 1 || c.closedBad {
		t.Errorf("%s: closed %d times (during a capture: %v), want once, outside one", name, c.closed, c.closedBad)
	}
}

func wantResends(t *testing.T, got []sentFrame, from time.Time, px byte, slots ...time.Duration) {
	t.Helper()
	if len(got) != len(slots) {
		t.Errorf("%d frames after the switch (%+v), want %d", len(got), got, len(slots))
		return
	}
	if !got[0].key {
		t.Error("first frame of the new monitor is no keyframe")
	}
	for i, f := range got {
		if d := f.at.Sub(from) - slots[i]; d < 0 || d > 100*time.Millisecond || f.px != px {
			t.Errorf("frame %d: picture %d at %v, want picture %d at about %v", i, f.px, f.at.Sub(from), px, slots[i])
		}
	}
}

const ms = time.Millisecond

func TestMonitorSwitchSendsThePictureAgain(t *testing.T) {
	eachLoop(t, func(t *testing.T, r *freshRig) {
		r.start()
		from := time.Now()
		next := r.switchTo(r.kind, 2, 32, 24)
		time.Sleep(time.Second)
		wantClosedOutsideCapture(t, "old capturer", r.screen) // long before the session ends
		time.Sleep(9 * time.Second)
		wantResends(t, r.sink.take(), from, 2, 0, 400*ms, 800*ms, 1200*ms)
		if w, h := r.s.encoder.Load().Dimensions(); w != 32 || h != 24 {
			t.Errorf("encoder at %dx%d, want 32x24", w, h)
		}
		r.enc.mu.Lock()
		if r.enc.setDims != 2 { // start, switch
			t.Errorf("encoder size set %d times, want 2", r.enc.setDims)
		}
		r.enc.mu.Unlock()
		r.stop()
		wantClosedOutsideCapture(t, "new capturer", next)
	})
}

// The other monitor shows the very same picture at the same size.
func TestMonitorSwitchToAnIdenticalPicture(t *testing.T) {
	eachLoop(t, func(t *testing.T, r *freshRig) {
		r.start()
		from := time.Now()
		r.switchTo(r.kind, 1, 16, 16)
		time.Sleep(10 * time.Second)
		wantResends(t, r.sink.take(), from, 1, 0, 400*ms, 800*ms, 1200*ms)
		r.stop()
	})
}

// The times count from monitor_switched, also when the swap is taken late.
func TestMonitorResendCountsFromTheMessage(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newFreshRig(t, loopKinds[0])
		r.start()
		// The message goes out 300 ms after the capturer is swapped.
		prev := applySessionDisplayOffset
		applySessionDisplayOffset = func(InputHandler, int, *atomic.Int32, *atomic.Int32) { time.Sleep(300 * ms) }
		defer func() { applySessionDisplayOffset = prev }()
		r.switchTo(r.kind, 2, 16, 16)
		sent := time.Now()
		time.Sleep(10 * time.Second)
		got := r.sink.take()
		got = slices.DeleteFunc(got, func(f sentFrame) bool { return f.at.Before(sent) })
		if len(got) > 0 {
			got[0].key = true // the keyframe went out with the swap
		}
		wantResends(t, got, sent, 2, 0, 400*ms, 800*ms, 1200*ms)
		r.stop()
	})
}

// A monitor with movement gets no extra frames.
func TestMonitorSwitchToAMovingScreenAddsNoFrames(t *testing.T) {
	eachLoop(t, func(t *testing.T, r *freshRig) {
		r.start()
		scr := r.switchTo(r.kind, 2, 16, 16)
		for i := range 40 { // 2 s
			time.Sleep(50 * ms)
			scr.draw(byte(3 + i))
		}
		time.Sleep(3 * time.Second)
		if got := r.sink.take(); len(got) < 41 || len(got) > 42 {
			t.Errorf("%d frames for 41 pictures", len(got))
		}
		r.stop()
	})
}

func TestTwoMonitorSwitchesInQuickSuccession(t *testing.T) {
	for _, gap := range []time.Duration{0, 5 * ms, 600 * ms} {
		t.Run(gap.String(), func(t *testing.T) {
			eachLoop(t, func(t *testing.T, r *freshRig) {
				r.start()
				mid := r.switchTo(r.kind, 2, 32, 24)
				time.Sleep(gap)
				r.sink.take()
				from := time.Now()
				last := r.switchTo(r.kind, 3, 24, 16)
				time.Sleep(10 * time.Second)
				got := slices.DeleteFunc(r.sink.take(), func(f sentFrame) bool { return f.px == 2 })
				wantResends(t, got, from, 3, 0, 400*ms, 800*ms, 1200*ms)
				wantClosedOutsideCapture(t, "first", r.screen)
				wantClosedOutsideCapture(t, "second", mid)
				if w, h := r.s.encoder.Load().Dimensions(); w != 24 || h != 16 {
					t.Errorf("encoder at %dx%d, want 24x16", w, h)
				}
				r.stop()
				wantClosedOutsideCapture(t, "third", last)
			})
		})
	}
}

// The new monitor changes its resolution while the picture is being re-sent.
func TestMonitorSwitchDuringAResolutionChange(t *testing.T) {
	eachLoop(t, func(t *testing.T, r *freshRig) {
		r.start()
		r.screen.set(func() { r.screen.w, r.screen.h, r.screen.dirty = 20, 20, true })
		scr := r.switchTo(r.kind, 2, 32, 24)
		time.Sleep(500 * ms)
		scr.set(func() { scr.w, scr.h, scr.px, scr.dirty = 24, 16, 5, true })
		time.Sleep(10 * time.Second)
		got := r.sink.take()
		if len(got) < 4 || len(got) > 6 || got[len(got)-1].px != 5 || !got[0].key {
			t.Errorf("frames = %+v", got)
		}
		if w, h := r.s.encoder.Load().Dimensions(); w != 24 || h != 16 {
			t.Errorf("encoder at %dx%d, want 24x16", w, h)
		}
		r.stop()
		wantClosedOutsideCapture(t, "old capturer", r.screen)
	})
}

func TestSessionEndsWhileThePictureIsResent(t *testing.T) {
	for _, after := range []time.Duration{0, 500 * ms} {
		t.Run(after.String(), func(t *testing.T) {
			eachLoop(t, func(t *testing.T, r *freshRig) {
				r.start()
				scr := r.switchTo(r.kind, 2, 16, 16)
				time.Sleep(after)
				r.stop()
				r.sink.take()
				time.Sleep(5 * time.Second)
				if got := r.sink.take(); len(got) != 0 {
					t.Errorf("ended session sent %+v", got)
				}
				wantClosedOutsideCapture(t, "old", r.screen)
				wantClosedOutsideCapture(t, "new", scr)
			})
		})
	}
}

// The loop changes together with the monitor: the swap is taken exactly once,
// and the encoder gets the new capturer's device in either loop.
func TestMonitorSwitchAcrossLoops(t *testing.T) {
	for _, from := range loopKinds {
		for _, to := range loopKinds {
			t.Run(from.name+" to "+to.name, func(t *testing.T) {
				synctest.Test(t, func(t *testing.T) {
					r := newFreshRig(t, from)
					r.start()
					r.enc.mu.Lock()
					r.enc.gpu = to.gpu
					r.enc.mu.Unlock()
					at := time.Now()
					r.switchTo(to, 2, 32, 24)
					time.Sleep(10 * time.Second)
					wantResends(t, r.sink.take(), at, 2, 0, 400*ms, 800*ms, 1200*ms)
					wantClosedOutsideCapture(t, "old capturer", r.screen)
					r.enc.mu.Lock()
					if to.gpu && r.enc.device != 2 {
						t.Errorf("encoder on device %d, want the new capturer's", r.enc.device)
					}
					r.enc.mu.Unlock()
					r.stop()
				})
			})
		}
	}
}

// A DXGI capturer that falls back to GDI, and comes back, with a swap pending.
func TestLoopChangeWithASwapPending(t *testing.T) {
	for _, tight := range []bool{true, false} {
		synctest.Test(t, func(t *testing.T) {
			r := newFreshRig(t, loopKinds[2])
			r.screen.tight = tight
			r.start()
			r.screen.set(func() { r.screen.tight = !tight })
			at := time.Now()
			scr := newFakeScreen(2)
			scr.tight = !tight
			prev := openDisplayCapturer
			openDisplayCapturer = func(CaptureConfig) (ScreenCapturer, error) { return fakeDXGI{scr}, nil }
			r.s.switchMonitor(1)
			openDisplayCapturer = prev
			time.Sleep(10 * time.Second)
			// A capture of the old monitor may be under way during the switch.
			got := slices.DeleteFunc(r.sink.take(), func(f sentFrame) bool { return f.px == 1 })
			wantResends(t, got, at, 2, 0, 400*ms, 800*ms, 1200*ms)
			wantClosedOutsideCapture(t, "old capturer", r.screen)
			r.stop()
			wantClosedOutsideCapture(t, "new capturer", scr)
		})
	}
}

// The cursor stream reads from the capturer the session started with, and on
// Linux it needs that capturer open; every other one is closed at the switch.
type fakeCursorScreen struct{ *fakeScreen }

func (fakeCursorScreen) CursorPosition() (int32, int32, bool) { return 0, 0, false }

func TestMonitorSwitchKeepsTheCursorStreamsCapturer(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		kind := loopKind{"linux", func(c *fakeScreen) ScreenCapturer { return fakeCursorScreen{c} }, false}
		r := newFreshRig(t, loopKinds[0])
		cap := fakeCursorScreen{r.screen}
		r.s.capturer, r.s.cursorSource, r.s.captureCap = cap, cap, cap
		prev := requestDesktopRepaint
		requestDesktopRepaint = func() {}
		defer func() { requestDesktopRepaint = prev }()
		r.start()
		second := r.switchTo(kind, 2, 16, 16)
		time.Sleep(time.Second)
		third := r.switchTo(kind, 3, 16, 16)
		time.Sleep(time.Second)
		r.screen.set(func() {
			if r.screen.closed != 0 {
				t.Error("the cursor stream's capturer was closed at the switch")
			}
		})
		wantClosedOutsideCapture(t, "second", second)
		r.stop()
		wantClosedOutsideCapture(t, "first", r.screen)
		wantClosedOutsideCapture(t, "third", third)
	})
}

// The watchdog takes a request on a still screen for no stall.
func TestWatchdogRequestsOnStillScreenAreNoStall(t *testing.T) {
	for name, tune := range map[string]func(r *freshRig){
		"answered": func(*freshRig) {},
		"never answered": func(r *freshRig) {
			r.enc.mu.Lock()
			r.enc.drop = 1 << 30
			r.enc.mu.Unlock()
			r.screen.set(func() { r.screen.noRepaint = true })
		},
	} {
		t.Run(name, func(t *testing.T) {
			eachLoop(t, func(t *testing.T, r *freshRig) {
				r.start()
				tune(r)
				for range 200 { // 20 s
					r.request()
					time.Sleep(100 * ms)
					if since := time.Since(time.Unix(0, r.s.lastVideoWriteUnixNano.Load())); since > 3*time.Second {
						t.Errorf("the watchdog sees no video for %v", since)
						break
					}
				}
				r.stop()
			})
		})
	}
}

// A stall is still found while the viewer keeps asking.
func TestWatchdogStillFindsAStallUnderRequests(t *testing.T) {
	for name, tc := range map[string]struct {
		breakIt func(r *freshRig)
		move    bool
		want    videoStallKind
	}{
		"encoder": {func(r *freshRig) { r.enc.mu.Lock(); r.enc.stalled = true; r.enc.mu.Unlock() }, true, videoStallEncoder},
		"capture": {func(r *freshRig) { r.screen.set(func() { r.screen.dead = true }) }, false, videoStallCapture},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				r := newFreshRig(t, loopKinds[0])
				r.start()
				tc.breakIt(r)
				found := videoStallNone
				for i := range 400 { // 4 s, with movement in every frame
					r.request()
					if tc.move {
						r.screen.draw(byte(i))
					}
					time.Sleep(10 * ms)
					found, _ = r.s.noVideoDecision(time.Now(), 3*time.Second)
				}
				if found != tc.want {
					t.Errorf("stall = %v, want %v", found, tc.want)
				}
				r.stop()
			})
		})
	}
}

// A capturer that has the current picture is asked for it: a desktop on which a
// repaint brings no frame gets its answer all the same.
func TestRequestNeedsNoRepaintWhereThePictureIsKept(t *testing.T) {
	for _, k := range loopKinds[:3] {
		t.Run(k.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				r := newFreshRig(t, k)
				r.start()
				r.screen.set(func() { r.screen.noRepaint = true; r.repaints = 0 })
				captured := r.s.lastCaptureUnixNano.Load()
				for i := range 2 { // the kept picture is kept again
					r.request()
					time.Sleep(time.Second)
					if got := r.sink.take(); len(got) != 1 || !got[0].key || got[0].px != 1 {
						t.Errorf("request %d: frames = %v, want one keyframe", i, got)
					}
				}
				if k.name == "DXGI, CPU branch" && r.s.lastCaptureUnixNano.Load() != captured {
					t.Error("a kept picture counted as a sign of life of the capturer")
				}
				r.stop()
				if r.repaints != 0 {
					t.Errorf("%d repaints, want none", r.repaints)
				}
			})
		})
	}
}

// The kept picture is not used once it is not the current one any more.
func TestKeptPictureIsDroppedWhenItIsOutdated(t *testing.T) {
	for name, outdate := range map[string]func(r *freshRig){
		"another size":   func(r *freshRig) { r.screen.w = 32 },
		"desktop switch": func(r *freshRig) { r.s.handleDesktopSwitch() },
		"monitor switch": func(r *freshRig) { r.s.capturerSwapped.Store(true); r.s.takeCapturerSwap() },
		"left DXGI":      func(r *freshRig) { r.screen.tight = false },
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				r := newFreshRig(t, loopKinds[2])
				cap := fakeSwitchingDXGI{fakeDXGI{r.screen}}
				requestDesktopRepaint = func() {} // newFreshRig restores it
				r.s.capturer, r.s.captureCap = cap, cap
				r.s.captureAndSendFrame(16 * ms)
				img := r.s.unchangedPicture(cap)
				if img == nil {
					t.Fatal("no picture was kept")
				}
				r.s.retireFrame(cap, img, true)
				outdate(r)
				if r.s.unchangedPicture(cap) != nil {
					t.Error("an outdated picture was used")
				}
				r.s.inputHandler.(*SafeInput).Close()
			})
		})
	}
}

type fakeSwitchingDXGI struct{ fakeDXGI }

func (fakeSwitchingDXGI) ConsumeDesktopSwitch() bool { return true }
func (fakeSwitchingDXGI) OnSecureDesktop() bool      { return true }

// Requests that arrive while a keyframe is still on its way out are answered by
// that keyframe.
func TestRequestsWhileOneIsPendingAreFolded(t *testing.T) {
	eachLoop(t, func(t *testing.T, r *freshRig) {
		r.start()
		r.sink.setFail(true)
		r.request()
		time.Sleep(100 * ms)
		r.request()
		time.Sleep(200 * ms)
		r.sink.setFail(false)
		time.Sleep(5 * time.Second)
		if got := r.sink.take(); len(got) != 1 || !got[0].key {
			t.Errorf("frames = %v, want one keyframe", got)
		}
		r.stop()
	})
}

// The answer to a request is no activity: the next change on the screen is sent
// without a keyframe following it.
func TestAnswerDoesNotEndTheIdleState(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newFreshRig(t, loopKinds[3])
		r.start()
		r.request()
		time.Sleep(time.Second)
		if got := r.sink.take(); keyframes(got) != 1 {
			t.Errorf("frames = %v, want one keyframe", got)
		}
		r.enc.mu.Lock()
		if r.enc.key {
			t.Error("the answer marked one more keyframe")
		}
		r.enc.mu.Unlock()
		r.stop()
	})
}

// While a second switch waits for the loop, the capturer in use is not yet the
// one the viewer waits for.
func TestNoResendBeforeTheSwapIsTaken(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := &Session{}
		enc := &VideoEncoder{backend: &fakeH264{}}
		s.monitorSwitchedAt.Store(time.Now().UnixNano())
		s.capturerSwapped.Store(true)
		if s.wantFreshFrame(enc) {
			t.Error("a frame of the old monitor is sent as the new one's")
		}
		s.capturerSwapped.Store(false)
		if !s.wantFreshFrame(enc) {
			t.Error("no frame is due after the swap")
		}
	})
}

// What the swap leaves to the first frame of the new monitor, and what not.
func TestCapturerSwapPreparesTheEncoder(t *testing.T) {
	for _, size := range [][2]int{{16, 16}, {32, 24}} {
		for _, k := range loopKinds {
			t.Run(fmt.Sprintf("%s %v", k.name, size), func(t *testing.T) {
				synctest.Test(t, func(t *testing.T) {
					r := newFreshRig(t, k)
					next := newFakeScreen(7)
					next.w, next.h = size[0], size[1]
					r.s.oldCapturers = []ScreenCapturer{r.s.capturer}
					r.s.capturer = k.cap(next)
					r.s.capturerSwapped.Store(true)
					r.s.idleAnswered.Store(true)
					r.s.fresh.refine = 5
					if _, ok := r.s.takeCapturerSwap(); !ok {
						t.Fatal("swap not taken")
					}
					if r.s.idleAnswered.Load() || r.s.fresh.refine != 0 {
						t.Error("the still period of the old monitor goes on")
					}
					if _, ok := r.s.takeCapturerSwap(); ok {
						t.Error("swap taken twice")
					}
					if w, h := r.s.encoder.Load().Dimensions(); w != size[0] || h != size[1] {
						t.Errorf("encoder at %dx%d, want %v", w, h, size)
					}
					if r.enc.setDims != 2 { // at the start and at the swap
						t.Errorf("encoder size set %d times, want 2", r.enc.setDims)
					}
					if k.gpu && r.enc.device != 7 {
						t.Errorf("encoder on device %d, want 7", r.enc.device)
					}
					_, dxgi := r.s.capturer.(fakeDXGI)
					if adopted := r.s.captureCap == r.s.capturer; adopted != (dxgi || k.gpu) {
						t.Errorf("capture size adopted at the swap: %v", adopted)
					}
					wantClosedOutsideCapture(t, "old capturer", r.screen)
					r.s.inputHandler.(*SafeInput).Close()
				})
			})
		}
	}
}

// AMF and the hardware MFT give each frame out with the next one. The last
// change is then still in the encoder when the request comes.
func TestRequestWithAnEncoderOneFrameLate(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newFreshRig(t, loopKinds[3])
		r.start()
		r.enc.mu.Lock()
		r.enc.hold = 1
		r.enc.mu.Unlock()
		r.screen.draw(2)
		time.Sleep(10 * time.Second)
		r.sink.take()
		asked := time.Now()
		r.request()
		time.Sleep(2 * time.Second)
		got := r.sink.take()
		if keyframes(got) != 1 || !got[len(got)-1].key || got[len(got)-1].px != 2 {
			t.Errorf("frames = %v, want them to end with the only keyframe", got)
		} else if d := got[len(got)-1].at.Sub(asked); d > 200*ms {
			t.Errorf("keyframe after %v", d)
		}
		r.enc.mu.Lock()
		if r.enc.key || len(r.enc.queue) != 1 || r.enc.queue[0][4]&0x1f == 5 {
			t.Errorf("a second keyframe is on its way: marked %v, held %v", r.enc.key, r.enc.queue)
		}
		r.enc.mu.Unlock()
		r.stop()
	})
}

// One repaint can bring several frames; none of them is activity.
func TestRepaintThatBringsTwoFramesIsNoActivity(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newFreshRig(t, loopKinds[3])
		r.start()
		r.request()
		time.Sleep(40 * ms)
		r.screen.draw(1)
		time.Sleep(time.Second)
		if got := r.sink.take(); len(got) != 2 || keyframes(got) != 1 {
			t.Errorf("frames = %v, want the keyframe and one more", got)
		}
		r.enc.mu.Lock()
		if r.enc.key {
			t.Error("one more keyframe is marked")
		}
		r.enc.mu.Unlock()
		// Real activity afterwards is still seen.
		r.screen.draw(2)
		time.Sleep(time.Second)
		r.enc.mu.Lock()
		if !r.enc.key {
			t.Error("activity after the idle time went unnoticed")
		}
		r.enc.mu.Unlock()
		r.stop()
	})
}

// A texture-only encoder was replaced by software while GDI ran.
func TestDXGIBackAfterGDIRestoresTheHardwareEncoder(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newFreshRig(t, loopKinds[3])
		r.start()
		r.screen.set(func() { r.screen.tight = false })
		time.Sleep(time.Second)
		hw := &fakeH264{gpu: true}
		useHardwareEncoders(t, taggedFactory{factory: func(EncoderConfig) (encoderBackend, error) { return hardwareH264{hw}, nil }})
		r.screen.set(func() { r.screen.px, r.screen.dirty, r.screen.tight = 5, true, true })
		time.Sleep(time.Second)
		if !r.s.encoder.Load().BackendIsHardware() {
			t.Error("the session stayed on the software encoder")
		}
		hw.mu.Lock()
		if hw.device != 5 || hw.encodes == 0 {
			t.Errorf("hardware encoder on device %d with %d pictures, want device 5 in use", hw.device, hw.encodes)
		}
		hw.mu.Unlock()
		r.stop()
	})
}

// A screenshot taken before the loop starts can be what brings DXGI back.
func TestDXGIBackBeforeTheLoopRebindsTheEncoder(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newFreshRig(t, loopKinds[3])
		r.enc.device = 9 // bound when the session started
		r.start()
		r.enc.mu.Lock()
		if r.enc.device != 1 {
			t.Errorf("encoder on device %d, want the capturer's, 1", r.enc.device)
		}
		r.enc.mu.Unlock()
		r.stop()
	})
}

// DXGI that failed runs on GDI and may come back with a new D3D11 device. The
// encoder must follow it: on the old device it gives no more frames.
func TestDXGIBackAfterGDIRebindsTheEncoder(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newFreshRig(t, loopKinds[3])
		r.start()
		r.screen.set(func() { r.screen.tight = false })
		time.Sleep(time.Second)
		r.sink.take()

		r.screen.set(func() { r.screen.px, r.screen.dirty, r.screen.tight = 5, true, true })
		time.Sleep(time.Second)
		r.enc.mu.Lock()
		if r.enc.device != 5 {
			t.Errorf("encoder on device %d, want 5, the one DXGI came back with", r.enc.device)
		}
		r.enc.mu.Unlock()
		got := slices.DeleteFunc(r.sink.take(), func(f sentFrame) bool { return f.px != 5 })
		if len(got) == 0 || !got[0].key {
			t.Errorf("frames of the picture after the return = %+v, want them to start with a keyframe", got)
		}
		r.stop()
	})
}
