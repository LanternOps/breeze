package sim

import (
	"encoding/json"
	"math"
	"math/rand/v2"
	"sync"
	"time"

	agentws "github.com/breeze-rmm/agent/internal/websocket"
)

// Command-result resubmission, as the shipped agent does it (#7365,
// internal/websocket/result_resend.go).
//
// The server answers a command_result it received but could not record with
//
//	{"type":"error","code":"RESULT_PROCESSING_FAILED","messageType":"command_result","commandId":…}
//
// and parks the row as reopenable. The shipped agent keeps what it sent, keyed
// by command id, and resends after 5 s / 15 s / 45 s (±25 %), at most three
// times; an ack, or an INVALID_MESSAGE rejection, forgets the record. A
// simulator that only counted the frame left the row parked, and a lab run read
// it as a lost command (#14534). The constants are copies of the unexported
// ones in the agent package; keep them in step.
const (
	resultProcessingFailedCode = "RESULT_PROCESSING_FAILED"
	invalidMessageCode         = "INVALID_MESSAGE"

	resultResendMaxAttempts   = 3
	resultResendBaseDelay     = 5 * time.Second
	resultResendBackoffFactor = 3.0
	resultResendMaxDelay      = 60 * time.Second
	resultResendJitter        = 0.25
	// resultResendTTL: an error frame for a record older than this is ignored.
	resultResendTTL = 10 * time.Minute
	// resultResendMaxEntries bounds the record; the shipped agent also bounds bytes.
	resultResendMaxEntries = 256
)

type sentResult struct {
	result   agentws.CommandResult
	lastSent time.Time
	resends  int
	timer    *time.Timer
}

// resultResender is the simulator's bounded record of results sent over the socket.
type resultResender struct {
	mu      sync.Mutex
	entries map[string]*sentResult
	scale   func() float64 // test pace scale for the backoff; 0 = real time
	rng     *rand.Rand
}

func newResultResender(scale func() float64, rng *rand.Rand) *resultResender {
	return &resultResender{entries: map[string]*sentResult{}, scale: scale, rng: rng}
}

func (r *resultResender) delay(attempt int) time.Duration {
	d := float64(resultResendBaseDelay) * math.Pow(resultResendBackoffFactor, float64(attempt-1))
	d = math.Min(d, float64(resultResendMaxDelay))
	d *= 1 + resultResendJitter*(r.rng.Float64()*2-1)
	if sc := r.scale(); sc > 0 {
		d *= sc
	}
	return time.Duration(d)
}

// record notes a result written to the socket. Re-recording keeps the resend count.
func (r *resultResender) record(res agentws.CommandResult) {
	if res.CommandID == "" {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	now := time.Now()
	for id, e := range r.entries {
		if now.Sub(e.lastSent) > resultResendTTL {
			r.removeLocked(id)
		}
	}
	if e, ok := r.entries[res.CommandID]; ok {
		e.result, e.lastSent = res, now
		return
	}
	for len(r.entries) >= resultResendMaxEntries {
		var oldestID string
		var oldest *sentResult
		for id, e := range r.entries {
			if oldest == nil || e.lastSent.Before(oldest.lastSent) {
				oldestID, oldest = id, e
			}
		}
		r.removeLocked(oldestID)
	}
	r.entries[res.CommandID] = &sentResult{result: res, lastSent: now}
}

func (r *resultResender) ack(id string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.removeLocked(id)
}

func (r *resultResender) removeLocked(id string) {
	if e, ok := r.entries[id]; ok {
		if e.timer != nil {
			e.timer.Stop()
		}
		delete(r.entries, id)
	}
}

// onProcessingFailed schedules a resend of id's result, unless one is already
// scheduled, the record is unknown or expired, or the attempts are spent.
func (r *resultResender) onProcessingFailed(id string, resend func(agentws.CommandResult)) {
	r.mu.Lock()
	defer r.mu.Unlock()
	e, ok := r.entries[id]
	if !ok {
		return
	}
	if time.Since(e.lastSent) > resultResendTTL {
		r.removeLocked(id)
		return
	}
	if e.timer != nil {
		return
	}
	if e.resends >= resultResendMaxAttempts {
		r.removeLocked(id)
		return
	}
	e.resends++
	e.timer = time.AfterFunc(r.delay(e.resends), func() {
		r.mu.Lock()
		cur, ok := r.entries[id]
		if !ok || cur != e || e.timer == nil {
			r.mu.Unlock()
			return
		}
		e.timer = nil
		res := e.result
		r.mu.Unlock()
		resend(res)
	})
}

func (r *resultResender) stop() {
	r.mu.Lock()
	defer r.mu.Unlock()
	for id := range r.entries {
		r.removeLocked(id)
	}
}

// handleResultFrame acts on an ack or error frame the way the shipped agent's
// read pump does (handleAckFrame / handleServerErrorFrame). It reports whether
// it consumed the frame.
func (s *wsSession) handleResultFrame(data []byte) bool {
	var f struct {
		Type        string `json:"type"`
		Code        string `json:"code"`
		MessageType string `json:"messageType"`
		CommandID   string `json:"commandId"`
	}
	if json.Unmarshal(data, &f) != nil || f.CommandID == "" {
		return false
	}
	switch {
	case f.Type == "ack":
		s.agent.resends.ack(f.CommandID)
		s.agent.acknowledged(s.link.session, f.CommandID)
	case f.Type == "error" && f.MessageType == "command_result":
		switch f.Code {
		case resultProcessingFailedCode:
			s.agent.resends.onProcessingFailed(f.CommandID, s.resubmit)
		case invalidMessageCode:
			s.agent.resends.ack(f.CommandID)
			s.agent.store.reject(s.link.session, f.CommandID)
		}
	default:
		return false
	}
	return true
}

// resubmit writes a scheduled resend. A stored result that is gone (acknowledged
// over REST, or lost with its store) is not sent again, and one that cannot be
// sent waits in the store for the next connect. For any other the simulator
// spends another of the same bounded attempts, so nothing is left to the TTL.
func (s *wsSession) resubmit(res agentws.CommandResult) {
	stored := isUUID(res.CommandID)
	if stored && s.agent.store.result(res.CommandID) == nil {
		s.agent.resends.ack(res.CommandID)
		return
	}
	if s.SendResult(res) == nil {
		s.agent.rec.CommandResultSent("ws")
		return
	}
	if !stored {
		s.agent.resends.onProcessingFailed(res.CommandID, s.resubmit)
	}
}
