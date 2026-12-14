package main

import (
	"log/slog"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
)

// backupHelperStoppingType tells the agent that this helper is exiting because
// it received a shutdown signal (#13804). The agent reads it ahead of the
// connection's end, so a run in progress is reported as stopped by a restart
// or shutdown rather than as a crash, whichever of this exit and the agent's
// own stop of the helper comes first. It must stay in step with
// sessionbroker.backupHelperStoppingType. An agent that predates it logs an
// unknown message type and ignores it.
const backupHelperStoppingType = "backup_helper_stopping"

// shutdownNoticeWait bounds how long the shutdown path waits to hand the notice
// to the agent. Best effort: an agent that is not reading must not hold up an
// exit the OS may enforce within seconds.
const shutdownNoticeWait = 2 * time.Second

// announceShutdownSignal sends the stopping notice and returns once it is
// written or wait has passed. Only the shutdown-signal path calls it: a crash,
// a kill or an OOM never sends it, so those still read as the helper exiting
// unexpectedly.
func announceShutdownSignal(conn *ipc.Conn, wait time.Duration) {
	sent := make(chan error, 1)
	go func() {
		sent <- conn.SendTyped("stopping", backupHelperStoppingType, map[string]string{"reason": "signal"})
	}()
	select {
	case err := <-sent:
		if err != nil {
			slog.Warn("could not tell the agent this helper is stopping on a shutdown signal", "error", err.Error())
		}
	case <-time.After(wait):
		slog.Warn("timed out telling the agent this helper is stopping on a shutdown signal", "wait", wait.String())
	}
}
