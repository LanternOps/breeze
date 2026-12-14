package workspaceindex

import (
	"context"
	"fmt"
	"net/http"
	"sync/atomic"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/parked"
	"github.com/breeze-rmm/agent/internal/secmem"
)

// #8318 D-1a with #12761: the loop's first fetch runs before the first
// heartbeat, so a parked device takes one parked 403 at startup. That refusal
// must neither back the poll off nor start a refusal run, and assignment must
// fetch at once with a clean run.

// newParkedTestClient is newTestClient with the agent's parked transport, as
// agentapp wires it (parked.WrapClient), so a parked 403 enters st.
func newParkedTestClient(t *testing.T, handler http.Handler, st *parked.State) *Client {
	t.Helper()
	serverURL, httpClient := newHTTPTestEndpoint(handler, "server.test")
	token := secmem.NewSecureString("agent-secret")
	t.Cleanup(token.Zero)
	return NewClient(ClientConfig{
		ServerURL:  func() string { return serverURL },
		AgentID:    "agent-1",
		AuthToken:  token,
		HTTPClient: parked.WrapClient(httpClient, st),
	})
}

func TestStartLoopStartupParkedRefusalFetchesAtOnceOnAssignment(t *testing.T) {
	var assigned atomic.Bool
	var fetches atomic.Int32
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fetches.Add(1)
		if !assigned.Load() {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			_, _ = fmt.Fprintf(w, `{"error":%q}`, parked.RefusalCode)
			return
		}
		writeLoopConfig(t, w, CrawlConfig{Enabled: true, PollIntervalSeconds: 60})
	})
	st := parked.New()
	clock := &clockedLoop{}
	// The clock never moves: any back-off left by the startup refusal would
	// hold the post-assignment fetch forever.
	clock.Store(time.Date(2026, time.November, 28, 0, 0, 0, 0, time.UTC).UnixNano())

	ctx, cancel := context.WithCancel(context.Background())
	done := StartLoop(ctx, Deps{
		Client: newParkedTestClient(t, handler, st),
		Log:    loopTestLogger(),
		Parked: st,
		Now: func() time.Time {
			clock.nowCalls.Add(1)
			return time.Unix(0, clock.nowNanos.Load())
		},
		// Long enough that no tick lands during the test: the fetch after
		// assignment must come from the parked-state wake, not a tick.
		TickInterval: time.Hour,
	})
	defer func() {
		cancel()
		waitLoopSignal(t, done, "loop shutdown")
	}()

	// Startup: the loop fetches before any heartbeat and is refused; the
	// transport parks the device.
	waitLoopCondition(t, func() bool { return fetches.Load() == 1 && st.Parked() }, "startup refusal parks the device")
	// The first heartbeat confirms the parked state.
	st.ObserveBeat(true)
	if got := fetches.Load(); got != 1 {
		t.Fatalf("fetches while parked = %d, want 1", got)
	}

	// Assignment: the next beat no longer says parked.
	assigned.Store(true)
	st.ObserveBeat(false)
	waitLoopCondition(t, func() bool { return fetches.Load() == 2 }, "fetch right after assignment")
}

func TestStartLoopTransientUnavailableAfterAssignmentKeepsTheGracePeriod(t *testing.T) {
	server := newIndexingServer(t)
	server.parkedState = parked.New()
	server.parkedRefusal.Store(true)
	l := startIndexingLoopWithServer(t, nil, server)

	// The device is parked (a reattach source, say): its next poll is refused
	// with the parked 403, which the transport notes.
	server.status.Store(http.StatusForbidden)
	l.fetchAt(t, 2*time.Minute, 2)
	waitLoopCondition(t, server.parkedState.Parked, "parked by the refusal")
	server.parkedState.ObserveBeat(true)

	// Assigned two hours later, past both unavailableStopGrace and any
	// back-off that refusal could have set (so this checks the refusal run,
	// not the wake). The fetch it triggers meets a transient 503: that is the
	// first refusal of a new run, so indexing keeps running.
	server.status.Store(http.StatusServiceUnavailable)
	l.clock.Store(l.base.Add(2 * time.Hour).UnixNano())
	server.parkedState.ObserveBeat(false)
	waitLoopCondition(t, func() bool { return server.fetches.Load() == 3 }, "fetch right after assignment")
	l.assertStillIndexing(t, "after one 503 following assignment")

	// The grace period still applies to the new run: a second 503 past it
	// stops indexing as #12761 intends.
	l.fetchAt(t, 4*time.Hour, 4)
	l.assertStopped(t, "after a sustained 503 run")
}
