package logging

import (
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/parked"
)

type batchReceiver struct {
	t         *testing.T
	requests  int
	refuse    func(int) bool
	delivered []string
}

func (r *batchReceiver) RoundTrip(req *http.Request) (*http.Response, error) {
	body, err := io.ReadAll(req.Body)
	_ = req.Body.Close()
	if err != nil {
		return nil, err
	}
	r.requests++
	resp := &http.Response{Request: req, StatusCode: http.StatusOK, Body: http.NoBody}
	if r.refuse != nil && r.refuse(r.requests) {
		resp.StatusCode = http.StatusForbidden
		resp.Body = io.NopCloser(strings.NewReader(`{"error":"device_pending_assignment"}`))
		return resp, nil
	}
	for _, e := range decodeShippedLogs(r.t, body) {
		r.delivered = append(r.delivered, e.Message)
	}
	return resp, nil
}

func (r *batchReceiver) shipper(st *parked.State) *Shipper {
	return NewShipper(ShipperConfig{
		ServerURL: func() string { return "https://example.test" }, AgentID: "test-agent",
		AuthToken: testToken("tok"), Parked: st,
		HTTPClient: parked.WrapClient(&http.Client{Transport: r}, st),
	})
}

func (r *batchReceiver) wantDelivered(n int) {
	r.t.Helper()
	want := make([]string, n)
	for i := range want {
		want[i] = fmt.Sprintf("entry-%d", i)
	}
	if !slices.Equal(r.delivered, want) {
		r.t.Fatalf("delivered %d entries, want entry-0 through entry-%d in order: %v", len(r.delivered), n-1, r.delivered)
	}
}

type assigningTransport struct {
	base  http.RoundTripper
	state *parked.State
}

func (a assigningTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	resp, err := a.base.RoundTrip(req)
	if err == nil && resp.StatusCode == http.StatusForbidden {
		a.state.ObserveBeat(false)
	}
	return resp, err
}

func TestShipperAssignmentDuringFlushDeliversWithoutAnotherTick(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newSeamFixture(t, true, 0)
		st := parked.New()
		r := &batchReceiver{t: t, refuse: func(n int) bool { return n == 1 }}
		s := r.shipper(st)
		s.httpClient.Transport = assigningTransport{s.httpClient.Transport, st}
		s.Start()
		defer s.Stop()
		for _, e := range makeEntries(3) {
			s.Enqueue(e)
		}
		synctest.Wait()
		fireTick(t, f)
		synctest.Wait()
		if got := s.DroppedLogCount(); got != 0 {
			t.Fatalf("dropped on assignment = %d, want 0", got)
		}
		r.wantDelivered(3)
	})
}

func TestShipperHoldsParkedRefusalFromUnwrappedClient(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newSeamFixture(t, true, 0)
		st := parked.New()
		r := &batchReceiver{t: t, refuse: func(n int) bool {
			if n == 1 {
				st.ObserveBeat(true)
				return true
			}
			return false
		}}
		s := r.shipper(st)
		s.httpClient.Transport = r
		s.Start()
		defer s.Stop()
		for _, e := range makeEntries(3) {
			s.Enqueue(e)
		}
		synctest.Wait()
		fireTick(t, f)
		synctest.Wait()
		if snap := s.HealthSnapshot(); snap.QueueDepth != 3 || snap.Dropped != 0 {
			t.Fatalf("parked depth=%d dropped=%d, want 3 and 0", snap.QueueDepth, snap.Dropped)
		}
		r.wantDelivered(0)
		st.ObserveBeat(false)
		synctest.Wait()
		r.wantDelivered(3)
	})
}

func TestShipperMidBatchRefusalPreservesOrderDuringRefill(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		newSeamFixture(t, true, 0)
		st := parked.New()
		refillDone := make(chan struct{})
		r := &batchReceiver{t: t, refuse: func(n int) bool {
			if n == 2 {
				<-refillDone
				return true
			}
			return false
		}}
		s := r.shipper(st)
		const overflow = 3
		entries := makeEntries(defaultMaxBatchSize + defaultBufferSize + overflow)
		for _, e := range entries[:defaultMaxBatchSize] {
			s.Enqueue(e)
		}
		s.Start()
		defer s.Stop()
		synctest.Wait() // The second chunk is in flight.
		for _, e := range entries[defaultMaxBatchSize:] {
			s.Enqueue(e)
		}
		close(refillDone)
		synctest.Wait()
		r.wantDelivered(maxEntriesPerShipRequest)
		if got, want := s.HealthSnapshot().QueueDepth, len(entries)-overflow-maxEntriesPerShipRequest; got != want {
			t.Fatalf("depth while parked = %d, want %d", got, want)
		}
		st.ObserveBeat(false)
		synctest.Wait()
		s.Stop() // Flush the final partial batch.
		r.wantDelivered(len(entries) - overflow)
		if got := s.DroppedLogCount(); got != overflow {
			t.Fatalf("dropped = %d, want %d", got, overflow)
		}
	})
}

func TestShipperShutdownWithFullHeldBatchAndBuffer(t *testing.T) {
	for _, reason := range []string{"parked", "Retry-After"} {
		t.Run(reason, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				f := newSeamFixture(t, false, 0)
				st := parked.New()
				r := &batchReceiver{t: t}
				s := r.shipper(st)
				if reason == "parked" {
					st.ObserveBeat(true)
				} else {
					s.carryRetryAfter(5 * time.Minute)
				}
				entries := makeEntries(defaultMaxBatchSize + defaultBufferSize)
				for _, e := range entries[:defaultMaxBatchSize] {
					s.Enqueue(e)
				}
				s.Start()
				defer s.Stop()
				synctest.Wait()
				for _, e := range entries[defaultMaxBatchSize:] {
					s.Enqueue(e)
				}
				if got := len(s.buffer); got != cap(s.buffer) {
					t.Fatalf("buffer = %d, want %d", got, cap(s.buffer))
				}
				if got := s.HealthSnapshot().QueueDepth; got != len(entries) {
					t.Fatalf("depth during hold = %d, want %d", got, len(entries))
				}
				if r.requests != 0 {
					t.Fatalf("requests during hold = %d, want 0", r.requests)
				}
				s.Stop()
				snap := s.HealthSnapshot()
				if snap.QueueDepth != 0 {
					t.Fatalf("depth after shutdown = %d, want 0", snap.QueueDepth)
				}
				if reason == "parked" {
					if r.requests != 0 || snap.Dropped != int64(len(entries)) {
						t.Fatalf("parked shutdown: requests=%d dropped=%d, want 0 and %d", r.requests, snap.Dropped, len(entries))
					}
				} else {
					r.wantDelivered(len(entries))
					if snap.Dropped != 0 || len(f.waits) != 0 {
						t.Fatalf("Retry-After shutdown: dropped=%d waits=%d, want 0 for both", snap.Dropped, len(f.waits))
					}
				}
			})
		})
	}
}
