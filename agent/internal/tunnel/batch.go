package tunnel

import (
	"sync"
	"time"
)

const (
	// gatherFor is how long the first byte waits for more to go out with it.
	gatherFor = 5 * time.Millisecond
	// sendAtOnce is enough data to send without waiting for more.
	sendAtOnce = 64 << 10
	// maxPiece bounds one piece. Everything else the agent sends waits for the
	// piece that is being written: at 512 kbit/s 64 KiB take one second. With 128
	// KiB a text message waited longer, on average, than with one message per read.
	maxPiece = 64 << 10
	// maxGathered bounds what a session holds until the websocket's queue takes
	// it. When it is reached the target is not read any more, which slows it
	// down; nothing is dropped.
	maxGathered = 1 << 20
)

// pieceBuffer joins the reads of a tunnel into fewer, larger pieces. A target
// can give a few bytes per read, and each piece costs a WebSocket message
// (#15164). One goroutine adds and one takes: what gathers while a send is under
// way goes out with the next one.
type pieceBuffer struct {
	gatherFor time.Duration

	mu    sync.Mutex
	data  []byte
	since time.Time // when the oldest byte in data came
	ended bool      // nothing is added any more

	added chan struct{} // data or ended changed
	taken chan struct{} // there is room again
}

func newPieceBuffer() *pieceBuffer {
	return &pieceBuffer{
		gatherFor: gatherFor,
		added:     make(chan struct{}, 1),
		taken:     make(chan struct{}, 1),
	}
}

func signal(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}

// add copies data into the buffer and waits for room if there is none. It
// reports false when stop closed before that.
func (b *pieceBuffer) add(data []byte, stop <-chan struct{}) bool {
	for {
		b.mu.Lock()
		if len(b.data)+len(data) <= maxGathered {
			if len(b.data) == 0 {
				b.since = time.Now()
			}
			b.data = append(b.data, data...)
			b.mu.Unlock()
			signal(b.added)
			return true
		}
		b.mu.Unlock()
		select {
		case <-b.taken:
		case <-stop:
			return false
		}
	}
}

// end says that nothing more comes. What is in the buffer still goes out.
func (b *pieceBuffer) end() {
	b.mu.Lock()
	b.ended = true
	b.mu.Unlock()
	signal(b.added)
}

// next returns the next piece, which is the caller's to keep. It returns nil
// after the last one, and as soon as stop is closed.
func (b *pieceBuffer) next(stop <-chan struct{}) []byte {
	var timer *time.Timer
	var waited <-chan time.Time
	for {
		select {
		case <-stop:
			return nil
		default:
		}

		b.mu.Lock()
		size := len(b.data)
		wait := b.gatherFor - time.Since(b.since)
		if size > 0 && (size >= sendAtOnce || b.ended || wait <= 0) {
			piece := b.takeLocked()
			b.mu.Unlock()
			signal(b.taken)
			return piece
		}
		ended := b.ended
		b.mu.Unlock()
		if ended { // and empty, or it had gone out just now
			return nil
		}
		if size > 0 && timer == nil {
			timer = time.NewTimer(wait)
			defer timer.Stop()
			waited = timer.C
		}

		select {
		case <-b.added:
		case <-waited:
			// Read again: the time is over now. Should the clock say otherwise by
			// a hair, a new timer covers the rest.
			timer, waited = nil, nil
		case <-stop:
			return nil
		}
	}
}

func (b *pieceBuffer) takeLocked() []byte {
	piece := make([]byte, min(len(b.data), maxPiece))
	copy(piece, b.data)
	rest := copy(b.data, b.data[len(piece):])
	b.data = b.data[:rest]
	if rest == 0 && cap(b.data) > sendAtOnce {
		b.data = nil // a quiet tunnel keeps no large buffer
	}
	return piece
}
