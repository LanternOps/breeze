package heartbeat

import (
	"github.com/breeze-rmm/agent/internal/observability"
	"github.com/breeze-rmm/agent/internal/remote/desktop"
)

// onCommandConnectionLost releases what the WebSocket desktop sessions hold
// down, because the key-ups come over the connection that is gone. The sessions
// can continue. Every loss counts, also one the agent caused itself: a hold that is
// lost for a moment is a nuisance, a key that stays down is worse.
//
// inputDone closes once no input of the lost connection is being handled any
// more. A key-down that was on its way to the input handler can land after the
// first release, so then there is a second one.
//
// It must not block: it runs on the reconnect loop (Client.OnDisconnected).
func (h *Heartbeat) onCommandConnectionLost(inputDone <-chan struct{}) {
	go func() {
		defer observability.Recoverer("heartbeat.commandConnectionLost")
		settled := false
		select {
		case <-inputDone:
			settled = true
		default:
		}
		sessions, released := h.wsDesktopMgr.ReleaseHeldInput(desktop.ReleaseReasonConnectionLost)
		if sessions > 0 {
			log.Info("command connection lost: released the held input of the remote desktop sessions",
				"sessions", sessions, "released", released)
		}
		if settled {
			return
		}
		<-inputDone
		if sessions, released = h.wsDesktopMgr.ReleaseHeldInput(desktop.ReleaseReasonConnectionLost); released > 0 {
			log.Info("command connection lost: released input that was still being handled",
				"sessions", sessions, "released", released)
		}
	}()
}
