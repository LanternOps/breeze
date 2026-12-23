package desktop

import (
	"math"
	"testing"
)

var pcmuTestRates = []int{8000, 11025, 16000, 22050, 32000, 44100, 48000, 88200, 96000, 192000}

func mulawToLinear(b byte) float64 {
	b = ^b
	v := (int(b&0x0F)<<3 + 0x84) << (b >> 4 & 7)
	v -= 0x84
	if b&0x80 != 0 {
		v = -v
	}
	return float64(v)
}

type pcmuRecorder struct {
	frames  int
	badSize int
	samples []float64
}

func (r *pcmuRecorder) take(frame []byte) {
	r.frames++
	if len(frame) != 160 {
		r.badSize++
	}
	for _, b := range frame {
		r.samples = append(r.samples, mulawToLinear(b))
	}
}

func writeTone(e *pcmuEncoder, rate int, hz, seconds float64) {
	for i := range int(seconds * float64(rate)) {
		e.write(0.5 * math.Sin(2*math.Pi*hz*float64(i)/float64(rate)))
	}
}

// pitchOf measures the frequency of the strongest tone within 15 % of near, at 8 kHz.
func pitchOf(samples []float64, near float64) float64 {
	best, bestHz := 0.0, 0.0
	for hz := near * 0.85; hz <= near*1.15; hz += near * 0.002 {
		var re, im float64
		for i, v := range samples {
			sin, cos := math.Sincos(2 * math.Pi * hz * float64(i) / 8000)
			re += v * cos
			im += v * sin
		}
		if p := re*re + im*im; p > best {
			best, bestHz = p, hz
		}
	}
	return bestHz
}

func TestPCMUEncoderKeepsThePitchAndTheRate(t *testing.T) {
	for _, rate := range pcmuTestRates {
		for _, hz := range []float64{440, 1000} {
			var got pcmuRecorder
			writeTone(newPCMUEncoder(rate, got.take), rate, hz, 10)
			if got.frames < 499 || got.frames > 501 || got.badSize != 0 {
				t.Errorf("%d Hz: 10 s gave %d frames (%d not of 160 bytes), want 500 +- 1", rate, got.frames, got.badSize)
			}
			if p := pitchOf(got.samples[:4000], hz); math.Abs(p-hz)/hz > 0.005 {
				t.Errorf("%d Hz: a tone of %.0f Hz came out as %.1f Hz", rate, hz, p)
			}
		}
	}
}

// Silence takes as much time as sound: the second tone starts where it should.
func TestPCMUEncoderSilenceShiftsNothing(t *testing.T) {
	for _, rate := range pcmuTestRates {
		var got pcmuRecorder
		e := newPCMUEncoder(rate, got.take)
		// Lengths that end inside an output sample and inside a frame.
		tone, silence := rate/3+1, rate/2+3
		for range tone {
			e.write(0.5)
		}
		e.writeSilence(silence)
		for range tone * 2 {
			e.write(0.5)
		}
		on := -1
		for i := int(float64(tone)*8000/float64(rate)) + 2; i < len(got.samples); i++ {
			if got.samples[i] > 1000 {
				on = i
				break
			}
		}
		want := float64(tone+silence) * 8000 / float64(rate)
		if math.Abs(float64(on)-want) > 1 {
			t.Errorf("%d Hz: the sound after the silence starts at sample %d, want %.1f", rate, on, want)
		}
		if mid := got.samples[int(float64(tone+silence/2)*8000/float64(rate))]; mid != 0 {
			t.Errorf("%d Hz: silence came out as %v", rate, mid)
		}
	}
}

func TestPCMUEncoderClampsAndIgnoresNaN(t *testing.T) {
	var got pcmuRecorder
	e := newPCMUEncoder(8000, got.take)
	for _, v := range []float64{4, -4, math.NaN(), math.Inf(1)} {
		e.write(v)
	}
	e.writeSilence(156)
	if got.frames != 1 {
		t.Fatalf("got %d frames, want 1", got.frames)
	}
	if s := got.samples; s[0] < 32000 || s[1] > -32000 || s[2] != 0 || s[3] < 32000 {
		t.Fatalf("got %v, want full scale, minus full scale, 0, full scale", s[:4])
	}
}

func TestPCMUEncoderAllocatesOnlyFrames(t *testing.T) {
	e := newPCMUEncoder(48000, func([]byte) {})
	// 9600 samples are 10 frames.
	if n := testing.AllocsPerRun(20, func() {
		for range 9600 {
			e.write(0.1)
		}
	}); n > 10 {
		t.Fatalf("%.0f allocations for 10 frames", n)
	}
}

func TestAudioCaptureLost(t *testing.T) {
	for hr, want := range map[uint32]bool{
		0x88890004: true,  // AUDCLNT_E_DEVICE_INVALIDATED
		0x88890010: true,  // AUDCLNT_E_SERVICE_NOT_RUNNING
		0x88890026: true,  // AUDCLNT_E_RESOURCES_INVALIDATED
		0x88890007: false, // AUDCLNT_E_OUT_OF_ORDER
		0x80004005: false, // E_FAIL
	} {
		if got := audioCaptureLost(hr); got != want {
			t.Errorf("audioCaptureLost(0x%08X) = %v, want %v", hr, got, want)
		}
	}
}

func TestCaptureErrorsInARowEndTheCapture(t *testing.T) {
	const transient, lost = 0x88890001, 0x88890004
	var errs captureErrors
	for range 3 { // a read that works starts the count again
		for i := range captureErrorLimit - 1 {
			if errs.failed(transient) {
				t.Fatalf("the capture ended after %d failed reads", i+1)
			}
		}
		errs.read()
	}
	for range captureErrorLimit - 1 {
		errs.failed(transient)
	}
	if !errs.failed(transient) {
		t.Fatalf("the capture goes on after %d failed reads in a row", captureErrorLimit)
	}
	errs.read()
	if !errs.failed(lost) {
		t.Fatal("a lost device must end the capture at once")
	}
}

func TestLinearToMulaw_Silence(t *testing.T) {
	// Silence (0) should encode to μ-law 0xFF
	got := linearToMulaw(0)
	if got != 0xFF {
		t.Fatalf("linearToMulaw(0) = 0x%02X, want 0xFF", got)
	}
}

func TestLinearToMulaw_Symmetry(t *testing.T) {
	// Positive and negative samples of same magnitude should differ only by sign bit (0x80)
	pos := linearToMulaw(1000)
	neg := linearToMulaw(-1000)
	if pos^neg != 0x80 {
		t.Fatalf("linearToMulaw(1000)=0x%02X, linearToMulaw(-1000)=0x%02X, XOR=0x%02X (want 0x80)",
			pos, neg, pos^neg)
	}
}

func TestLinearToMulaw_MaxClip(t *testing.T) {
	// Maximum positive value should not panic and should produce a valid byte
	got := linearToMulaw(32767)
	if got == 0xFF {
		t.Fatal("max positive should not encode as silence")
	}
}

func TestLinearToMulaw_MinClip(t *testing.T) {
	// Note: -32768 as int16 overflows when negated, but the function should handle it
	got := linearToMulaw(-32768)
	// Just verify it doesn't panic and produces a byte
	_ = got
}

func TestLinearToMulaw_MonotonicPositive(t *testing.T) {
	// μ-law is a companding function: larger magnitudes should produce
	// smaller encoded values (after bit inversion). We verify that the
	// decoded magnitude is monotonically non-decreasing for increasing input.
	prev := linearToMulaw(0)
	for i := int16(100); i < 32000; i += 100 {
		cur := linearToMulaw(i)
		// In μ-law encoding, larger input magnitudes produce smaller byte values
		// (due to the final bit inversion). So cur <= prev for increasing input.
		if cur > prev {
			t.Fatalf("non-monotonic at %d: prev=0x%02X, cur=0x%02X", i, prev, cur)
		}
		prev = cur
	}
}

func TestLinearToMulaw_KnownValues(t *testing.T) {
	// Test against known μ-law encoded values (ITU-T G.711)
	tests := []struct {
		input int16
		want  byte
	}{
		{0, 0xFF},  // silence
		{4, 0xFE},  // very small positive
		{-4, 0x7E}, // very small negative (sign bit flipped)
	}
	for _, tt := range tests {
		got := linearToMulaw(tt.input)
		if got != tt.want {
			t.Errorf("linearToMulaw(%d) = 0x%02X, want 0x%02X", tt.input, got, tt.want)
		}
	}
}

func BenchmarkLinearToMulaw(b *testing.B) {
	for i := 0; i < b.N; i++ {
		linearToMulaw(int16(i % 65536))
	}
}
