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
// agent can be connected again by then, and the others may hold keys anew. For
// the same reason it does not wait until every session has had its first
// release, which takes seconds when one of them hangs.
//
// The two releases of a session may run in either order. The second is asked for
// only when no input of the lost connection can come any more, and each releases
// all that the session holds at that moment. So if the second overtakes the
// first, it releases everything, and the first, which is asked for at once and so
// before the agent is connected again, finds nothing.
//
// It must not block: it runs on the reconnect loop (Client.OnDisconnected).
func (h *Heartbeat) onCommandConnectionLost(underWay map[string]<-chan struct{}) {
	go func() {
		defer observability.Recoverer("heartbeat.commandConnectionLost")
		for id, through := range underWay {
			go h.releaseWhenThrough(id, through)
		}
		sessions, released := h.wsDesktopMgr.ReleaseHeldInput(desktop.ReleaseReasonConnectionLost)
		if sessions > 0 {
			log.Info("command connection lost: released the held input of the remote desktop sessions",
				"sessions", sessions, "released", released)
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
