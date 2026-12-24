package desktop

import (
	"bytes"
	"errors"
	"log/slog"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// closeCountingEncoder counts Close calls on the backend.
type closeCountingEncoder struct {
	stubEncoder
	closes atomic.Int32
}

func (e *closeCountingEncoder) Close() error { e.closes.Add(1); return nil }

// encoderAfterCloseCalls has one call per VideoEncoder method. A method that
// reports errors must return ErrEncoderClosed; reportsError false means the
// method has no error to return and only must not panic.
var encoderAfterCloseCalls = map[string]struct {
	reportsError bool
	call         func(*VideoEncoder) error
}{
	"Encode":                    {true, func(v *VideoEncoder) error { _, err := v.Encode(make([]byte, 4)); return err }},
	"EncodeTexture":             {true, func(v *VideoEncoder) error { _, err := v.EncodeTexture(1); return err }},
	"CatchUpIdle":               {true, func(v *VideoEncoder) error { _, err := v.CatchUpIdle(); return err }},
	"SetCodec":                  {true, func(v *VideoEncoder) error { return v.SetCodec(CodecH264) }},
	"SetQuality":                {true, func(v *VideoEncoder) error { return v.SetQuality(QualityHigh) }},
	"SetBitrate":                {true, func(v *VideoEncoder) error { return v.SetBitrate(1_000_000) }},
	"SetFPS":                    {true, func(v *VideoEncoder) error { return v.SetFPS(30) }},
	"SetDimensions":             {true, func(v *VideoEncoder) error { return v.SetDimensions(64, 48) }},
	"ForceKeyframe":             {true, func(v *VideoEncoder) error { return v.ForceKeyframe() }},
	"ReplacePlaceholderBackend": {true, func(v *VideoEncoder) error { return v.ReplacePlaceholderBackend() }},
	"FallbackActivationError":   {true, func(v *VideoEncoder) error { return v.FallbackActivationError() }},

	"Close":                 {false, func(v *VideoEncoder) error { return v.Close() }},
	"Flush":                 {false, func(v *VideoEncoder) error { v.Flush(); return nil }},
	"Dimensions":            {false, func(v *VideoEncoder) error { v.Dimensions(); return nil }},
	"LastConvertDuration":   {false, func(v *VideoEncoder) error { v.LastConvertDuration(); return nil }},
	"SetPixelFormat":        {false, func(v *VideoEncoder) error { v.SetPixelFormat(PixelFormatBGRA); return nil }},
	"SetD3D11Device":        {false, func(v *VideoEncoder) error { v.SetD3D11Device(1, 1); return nil }},
	"SupportsGPUInput":      {false, func(v *VideoEncoder) error { v.SupportsGPUInput(); return nil }},
	"IsGPUOnly":             {false, func(v *VideoEncoder) error { v.IsGPUOnly(); return nil }},
	"IsPermanentlyStalled":  {false, func(v *VideoEncoder) error { v.IsPermanentlyStalled(); return nil }},
	"AdvanceStallDetection": {false, func(v *VideoEncoder) error { v.AdvanceStallDetection(); return nil }},
	"BackendName":           {false, func(v *VideoEncoder) error { v.BackendName(); return nil }},
	"BackendIsHardware":     {false, func(v *VideoEncoder) error { v.BackendIsHardware(); return nil }},
	"BackendIsPlaceholder":  {false, func(v *VideoEncoder) error { v.BackendIsPlaceholder(); return nil }},
	"Bitrate":               {false, func(v *VideoEncoder) error { v.Bitrate(); return nil }},
	"DropOldPictures":       {false, func(v *VideoEncoder) error { v.DropOldPictures(); return nil }},
	"RefreshesQuality":      {false, func(v *VideoEncoder) error { v.RefreshesQuality(); return nil }},
}

// #14989: a viewer message that arrives while the session closes reaches the
// encoder after Close dropped its backend. No method may panic then.
func TestVideoEncoderEveryMethodIsSafeAfterClose(t *testing.T) {
	// With a fallback registered (as on Windows), ReplacePlaceholderBackend
	// could otherwise bring a closed encoder back to life and leak it.
	swapPlaceholderFallbackFactory(t, func(EncoderConfig) (encoderBackend, error) {
		return &stubEncoder{}, nil
	})

	typ := reflect.TypeFor[*VideoEncoder]()
	for method := range typ.Methods() {
		if _, ok := encoderAfterCloseCalls[method.Name]; !ok {
			t.Errorf("VideoEncoder.%s has no after-Close case; add one", method.Name)
		}
	}

	for name, tc := range encoderAfterCloseCalls {
		t.Run(name, func(t *testing.T) {
			defer func() {
				if r := recover(); r != nil {
					t.Fatalf("%s after Close panicked: %v", name, r)
				}
			}()
			enc := &VideoEncoder{backend: &stubEncoder{}}
			if err := enc.Close(); err != nil {
				t.Fatalf("Close: %v", err)
			}
			err := tc.call(enc)
			if tc.reportsError && !errors.Is(err, ErrEncoderClosed) {
				t.Fatalf("%s after Close = %v, want ErrEncoderClosed", name, err)
			}
			if !tc.reportsError && err != nil {
				t.Fatalf("%s after Close = %v, want nil", name, err)
			}
		})
	}
}

func TestVideoEncoderSecondCloseIsHarmless(t *testing.T) {
	backend := &closeCountingEncoder{}
	enc := &VideoEncoder{backend: backend}
	for i := range 2 {
		if err := enc.Close(); err != nil {
			t.Fatalf("Close #%d: %v", i+1, err)
		}
	}
	if n := backend.closes.Load(); n != 1 {
		t.Fatalf("backend closed %d times, want 1", n)
	}
}

func captureWarnings(t *testing.T) *bytes.Buffer {
	t.Helper()
	buf := &bytes.Buffer{} // slog's TextHandler serialises its writes
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(buf, &slog.HandlerOptions{Level: slog.LevelWarn})))
	t.Cleanup(func() { slog.SetDefault(prev) })
	return buf
}

func closingSession(t *testing.T) *Session {
	t.Helper()
	enc := &VideoEncoder{backend: &stubEncoder{}}
	s := &Session{id: "closing"}
	s.encoder.Store(enc)
	a, err := NewAdaptiveBitrate(AdaptiveConfig{
		Encoder:        enc,
		InitialBitrate: 2_500_000,
		MinBitrate:     500_000,
		MaxBitrate:     8_000_000,
		Cooldown:       time.Nanosecond,
		OnFPSChange: func(fps int) {
			if e := s.encoder.Load(); e != nil {
				_ = e.SetFPS(fps)
			}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	s.adaptive = a
	return s
}

const lossyViewerStats = `{"type":"viewer_stats","rttMs":50,"packetsLostDelta":50,"packetsReceivedDelta":50}`

// The reported stack: viewer_stats → AdaptiveBitrate.Update → SetBitrate on an
// encoder doCleanup has closed. Every control message that reaches the encoder
// must pass, and none may be logged as a failure.
func TestControlMessagesAfterEncoderCloseAreNormal(t *testing.T) {
	cases := map[string]struct {
		msg      string
		times    int
		adaptive bool
	}{
		// Past the 5-sample warm-up, so the controller really adjusts.
		"viewer_stats":                {lossyViewerStats, 8, true},
		"set_bitrate adaptive":        {`{"type":"set_bitrate","value":600000}`, 1, true},
		"set_bitrate without control": {`{"type":"set_bitrate","value":600000}`, 1, false},
		"set_fps":                     {`{"type":"set_fps","value":15}`, 1, true},
		"request_keyframe":            {`{"type":"request_keyframe"}`, 1, true},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			defer func() {
				if r := recover(); r != nil {
					t.Fatalf("%s after the encoder closed panicked: %v", name, r)
				}
			}()
			logs := captureWarnings(t)
			s := closingSession(t)
			if !tc.adaptive {
				s.adaptive = nil
			}
			if err := s.encoder.Load().Close(); err != nil {
				t.Fatal(err)
			}
			for i := 0; i < tc.times; i++ {
				s.onViewerDataChannelMessage("control", []byte(tc.msg))
			}
			if logs.Len() != 0 {
				t.Fatalf("a closed encoder was logged as a failure:\n%s", logs)
			}
		})
	}
}

// The remaining adaptive entry points, which the capture loop calls.
func TestAdaptiveCallsAfterEncoderCloseAreNormal(t *testing.T) {
	defer func() {
		if r := recover(); r != nil {
			t.Fatalf("panicked: %v", r)
		}
	}()
	logs := captureWarnings(t)
	s := closingSession(t)
	_ = s.encoder.Load().Close()
	s.adaptive.SoftResetForActivity()
	s.adaptive.CapForSoftwareEncoder()
	if logs.Len() != 0 {
		t.Fatalf("a closed encoder was logged as a failure:\n%s", logs)
	}
}

// failingBitrateEncoder is an open backend that refuses a bitrate.
type failingBitrateEncoder struct{ stubEncoder }

func (e *failingBitrateEncoder) SetBitrate(int) error { return errors.New("driver refused") }

// Only "closed" is quiet: a live encoder's failure must still be a warning.
func TestLiveEncoderFailureIsStillLogged(t *testing.T) {
	logs := captureWarnings(t)
	s := closingSession(t)
	s.adaptive.SetEncoder(&VideoEncoder{backend: &failingBitrateEncoder{}})
	for range 8 {
		s.onViewerDataChannelMessage("control", []byte(lossyViewerStats))
	}
	if !strings.Contains(logs.String(), "driver refused") {
		t.Fatalf("live encoder failure was not logged:\n%s", logs)
	}
}

// Statistics keep arriving on pion's goroutine while Close runs on another.
// A panic in that goroutine kills the test binary, as it killed the helper.
func TestViewerStatsRaceEncoderClose(t *testing.T) {
	for range 50 {
		s := closingSession(t)
		for range 5 {
			s.onViewerDataChannelMessage("control", []byte(lossyViewerStats))
		}
		start := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			for range 10 {
				s.onViewerDataChannelMessage("control", []byte(lossyViewerStats))
			}
		}()
		go func() {
			defer wg.Done()
			<-start
			_ = s.encoder.Load().Close()
		}()
		close(start)
		wg.Wait()
	}
}
