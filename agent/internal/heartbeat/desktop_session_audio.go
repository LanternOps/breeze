package heartbeat

import (
	"encoding/json"
	"strconv"
	"sync"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
	"github.com/breeze-rmm/agent/internal/websocket"
)

// The sound of a desktop session: whether the viewer can hear this computer.
//
// The fact comes from the desktop Session that sends the sound (in this
// process, or in a helper over IPC), never from the viewer. Two things follow
// from it here: the on-screen notice names the sound while it is on
// (sound_notice.go), and each change is reported to the API, which keeps the
// audit trail.

const (
	// soundReportSpacing: changes within this time after a report are put
	// together into the last state.
	soundReportSpacing = time.Second
	// maxSoundReports is the most reports for one segment. The last one is
	// kept for the end of the segment.
	maxSoundReports = 60
)

// soundKey is one desktop session on one helper ("" = this process).
type soundKey struct{ sessionID, helperID string }

// soundSegment is the sound of one desktop Session object.
type soundSegment struct {
	id string
	on bool // what is true now
	// The rest is about the reports to the API.
	reported   bool // the last reported state
	unreported bool // it was on since the last report, which said off
	n          int
	lastSent   time.Time
	timer      *time.Timer // a held change
}

// sessionSound keeps the sound state of every desktop session of this device.
// The zero value is ready for use.
type sessionSound struct {
	mu       sync.Mutex
	segments map[soundKey]*soundSegment
}

type soundReport func(sessionID, segmentID string, n int, enabled bool)

// anyOn reports whether any viewer can hear this computer.
func (s *sessionSound) anyOn() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, seg := range s.segments {
		if seg.on {
			return true
		}
	}
	return false
}

// record takes one change. send is called in the order of the reports.
func (s *sessionSound) record(key soundKey, in ipc.SessionAudio, send soundReport) {
	s.mu.Lock()
	defer s.mu.Unlock()
	seg := s.segments[key]
	if seg != nil && seg.id != in.SegmentID {
		// The session was started again on the same helper.
		s.endLocked(key, send)
		seg = nil
	}
	switch {
	case in.Ended:
		if seg != nil {
			s.endLocked(key, send)
		}
		return
	case seg == nil && !in.Enabled:
		return
	case seg == nil:
		if s.segments == nil {
			s.segments = make(map[soundKey]*soundSegment)
		}
		seg = &soundSegment{id: in.SegmentID}
		s.segments[key] = seg
	}
	seg.on = in.Enabled
	if in.Enabled && !seg.reported {
		seg.unreported = true
	}
	s.reportLocked(key, seg, false, send)
}

// endHelper ends every segment of a helper whose connection closed.
func (s *sessionSound) endHelper(helperID string, send soundReport) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for key := range s.segments {
		if key.helperID == helperID {
			s.endLocked(key, send)
		}
	}
}

func (s *sessionSound) endLocked(key soundKey, send soundReport) {
	seg := s.segments[key]
	delete(s.segments, key)
	seg.on = false
	if seg.timer != nil {
		seg.timer.Stop()
	}
	s.reportLocked(key, seg, true, send)
}

// reportLocked sends what the API does not know yet. The reports of a segment
// alternate, on first, so an even n is always an off. final is the end of the
// segment: nothing is held any more.
func (s *sessionSound) reportLocked(key soundKey, seg *soundSegment, final bool, send soundReport) {
	if !final {
		if wait := time.Until(seg.lastSent.Add(soundReportSpacing)); wait > 0 {
			if seg.timer == nil {
				seg.timer = time.AfterFunc(wait, func() {
					s.mu.Lock()
					defer s.mu.Unlock()
					if s.segments[key] == seg {
						seg.timer = nil
						s.reportLocked(key, seg, false, send)
					}
				})
			}
			return
		}
	}
	report := func(enabled bool) {
		seg.n++
		seg.reported = enabled
		seg.lastSent = time.Now()
		send(key.sessionID, seg.id, seg.n, enabled)
	}
	if seg.unreported {
		seg.unreported = false
		report(true)
	}
	// The last report is the off at the end, so the one before it stays on.
	if seg.reported && !seg.on && (final || seg.n < maxSoundReports-1) {
		report(false)
	}
}

// recordSessionAudio takes a change from a desktop session of helperID, or of
// this process ("").
func (h *Heartbeat) recordSessionAudio(sessionID, helperID string, audio ipc.SessionAudio) {
	h.sound.record(soundKey{sessionID, helperID}, audio, h.reportSessionAudio)
	go h.refreshSoundNotice()
}

// handleDesktopSessionAudio takes the sound state a helper reports. The broker
// has checked that the helper has the desktop scope.
func (h *Heartbeat) handleDesktopSessionAudio(session *sessionbroker.Session, payload json.RawMessage) {
	var notice ipc.DesktopSessionAudioNotice
	if err := json.Unmarshal(payload, &notice); err != nil {
		log.Warn("invalid desktop sound state payload", "error", err.Error())
		return
	}
	if !desktopSessionIDPattern().MatchString(notice.SessionID) || !clipboardSegmentIDPattern().MatchString(notice.Audio.SegmentID) {
		log.Warn("dropping desktop sound state with invalid ids",
			"sessionId", notice.SessionID, "helperSession", session.SessionID)
		return
	}
	// Owner or very recent owner, as for the clipboard summary: a stop forgets
	// the owner before the last report arrives.
	if !h.desktopOwnerMatches(notice.SessionID, session.SessionID) {
		log.Warn("dropping desktop sound state for non-owned session",
			"sessionId", notice.SessionID, "helperSession", session.SessionID)
		return
	}
	h.recordSessionAudio(notice.SessionID, session.SessionID, notice.Audio)
	if session.IsClosed() {
		// The close was handled before this message; nothing else would end it.
		h.endHelperSound(session)
	}
}

// helperConnectionClosed runs when the broker has dropped a helper.
func (h *Heartbeat) helperConnectionClosed(session *sessionbroker.Session) {
	h.endHelperSound(session)
	h.handleHelperSessionClosed(session)
	h.principalTokens.sessionClosed(session)
}

// endHelperSound: a helper that is gone sends no sound.
func (h *Heartbeat) endHelperSound(session *sessionbroker.Session) {
	if session == nil {
		return
	}
	h.sound.endHelper(session.SessionID, h.reportSessionAudio)
	go h.refreshSoundNotice()
}

// sendSessionAudioResult hands a report to the websocket client.
func (h *Heartbeat) sendSessionAudioResult(result websocket.CommandResult) error {
	if h.soundResultFn != nil {
		return h.soundResultFn(result)
	}
	if h.wsClient == nil {
		return nil
	}
	return h.wsClient.SendResult(result)
}

// reportSessionAudio reports one change to the API. It is a result of its own,
// like the clipboard summary: an API that does not know the event drops it,
// with no effect on the session.
func (h *Heartbeat) reportSessionAudio(sessionID, segmentID string, n int, enabled bool) {
	if !desktopSessionIDPattern().MatchString(sessionID) {
		log.Warn("refusing to send desktop sound state with invalid session ID", "sessionId", sessionID)
		return
	}
	err := h.sendSessionAudioResult(websocket.CommandResult{
		Type:      "command_result",
		CommandID: "desk-audio-" + sessionID + "-" + segmentID + "-" + strconv.Itoa(n),
		Status:    "completed",
		Result: map[string]any{
			"sessionId": sessionID,
			"event":     "session_audio",
			"audio":     map[string]any{"segmentId": segmentID, "n": n, "enabled": enabled},
		},
	})
	if err != nil {
		log.Warn("failed to send desktop sound state", "sessionId", sessionID, "error", err.Error())
	}
}

// wireDirectDesktopHooks reports the desktop sessions that run in this process.
func (h *Heartbeat) wireDirectDesktopHooks() {
	h.desktopMgr.OnSessionStopped = func(sessionID, reason string) {
		h.sendDesktopDisconnectNotification(sessionID, reason)
	}
	h.desktopMgr.OnClipboardSummary = func(sessionID string, summary ipc.ClipboardSummary) {
		go h.sendDesktopClipboardSummary(sessionID, summary)
	}
	h.desktopMgr.OnSessionAudio = func(sessionID string, audio ipc.SessionAudio) {
		h.recordSessionAudio(sessionID, "", audio)
	}
}
