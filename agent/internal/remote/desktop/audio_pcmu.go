package desktop

import "math"

const (
	pcmuRate      = 8000
	pcmuFrameSize = 160 // 20 ms
)

// pcmuEncoder turns mono samples of any rate into 20 ms frames of 8 kHz
// mu-law (PCMU). Not safe for concurrent use.
type pcmuEncoder struct {
	rate int
	emit func(frame []byte)

	// due grows by pcmuRate for each input sample; each full rate in it is one
	// output sample. What is left stays for the next one, so that over time
	// exactly rate/pcmuRate input samples make one output sample.
	due   int
	sum   float64
	count int

	frame [pcmuFrameSize]byte
	used  int
}

// newPCMUEncoder returns an encoder for input of rate samples a second. emit
// owns each frame it gets.
func newPCMUEncoder(rate int, emit func(frame []byte)) *pcmuEncoder {
	return &pcmuEncoder{rate: max(rate, 1), emit: emit}
}

// write adds one input sample in [-1, 1].
func (e *pcmuEncoder) write(sample float64) {
	e.sum += sample
	e.count++
	e.due += pcmuRate
	if e.due < e.rate {
		return
	}
	// The average of the input samples since the last output sample.
	mean := min(max(e.sum/float64(e.count), -1), 1)
	if math.IsNaN(mean) {
		mean = 0
	}
	e.sum, e.count = 0, 0
	out := linearToMulaw(int16(mean * 32767))
	for ; e.due >= e.rate; e.due -= e.rate {
		e.frame[e.used] = out
		e.used++
		if e.used == pcmuFrameSize {
			e.used = 0
			frame := e.frame
			e.emit(frame[:])
		}
	}
}

// writeSilence adds n input samples of value 0.
func (e *pcmuEncoder) writeSilence(n int) {
	for range n {
		e.write(0)
	}
}

// captureErrorLimit is about two seconds of failed reads, one every 10 ms.
const captureErrorLimit = 200

// captureErrors counts failed reads in a row. 0 is ready to use.
type captureErrors int

func (c *captureErrors) read() { *c = 0 }

// failed reports whether the capture is over: for an error that never goes
// away at once, for any other when no read has worked for a while.
func (c *captureErrors) failed(hr uint32) bool {
	*c++
	return audioCaptureLost(hr) || *c >= captureErrorLimit
}

// audioCaptureLost reports whether a WASAPI error means that this capture
// never gives sound again.
func audioCaptureLost(hr uint32) bool {
	switch hr {
	case 0x88890004, // AUDCLNT_E_DEVICE_INVALIDATED
		0x88890010, // AUDCLNT_E_SERVICE_NOT_RUNNING
		0x88890026: // AUDCLNT_E_RESOURCES_INVALIDATED
		return true
	}
	return false
}

// linearToMulaw converts a 16-bit signed PCM sample to μ-law encoding.
func linearToMulaw(sample int16) byte {
	const bias = 0x84
	const clip = 32635

	sign := byte(0)
	magnitude := int(sample) // -(-32768) does not fit into an int16
	if magnitude < 0 {
		sign = 0x80
		magnitude = -magnitude
	}
	magnitude = min(magnitude, clip) + bias

	exp := 7 // of the highest bit; bias is at least 0x80, so there is one
	for mask := 0x4000; magnitude&mask == 0; mask >>= 1 {
		exp--
	}
	mantissa := (magnitude >> (exp + 3)) & 0x0F
	return ^(sign | byte(exp<<4) | byte(mantissa))
}
