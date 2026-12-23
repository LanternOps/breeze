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
// underWay holds the sessions whose input was still being handled. A key-down
// on its way to the input handler can land after the first release, so such a
// session gets a second one when that input is through. Only that session: the
// agent can be connected again by then, and the others may hold keys anew.
//
// It must not block: it runs on the reconnect loop (Client.OnDisconnected).
func (h *Heartbeat) onCommandConnectionLost(underWay map[string]<-chan struct{}) {
	go func() {
		defer observability.Recoverer("heartbeat.commandConnectionLost")
		sessions, released := h.wsDesktopMgr.ReleaseHeldInput(desktop.ReleaseReasonConnectionLost)
		if sessions > 0 {
			log.Info("command connection lost: released the held input of the remote desktop sessions",
				"sessions", sessions, "released", released)
		}
		for id, through := range underWay {
			go h.releaseWhenThrough(id, through)
		}
	}()
}

// releaseWhenThrough is the second release of onCommandConnectionLost.
func (h *Heartbeat) releaseWhenThrough(id string, through <-chan struct{}) {
	defer observability.Recoverer("heartbeat.commandConnectionLost")
	<-through
	if released := h.wsDesktopMgr.ReleaseHeldInputOf(id, desktop.ReleaseReasonConnectionLost); released > 0 {
		log.Info("command connection lost: released input that was still being handled",
			"sessionId", id, "released", released)
	}
}
