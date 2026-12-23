package desktop

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/remote/desktop/x11"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
	openh264 "github.com/y9o/go-openh264"
)

// liveSink counts the frames and bytes of a real H264 stream.
type liveSink struct {
	mu     sync.Mutex
	start  time.Time
	cur    liveFrame
	frames []liveFrame
}

type liveFrame struct {
	at    time.Duration
	key   bool
	bytes int
}

func (k *liveSink) WriteRTP(h *rtp.Header, p []byte) (int, error) {
	k.mu.Lock()
	defer k.mu.Unlock()
	nal := p[0] & 0x1f
	if nal == 28 && len(p) > 1 { // FU-A
		nal = p[1] & 0x1f
	}
	k.cur.key = k.cur.key || nal == 5
	k.cur.bytes += len(p)
	if h.Marker {
		k.cur.at = time.Since(k.start).Round(time.Millisecond)
		k.frames = append(k.frames, k.cur)
		k.cur = liveFrame{}
	}
	return len(p), nil
}
func (k *liveSink) Write(b []byte) (int, error) { return len(b), nil }
func (k *liveSink) reset() {
	k.mu.Lock()
	k.start, k.frames = time.Now(), nil
	k.mu.Unlock()
}
func (k *liveSink) got() []liveFrame {
	k.mu.Lock()
	defer k.mu.Unlock()
	return append([]liveFrame(nil), k.frames...)
}

type liveBinding struct {
	sinkBinding
	out webrtc.TrackLocalWriter
}

func (b liveBinding) WriteStream() webrtc.TrackLocalWriter { return b.out }

// TestLiveStillScreen streams a real X server's still screen through the real
// X11 capturer and OpenH264. It needs an X server with a fixed picture in
// DISPLAY (Xvfb; two RandR monitors for the switch) and the OpenH264 library:
//
//	BREEZE_LIVE_OPENH264=/path/to/libopenh264.so go test -run TestLiveStillScreen -v
func TestLiveStillScreen(t *testing.T) {
	lib := os.Getenv("BREEZE_LIVE_OPENH264")
	if lib == "" {
		t.Skip("BREEZE_LIVE_OPENH264 is not set")
	}
	if err := openh264.Open(lib); err != nil {
		t.Fatal(err)
	}
	openH264Mu.Lock()
	openH264Loaded = true
	openH264Mu.Unlock()

	cfg := DefaultConfig()
	xauth := os.Getenv("XAUTHORITY")
	if xauth == "" { // an X server without access control
		xauth = filepath.Join(t.TempDir(), "xauth")
		if err := os.WriteFile(xauth, nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// The product looks for a user's login session; here it is DISPLAY.
	target := x11.DisplayTarget{Display: os.Getenv("DISPLAY"), XauthPath: xauth, SessionType: "x11"}
	prev := openDisplayCapturer
	openDisplayCapturer = func(c CaptureConfig) (ScreenCapturer, error) {
		conn, err := x11.Open(target)
		if err != nil {
			return nil, err
		}
		conn.SelectMonitor(c.DisplayIndex)
		lc := &linuxCapturer{config: c, conn: conn}
		if ct, err := x11.NewCursorTracker(target); err == nil {
			lc.cursor = ct
		}
		lc.cursorShape.Store("default")
		return lc, nil
	}
	defer func() { openDisplayCapturer = prev }()
	cap, err := openDisplayCapturer(cfg)
	if err != nil {
		t.Fatal(err)
	}
	w, h, err := cap.GetScreenBounds()
	if err != nil {
		t.Fatal(err)
	}
	enc, err := NewVideoEncoder(EncoderConfig{Codec: CodecH264, Quality: QualityAuto, Bitrate: 2500000, FPS: 30, PreferHardware: false})
	if err != nil {
		t.Fatal(err)
	}
	if err := enc.SetDimensions(w, h); err != nil {
		t.Fatal(err)
	}
	enc.SetPixelFormat(PixelFormatBGRA)
	sink := &liveSink{start: time.Now()}
	s := &Session{
		id: "live", isActive: true, done: make(chan struct{}), fps: 30,
		capturer: cap, cursorSource: cap, captureConfig: cfg,
		captureCap: cap, captureW: w, captureH: h, captureOrigin: captureOrigin(cap),
		metrics: newStreamMetrics(), differ: newFrameDiffer(), encoderPF: PixelFormatBGRA,
		inputHandler: NewSafeInput(&workerRecorder{}, "live"),
	}
	s.encoder.Store(enc)
	track, err := webrtc.NewTrackLocalStaticSample(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeH264}, "video", "live")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := track.Bind(liveBinding{out: sink}); err != nil {
		t.Fatal(err)
	}
	s.videoTrack = track
	t.Logf("capturer %T %dx%d, encoder %s", cap, w, h, enc.BackendName())

	loop := make(chan struct{})
	go func() { defer close(loop); s.captureLoop() }()
	defer func() { close(s.done); <-loop; s.doCleanup() }()
	report := func(what string) []liveFrame {
		f := sink.got()
		keys, bytes := 0, 0
		for _, x := range f {
			if x.key {
				keys++
			}
			bytes += x.bytes
		}
		t.Logf("%-40s frames=%d keyframes=%d bytes=%d %v", what, len(f), keys, bytes, f)
		return f
	}
	// want checks the keyframes and the frames in all. An answer is followed by
	// its refinement, of which the rate control may leave some out.
	want := func(f []liveFrame, keys, frames int) {
		t.Helper()
		n := 0
		for _, x := range f {
			if x.key {
				n++
			}
		}
		if n != keys || len(f) > frames {
			t.Errorf("%d keyframes and %d frames, want %d and at most %d", n, len(f), keys, frames)
		}
	}
	request := func() { s.handleControlMessage([]byte(`{"type":"request_keyframe"}`)) }

	time.Sleep(4 * time.Second)
	report("start")
	sink.reset()
	time.Sleep(10 * time.Second)
	want(report("still screen, 10 s"), 0, 0)
	sink.reset()
	request()
	time.Sleep(3 * time.Second)
	want(report("one request"), 1, 1+refineCount)
	sink.reset()
	for range 10 {
		request()
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(3 * time.Second)
	want(report("ten requests in 100 ms"), 2, 2+refineCount)
	sink.reset()
	for range 100 {
		request()
		time.Sleep(50 * time.Millisecond)
	}
	time.Sleep(time.Second)
	if f := report("a request every 50 ms for 5 s"); len(f) > 12+refineCount {
		t.Errorf("%d frames in 6 s, want at most %d", len(f), 12+refineCount)
	}
	sink.reset()
	s.switchMonitor(1)
	time.Sleep(4 * time.Second)
	want(report("monitor switch"), 1, monitorResendCount+refineCount)
}
