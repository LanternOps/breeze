package desktop

import (
	"sync"
	"sync/atomic"

	"github.com/breeze-rmm/agent/internal/remote/rtcguard"
)

// ReleaseReasonConnectionLost is the reason given to ReleaseHeldInput when the
// connection that carries the input of these sessions is gone.
const ReleaseReasonConnectionLost = "connection_lost"

// publishLiveLocked republishes the running streams for the readers that must
// not wait for mu, which a start or a stop holds while it works. The caller
// holds mu.
func (m *WsSessionManager) publishLiveLocked() {
	live := make([]*WsStreamSession, 0, len(m.sessions))
	for _, session := range m.sessions {
		live = append(live, session)
	}
	m.live.Store(&live)
}

func (m *WsSessionManager) liveSessions() []*WsStreamSession {
	if live := m.live.Load(); live != nil {
		return *live
	}
	return nil
}

// HasLiveSession reports whether a stream is running. It never waits.
func (m *WsSessionManager) HasLiveSession() bool { return len(m.liveSessions()) > 0 }

// ReleaseHeldInput releases every key and button the running streams hold on
// this device, all streams at once. The streams can continue. It returns how many
// streams there are, and how many keys and buttons were released. A stream
// whose input handler hangs is given up after its close timeout; its release
// then runs as soon as the handler returns.
func (m *WsSessionManager) ReleaseHeldInput(reason string) (sessions, released int) {
	return releaseHeldInputOf(m.liveSessions(), reason)
}

// ReleaseHeldInputOf is ReleaseHeldInput for one stream. It returns 0 if that
// stream does not run.
func (m *WsSessionManager) ReleaseHeldInputOf(id, reason string) (released int) {
	for _, session := range m.liveSessions() {
		if session.id == id {
			_, released = releaseHeldInputOf([]*WsStreamSession{session}, reason)
		}
	}
	return released
}

func releaseHeldInputOf(live []*WsStreamSession, reason string) (sessions, released int) {
	var total atomic.Int64
	var wg sync.WaitGroup
	for _, session := range live {
		input, ok := session.inputHandler.(*SafeInput)
		if !ok {
			continue
		}
		wg.Go(rtcguard.Func("held input release", func() {
			total.Add(int64(input.ReleaseAll(reason)))
		}))
	}
	wg.Wait()
	return len(live), int(total.Load())
}
