package sim

import (
	"encoding/json"
	"slices"
	"sync"
	"time"

	agentws "github.com/breeze-rmm/agent/internal/websocket"
)

// The agent's side of command reconcile on one connection (spec §5): a hello
// if the server advertises the capability, answers from the store, and every
// unacknowledged result sent again after a connect or a "finished" answer.

// handleReconcileFrame acts on the welcome and on a reconcile request, and
// reports whether it consumed the frame.
func (s *wsSession) handleReconcileFrame(typ string, data []byte) bool {
	switch typ {
	case "connected":
		var welcome struct {
			Capabilities []string `json:"capabilities"`
		}
		_ = json.Unmarshal(data, &welcome)
		s.welcomed(slices.Contains(welcome.Capabilities, agentws.CommandReconcileCapability))
	case agentws.ReconcileRequestType:
		s.agent.rec.ReconcileFrame("request")
		var req agentws.ReconcileRequest
		if json.Unmarshal(data, &req) == nil && s.link.helloSent {
			s.answer(req)
		}
	default:
		return false
	}
	return true
}

// welcomed offers reconcile if the server knows it, then sends again what it
// has not acknowledged.
func (s *wsSession) welcomed(reconcile bool) {
	a, hello := s.agent, s.agent.store.hello()
	if hello.SessionID != s.link.session {
		return // killed: this process says nothing more
	}
	if reconcile && s.writeJSON(hello) == nil {
		s.link.helloSent = true
		a.rec.ReconcileFrame("hello")
	}
	if s.link.reconnect {
		a.store.openAtReconnect(s.link.since)
	}
	s.link.replay.add(a.store.unacknowledged())
}

func (s *wsSession) answer(req agentws.ReconcileRequest) {
	a := s.agent
	answer, replays := a.store.answer(s.link.session, req)
	if answer == nil {
		return
	}
	sent := s.writeJSON(answer) == nil
	if sent {
		a.rec.ReconcileFrame("answer")
	}
	for _, item := range answer.Answers {
		// Queued before the reconnect and unresolved after it: the only commands
		// of the reconnect series that the store may never have listed.
		if s.link.reconnect && a.rec.Ledger().dispatchedBefore(item.ID, s.link.since) {
			a.store.openSince(item.ID, s.link.since)
		}
		if !sent {
			continue
		}
		a.rec.ReconcileAnswered(item.State)
		if item.State == agentws.ReconcileNeverAccepted {
			a.rec.Ledger().Disowned(item.ID)
		}
	}
	s.link.replay.add(replays)
}

// The agent's replay pace (spec §5.6): well inside the server's per-socket
// message budget.
const (
	replayInterval       = 100 * time.Millisecond
	replayBytesPerSecond = 1 << 20
)

// replayPause is how long to wait after a result of size bytes.
func replayPause(size int64) time.Duration {
	return max(replayInterval, time.Duration(float64(size)/replayBytesPerSecond*float64(time.Second)))
}

// resultReplay sends stored results again on one connection, oldest first.
type resultReplay struct {
	s    *wsSession
	stop <-chan struct{}

	mu      sync.Mutex
	queue   []string
	running bool
}

// add queues results, except those already waiting.
func (r *resultReplay) add(ids []string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, id := range ids {
		if !slices.Contains(r.queue, id) {
			r.queue = append(r.queue, id)
		}
	}
	if len(r.queue) > 0 && !r.running {
		r.running = true
		r.s.agent.inflight.Go(r.run)
	}
}

func (r *resultReplay) run() {
	for {
		r.mu.Lock()
		if len(r.queue) == 0 {
			r.running = false
			r.mu.Unlock()
			return
		}
		id := r.queue[0]
		r.queue = r.queue[1:]
		r.mu.Unlock()

		size := r.s.agent.sendStored(id)
		if size == 0 {
			continue // acknowledged while it waited
		}
		pause := replayPause(size)
		if scale := r.s.agent.cfg.wsPaceScale; scale > 0 {
			pause = time.Duration(float64(pause) * scale)
		}
		timer := time.NewTimer(pause)
		select {
		case <-r.stop:
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}
