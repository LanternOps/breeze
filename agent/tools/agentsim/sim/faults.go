package sim

// Faults are injected transport and process faults, each a fraction of the
// events it applies to (0 = off, 1 = every one).
type Faults struct {
	// DropCommand loses a command after the server wrote it: the WebSocket
	// frame or the heartbeat response entry never reaches the agent. A re-send
	// is never dropped: the server sends only one per command, by design.
	DropCommand float64 `json:"dropCommand,omitempty"`
	// DropResult loses a result after the agent sent it, on the socket and over
	// REST. The stored result is sent again on the socket, on the next connect or
	// when the server asks, and each of those is a new draw. Without a socket
	// (--ws=false) nothing sends it again.
	DropResult float64 `json:"dropResult,omitempty"`
	// Kill restarts the agent between acceptance and result: its queue is gone
	// and its socket drops. The command store survives, so the commands it held
	// are reported interrupted on the next connect.
	Kill float64 `json:"kill,omitempty"`
	// Reinstall is Kill that also loses the command store.
	Reinstall float64 `json:"reinstall,omitempty"`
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

// restart ends the agent's process and starts the next one: what it held in
// memory is gone, its requests die with it and its socket drops. The command
// store survives, unless reinstall. The heartbeat and inventory loops keep
// their schedule.
func (a *Agent) restart(reinstall bool) {
	ledger := a.rec.Ledger()
	ledger.killed()
	a.intakeMu.Lock()
	if reinstall {
		ledger.storesLost(a.identity().DeviceID, a.store.reinstall())
	} else {
		for _, id := range a.store.restart() {
			ledger.ResultStored(id, "failed", interruptedCommandError)
		}
	}
	a.startProcess()
	a.seen = map[string]struct{}{}
	for queued := true; queued; {
		select {
		case <-a.commands:
		default:
			queued = false
		}
	}
	a.intakeMu.Unlock()
	a.resends.stop()
	// Last: a dial that raced with this sees the new session and gives up.
	if s, ok := a.ws.(*wsSession); ok {
		s.kill()
	}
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
