package heartbeat

import (
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/workerpool"
)

// #15000: the websocket client gives each desktop session and tunnel a lane of
// its own. The worker pool behind it can be as small as one worker, so a stuck
// stream must not hold one, and a stop must not need one.
func TestStreamCommandsAndStopsNeedNoPoolWorker(t *testing.T) {
	for _, cmdType := range []string{
		tools.CmdTunnelData, tools.CmdTunnelClose, tools.CmdDesktopInput,
		tools.CmdDesktopStreamStop, tools.CmdStopDesktop,
	} {
		t.Run(cmdType, func(t *testing.T) {
			original := handlerRegistry[cmdType]
			t.Cleanup(func() { handlerRegistry[cmdType] = original })
			handlerRegistry[cmdType] = func(*Heartbeat, Command) tools.CommandResult {
				return tools.CommandResult{Status: "completed"}
			}
			h := &Heartbeat{pool: workerpool.New(1, 1), stopChan: make(chan struct{})}
			release := make(chan struct{})
			defer close(release)
			started := make(chan struct{})
			h.pool.Submit(func() { close(started); <-release })
			<-started

			done := make(chan tools.CommandResult, 1)
			go func() { done <- h.executeCommandViaPool(Command{ID: "c-" + cmdType, Type: cmdType}) }()
			select {
			case result := <-done:
				if result.Status != "completed" {
					t.Fatalf("result = %+v", result)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("waited for a pool worker")
			}
		})
	}
}
