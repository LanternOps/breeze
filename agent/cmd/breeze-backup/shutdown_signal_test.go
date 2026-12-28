package main

import (
	"net"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
)

// #13804: on a shutdown signal the helper tells the agent, on its IPC
// connection, that it is exiting on purpose. The agent reads it ahead of the
// connection's end and reports a run in progress as stopped by a restart, not
// as a crash. The type must match sessionbroker.backupHelperStoppingType.
func TestAnnounceShutdownSignal_SendsStoppingNotice(t *testing.T) {
	agentSide, helperSide := net.Pipe()
	t.Cleanup(func() { _ = agentSide.Close(); _ = helperSide.Close() })
	agent := ipc.NewConn(agentSide)

	got := make(chan *ipc.Envelope, 1)
	go func() {
		env, err := agent.Recv()
		if err == nil {
			got <- env
		}
	}()

	announceShutdownSignal(ipc.NewConn(helperSide), time.Second)

	select {
	case env := <-got:
		if env.Type != "backup_helper_stopping" {
			t.Fatalf("type = %q, want backup_helper_stopping", env.Type)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the agent never received the stopping notice")
	}
}

// A shutdown must not wait on an agent that is not reading: the notice is
// best effort and bounded, so the helper still exits promptly.
func TestAnnounceShutdownSignal_AgentNotReading_ReturnsWithinBound(t *testing.T) {
	agentSide, helperSide := net.Pipe()
	t.Cleanup(func() { _ = agentSide.Close(); _ = helperSide.Close() })

	start := time.Now()
	announceShutdownSignal(ipc.NewConn(helperSide), 50*time.Millisecond)

	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("announceShutdownSignal blocked %v on an agent that was not reading", elapsed)
	}
}
