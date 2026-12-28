package logging

import (
	"compress/gzip"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/parked"
)

// #8318 D-1a: while parked the shipper holds its batch (no request at all),
// ships it as soon as the device is assigned, and drops it without a request
// at shutdown. These tests swap package seams: no t.Parallel().

func newParkedShipper(rs *raServer, st *parked.State) *Shipper {
	return NewShipper(ShipperConfig{
		ServerURL:  func() string { return rs.URL },
		AgentID:    "test-agent",
		AuthToken:  testToken("tok"),
		MinLevel:   "debug",
		HTTPClient: rs.Client(),
		Parked:     st,
	})
}

func fireTick(t *testing.T, f *seamFixture) {
	t.Helper()
	select {
	case f.ticks <- time.Now():
	case <-time.After(hangGuard):
		t.Fatal("ship loop did not take the tick")
	}
}

func TestShipperHoldsWhileParkedAndShipsOnAssignment(t *testing.T) {
	f := newSeamFixture(t, true, 0)
	rs := newRAServer(t, http.StatusOK, "")
	st := parked.New()
	st.ObserveBeat(true)
	s := newParkedShipper(rs, st)
	s.Start()
	t.Cleanup(s.Stop)

	for _, e := range makeEntries(3) {
		s.Enqueue(e)
	}
	waitFor(t, "entries pulled into the batch", func() bool { return len(s.buffer) == 0 })
	// Two ticks: neither ships while parked.
	fireTick(t, f)
	fireTick(t, f)
	if n := rs.requests.Load(); n != 0 {
		t.Fatalf("requests while parked = %d, want 0", n)
	}

	// Assigned: the held batch ships without waiting for a tick.
	st.ObserveBeat(false)
	waitFor(t, "held batch shipped on assignment", func() bool { return rs.requests.Load() == 1 })
	if got := s.DroppedLogCount(); got != 0 {
		t.Fatalf("dropped = %d, want 0", got)
	}
}

func TestShipperDropsHeldEntriesAtShutdownWhileParked(t *testing.T) {
	newSeamFixture(t, true, 0)
	rs := newRAServer(t, http.StatusOK, "")
	st := parked.New()
	st.ObserveBeat(true)
	s := newParkedShipper(rs, st)
	s.Start()

	for _, e := range makeEntries(4) {
		s.Enqueue(e)
	}
	s.Stop()
	if n := rs.requests.Load(); n != 0 {
		t.Fatalf("requests at a parked shutdown = %d, want 0", n)
	}
	if got := s.DroppedLogCount(); got != 4 {
		t.Fatalf("dropped = %d, want 4", got)
	}
}

// Memory stays bounded while parked: a full batch stops pulling, the buffer
// fills, and Enqueue drops (and counts) the rest.
func TestShipperParkedHoldIsBounded(t *testing.T) {
	f := newSeamFixture(t, true, 0)
	rs := newRAServer(t, http.StatusOK, "")
	st := parked.New()
	st.ObserveBeat(true)
	s := newParkedShipper(rs, st)
	s.Start()
	t.Cleanup(s.Stop)

	total := defaultMaxBatchSize + defaultBufferSize + 25
	for range total {
		s.Enqueue(makeEntries(1)[0])
	}
	fireTick(t, f)
	waitFor(t, "overflow counted", func() bool { return s.DroppedLogCount() >= 25 })
	if n := rs.requests.Load(); n != 0 {
		t.Fatalf("requests while parked = %d, want 0", n)
	}
}

func TestShipperUnwiredParkedShipsAsBefore(t *testing.T) {
	f := newSeamFixture(t, true, 0)
	rs := newRAServer(t, http.StatusOK, "")
	s := newParkedShipper(rs, nil)
	s.Start()
	t.Cleanup(s.Stop)
	for _, e := range makeEntries(2) {
		s.Enqueue(e)
	}
	waitFor(t, "entries pulled into the batch", func() bool { return len(s.buffer) == 0 })
	fireTick(t, f)
	waitFor(t, "batch shipped", func() bool { return rs.requests.Load() == 1 })
}

// The first request after the device is parked is how the shipper learns it:
// that refused batch is held and shipped on assignment, not dropped.
func TestShipperHoldsTheBatchThatMeetsTheFirstParkedRefusal(t *testing.T) {
	f := newSeamFixture(t, true, 0)
	var assigned atomic.Bool
	var requests atomic.Int32
	delivered := make(chan int, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if !assigned.Load() {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":"device_pending_assignment"}`))
			return
		}
		gz, err := gzip.NewReader(r.Body)
		if err != nil {
			t.Errorf("gzip: %v", err)
			return
		}
		var body struct {
			Logs []json.RawMessage `json:"logs"`
		}
		if err := json.NewDecoder(gz).Decode(&body); err != nil {
			t.Errorf("decode: %v", err)
			return
		}
		select {
		case delivered <- len(body.Logs):
		case <-r.Context().Done():
		}
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(srv.Close)

	st := parked.New()
	s := NewShipper(ShipperConfig{
		ServerURL:  func() string { return srv.URL },
		AgentID:    "test-agent",
		AuthToken:  testToken("tok"),
		MinLevel:   "debug",
		HTTPClient: parked.WrapClient(srv.Client(), st),
		Parked:     st,
	})
	s.Start()
	t.Cleanup(s.Stop)

	for _, e := range makeEntries(3) {
		s.Enqueue(e)
	}
	waitFor(t, "entries pulled into the batch", func() bool { return len(s.buffer) == 0 })
	entered := st.Changed()
	fireTick(t, f)
	select {
	case <-entered:
	case <-time.After(hangGuard):
		t.Fatal("timed out waiting for the refused request to park the device")
	}
	// Held from then on: further ticks send nothing.
	fireTick(t, f)
	fireTick(t, f)
	if n := requests.Load(); n != 1 {
		t.Fatalf("requests while parked = %d, want 1 (the one refused)", n)
	}
	if got := s.DroppedLogCount(); got != 0 {
		t.Fatalf("dropped after the refusal = %d, want 0", got)
	}

	assigned.Store(true)
	st.ObserveBeat(true)
	st.ObserveBeat(false)
	select {
	case got := <-delivered:
		if got != 3 {
			t.Fatalf("delivered on assignment = %d entries, want 3", got)
		}
	case <-time.After(hangGuard):
		t.Fatal("timed out waiting for the refused entries to ship on assignment")
	}
	if got := s.DroppedLogCount(); got != 0 {
		t.Fatalf("dropped = %d, want 0", got)
	}
}

func TestShipperKeepsRefusedChunkWhenInputBufferIsFull(t *testing.T) {
	st := parked.New()
	var requests atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if requests.Add(1) == 2 {
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":"device_pending_assignment"}`))
		}
	}))
	t.Cleanup(srv.Close)
	s := NewShipper(ShipperConfig{
		ServerURL:  func() string { return srv.URL },
		AgentID:    "test-agent",
		AuthToken:  testToken("tok"),
		HTTPClient: parked.WrapClient(srv.Client(), st),
		Parked:     st,
	})
	for _, e := range makeEntries(cap(s.buffer)) {
		s.Enqueue(e)
	}
	batch := makeEntries(maxEntriesPerShipRequest + 1)
	want := batch[maxEntriesPerShipRequest].Message
	held := s.shipHeld(batch)
	if got, wantDepth := s.HealthSnapshot().QueueDepth, len(s.buffer)+1; got != wantDepth {
		t.Fatalf("depth with one refused entry = %d, want %d", got, wantDepth)
	}
	if len(held) != 1 || held[0].Message != want {
		t.Fatalf("held = %v, want only %q", held, want)
	}
	if got := s.DroppedLogCount(); got != 0 {
		t.Fatalf("dropped = %d, want the refused chunk held for assignment", got)
	}
}
