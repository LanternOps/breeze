package sim

// Faults are injected transport and process faults, each a fraction of the
// events it applies to (0 = off, 1 = every one).
type Faults struct {
	// DropCommand loses a command after the server wrote it: the WebSocket
	// frame or the heartbeat response entry never reaches the agent.
	DropCommand float64 `json:"dropCommand,omitempty"`
	// DropResult loses a result after the agent wrote it; it is never retried.
	DropResult float64 `json:"dropResult,omitempty"`
	// Kill restarts the agent between acceptance and result: its queue, dedupe
	// set and unacknowledged results are gone, and its socket drops. No
	// interrupted-command report is sent for the command that was running.
	Kill float64 `json:"kill,omitempty"`
}

// fault draws once from the agent's deterministic source.
func (a *Agent) fault(fraction float64) bool {
	if fraction <= 0 {
		return false
	}
	a.rngMu.Lock()
	defer a.rngMu.Unlock()
	return a.rng.Float64() < fraction
}

// restart forgets what a killed process held in memory and drops its socket.
// The heartbeat and inventory loops keep their schedule.
func (a *Agent) restart() {
	// The socket goes first, so a frame it had buffered is not taken by the
	// "new" process.
	if s, ok := a.ws.(*wsSession); ok {
		s.kill()
	}
	a.seenMu.Lock()
	a.seen = map[string]struct{}{}
	for queued := true; queued; {
		select {
		case <-a.commands:
		default:
			queued = false
		}
	}
	a.seenMu.Unlock()
	a.resends.stop()
}

// kill closes the live socket without a close frame.
func (s *wsSession) kill() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.conn != nil {
		s.connected.Store(false)
		_ = s.conn.Close()
	}
}
