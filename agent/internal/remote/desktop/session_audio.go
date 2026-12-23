package desktop

import (
	"log/slog"
	"sync"
	"time"

	"github.com/pion/webrtc/v4/pkg/media"
)

// audioState is the capture of one session. It is started on the peer
// connection's goroutine, ends on its own goroutine, is asked about on the
// control channel's and stopped by the cleanup, so all of it is under mu.
type audioState struct {
	mu sync.Mutex
	// capturer is stopped by whoever takes it out, and only by them.
	capturer AudioCapturer
	// gone: no sound will come in this session.
	gone bool
	// stopped: the session ended.
	stopped bool
	// sent is when the last frame was sent. Only the capture's goroutine uses it.
	sent time.Time
	// unavailableSent sees each audio_status that is sent (tests only).
	unavailableSent func(body map[string]any)
}

// startAudio starts the capture. Nothing is sent until the viewer asks for it
// with toggle_audio.
func (s *Session) startAudio(ac AudioCapturer) {
	if s.audioTrack == nil || ac == nil {
		s.audioGone()
		return
	}
	if err := ac.Start(s.sendAudioFrame, s.audioGone); err != nil {
		slog.Warn("Failed to start audio capture", "session", s.id, "error", err.Error())
		s.audioGone()
		return
	}
	s.audio.mu.Lock()
	stopped := s.audio.stopped
	if !stopped {
		s.audio.capturer = ac
	}
	s.audio.mu.Unlock()
	if stopped { // the session ended while the capture was starting
		ac.Stop()
		return
	}
	slog.Info("Audio capture started (WASAPI loopback)", "session", s.id)
}

func (s *Session) stopAudio() {
	s.audio.mu.Lock()
	ac := s.audio.capturer
	s.audio.capturer = nil
	s.audio.stopped = true
	s.audio.mu.Unlock()
	if ac != nil {
		ac.Stop() // waits for the capture loop, which may be in audioGone
	}
}

func (s *Session) sendAudioFrame(frame []byte) {
	if !s.audioEnabled.Load() {
		return // muted — skip sending to save bandwidth
	}
	now := time.Now()
	if pause := audioPause(s.audio.sent, now); pause > 0 {
		// Without data only the RTP time moves on, not the sequence number.
		_ = s.audioTrack.WriteSample(media.Sample{Duration: pause})
	}
	s.audio.sent = now
	_ = s.audioTrack.WriteSample(media.Sample{Data: frame, Duration: pcmuFrameDuration})
}

const pcmuFrameDuration = 20 * time.Millisecond

// audioPause returns how long nothing was sent before a frame at now: the sound
// was switched off, or Windows delivered nothing because nothing played. The
// RTP time has to go on meanwhile. The viewer takes a frame that comes late
// against its RTP time for network jitter: after a pause of one second it
// would delay the sound by nearly a second, for more than 20 seconds.
//
// Frames that come a little unevenly are no pause.
func audioPause(sent, now time.Time) time.Duration {
	const uneven = 100 * time.Millisecond
	if gap := now.Sub(sent); !sent.IsZero() && gap >= uneven {
		return gap - pcmuFrameDuration
	}
	return 0
}

// setAudioEnabled is the viewer's toggle_audio.
func (s *Session) setAudioEnabled(enabled bool) {
	s.audio.mu.Lock()
	refused := enabled && s.audio.gone
	s.audioEnabled.Store(enabled && !refused)
	s.audio.mu.Unlock()
	slog.Info("Audio toggled", "session", s.id, "enabled", enabled, "available", !refused)
	if refused {
		s.sendAudioUnavailable()
	}
}

// audioGone records that nothing captures (any more), and says so to a viewer
// that has the sound on.
func (s *Session) audioGone() {
	s.audio.mu.Lock()
	s.audio.gone = true
	tell := s.audioEnabled.Swap(false)
	s.audio.mu.Unlock()
	if tell {
		s.sendAudioUnavailable()
	}
}

// sendAudioUnavailable answers a viewer that wants sound where there is none.
// An older viewer ignores the message.
func (s *Session) sendAudioUnavailable() {
	body := map[string]any{"type": "audio_status", "available": false}
	if s.audio.unavailableSent != nil {
		s.audio.unavailableSent(body)
	}
	s.sendControlJSON(body)
}
