package desktop

import (
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

// addAudioTrack adds the PCMU track for the device's sound. Without a platform
// that can capture there is no track (nil), so that the viewer offers no sound.
// The answer has the section only when the offer has one.
func addAudioTrack(pc *webrtc.PeerConnection, canCapture bool) (*webrtc.TrackLocalStaticSample, error) {
	if !canCapture {
		return nil, nil
	}
	track, err := webrtc.NewTrackLocalStaticSample(
		webrtc.RTPCodecCapability{
			MimeType:  webrtc.MimeTypePCMU,
			ClockRate: pcmuRate,
			Channels:  1,
		},
		"audio",
		"desktop-audio",
	)
	if err != nil {
		return nil, fmt.Errorf("create audio track: %w", err)
	}
	if _, err := pc.AddTrack(track); err != nil {
		return nil, fmt.Errorf("add audio track: %w", err)
	}
	return track, nil
}

// refuseUnsentAudio makes the answer say that no sound comes. For an offered
// audio section without a track of ours pion answers sendonly all the same, and
// a browser would then report a track. Call it between the offer and the answer.
func refuseUnsentAudio(pc *webrtc.PeerConnection) error {
	for _, t := range pc.GetTransceivers() {
		if t.Kind() != webrtc.RTPCodecTypeAudio {
			continue
		}
		if sender := t.Sender(); sender != nil && sender.Track() != nil {
			continue
		}
		if err := t.Stop(); err != nil {
			return fmt.Errorf("refuse audio section: %w", err)
		}
	}
	return nil
}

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
		ac.Stop() // release partially-initialized COM resources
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
	_ = s.audioTrack.WriteSample(media.Sample{Data: frame, Duration: 20 * time.Millisecond})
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
	tell := s.audioEnabled.Swap(false) && !s.audio.stopped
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
