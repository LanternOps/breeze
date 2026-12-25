package desktop

import (
	"crypto/rand"
	"encoding/hex"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/webrtc/v4/pkg/media"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/remote/rtcguard"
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
	// running: the capture was started.
	running bool
	// sounding: the viewer has the sound on and a capture runs. Frames are sent
	// only while it is true, and each change of it is reported. It changes only
	// in updateSounding.
	sounding atomic.Bool
	// reports are the changes not handed to onSessionAudio yet, oldest first.
	reports []bool
	// segmentID names this Session in its reports; empty until the first one.
	segmentID string
	// reporting keeps the calls of onSessionAudio in order.
	reporting sync.Mutex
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
		s.audio.running = true
		s.updateSounding()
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
	s.updateSounding()
	s.audio.mu.Unlock()
	if ac != nil {
		ac.Stop() // waits for the capture loop, which may be in audioGone
	}
}

func (s *Session) sendAudioFrame(frame []byte) {
	if !s.audio.sounding.Load() {
		return // the viewer does not listen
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
	s.updateSounding()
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
	s.updateSounding()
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

// updateSounding recomputes sounding and reports a change. Callers hold
// audio.mu.
func (s *Session) updateSounding() {
	a := &s.audio
	on := s.audioEnabled.Load() && a.running && !a.gone && !a.stopped
	if on == a.sounding.Load() {
		return
	}
	if a.segmentID == "" {
		var seg [16]byte
		_, _ = rand.Read(seg[:]) // never fails
		a.segmentID = hex.EncodeToString(seg[:])
	}
	// The receiver can be slower than a viewer that toggles quickly. An off and
	// the on after it then cancel out, as long as an earlier on still waits.
	if n := len(a.reports); on && n >= 2 {
		a.reports = a.reports[:n-1]
	} else {
		a.reports = append(a.reports, on)
	}
	a.sounding.Store(on)
	if s.onSessionAudio != nil {
		// Not here: in helper mode a report is an IPC write that can block.
		go rtcguard.Func("audio report", s.sendAudioReports)()
	}
}

// sendAudioReports hands over the waiting changes, oldest first.
func (s *Session) sendAudioReports() {
	a := &s.audio
	a.reporting.Lock()
	defer a.reporting.Unlock()
	for {
		a.mu.Lock()
		if len(a.reports) == 0 {
			a.mu.Unlock()
			return
		}
		report := ipc.SessionAudio{SegmentID: a.segmentID, Enabled: a.reports[0]}
		a.reports = a.reports[1:]
		a.mu.Unlock()
		s.onSessionAudio(s.id, report)
	}
}

// reportAudioEnded says that this Session sends no sound any more, if it ever
// did. Called once, from doCleanup, after stopAudio.
func (s *Session) reportAudioEnded() {
	if s.onSessionAudio == nil {
		return
	}
	s.sendAudioReports()
	s.audio.mu.Lock()
	segment := s.audio.segmentID
	s.audio.mu.Unlock()
	if segment != "" {
		s.onSessionAudio(s.id, ipc.SessionAudio{SegmentID: segment, Ended: true})
	}
}
