package websocket

import (
	"errors"
	"math/rand/v2"
	"net/http"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

const (
	unlisted4042 = 4042
	afterStable  = time.Minute
)

func always() bool { return true }

func newTestWaits(rnd func() float64, wanted func() bool) *reconnectWaits {
	return &reconnectWaits{backoff: newReconnectBackoff(rnd), wanted: wanted}
}

// brokenAfter is a connection that broke without a close frame.
func (w *reconnectWaits) brokenAfter(lasted time.Duration) time.Duration {
	return w.afterLoss(disconnectAbnormal, websocket.CloseAbnormalClosure, lasted, 0, false)
}

var errNoRoute = errors.New("no route to host")

func refusedWith(status int, header http.Header) error {
	if header == nil {
		header = http.Header{}
	}
	return newUpgradeRefusedError(&http.Response{StatusCode: status, Header: header, Body: http.NoBody},
		websocket.ErrBadHandshake, fakeWSEpoch)
}

// Without a live session not one wait differs from the plain backoff, for the
// same random source, over a long mix of losses and failed dials.
func TestWaitsWithoutALiveSessionAreThePlainBackoff(t *testing.T) {
	clk := installFakeWSClock(t)
	for name, wanted := range map[string]func() bool{
		"never asked": nil,
		"no session":  func() bool { return false },
	} {
		t.Run(name, func(t *testing.T) {
			source := func() func() float64 { return rand.New(rand.NewPCG(15154, 1)).Float64 }
			w, plain := newTestWaits(source(), wanted), newReconnectBackoff(source())
			choose := rand.New(rand.NewPCG(15154, 2))
			codes := []int{1000, 1001, 1006, 1008, 1011, 1012, 4001, 4002, 4008, 4040, 4041, unlisted4042}
			dialErrors := []error{errNoRoute, refusedWith(401, nil), refusedWith(502, nil),
				refusedWith(503, http.Header{"Retry-After": {"20"}})}
			for i := range 5000 {
				var got, want time.Duration
				if choose.IntN(2) == 0 {
					err := dialErrors[choose.IntN(len(dialErrors))]
					got, want = w.afterDialFailure(err), plain.afterDialFailure(err)
				} else {
					lasted := time.Duration(choose.IntN(60)) * time.Second
					local, drained := choose.IntN(5) == 0, choose.IntN(5) == 0
					code := codes[choose.IntN(len(codes))]
					var readErr error = &websocket.CloseError{Code: code}
					if code == websocket.CloseAbnormalClosure {
						readErr = errNoRoute
					}
					kind, code := classifyDisconnect(readErr, local)
					got = w.afterLoss(kind, code, lasted, 20*time.Second, drained)
					if drained {
						want = plain.afterDrainedDisconnect(kind, lasted, 20*time.Second)
					} else {
						want = plain.afterDisconnect(kind, lasted)
					}
				}
				if got != want {
					t.Fatalf("wait %d = %v, want %v", i, got, want)
				}
				clk.Advance(got)
			}
		})
	}
}

// The plain backoff itself, in numbers taken before the quick return existed.
func TestPlainBackoffNumbers(t *testing.T) {
	b := newReconnectBackoff(rand.New(rand.NewPCG(15154, 3)).Float64)
	got := []time.Duration{
		b.afterDisconnect(disconnectAbnormal, afterStable),
		b.afterDialFailure(errNoRoute),
		b.afterDialFailure(refusedWith(503, http.Header{"Retry-After": {"20"}})),
		b.afterDialFailure(errNoRoute),
		b.afterDisconnect(disconnectServerNormal, time.Second),
		b.afterDisconnect(disconnectServerNormal, afterStable),
		b.afterDisconnect(disconnectLocal, afterStable),
		b.afterDrainedDisconnect(disconnectAbnormal, afterStable, 20*time.Second),
	}
	want := []time.Duration{26564682016, 1870411363, 22641649590, 10098898660, 19292666479, 26919043375, 836915539, 18322442251}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("wait %d = %d, want %d", i, got[i], want[i])
		}
	}
}

func TestQuickWaits(t *testing.T) {
	for _, tt := range []struct {
		rnd         float64
		first, next time.Duration
	}{
		{0, 250 * time.Millisecond, time.Second},
		{0.25, 687500 * time.Microsecond, 1500 * time.Millisecond},
		{1, 2 * time.Second, 3 * time.Second},
	} {
		clk := installFakeWSClock(t)
		w := newTestWaits(fixedRand(tt.rnd), always)
		start := clk.Now()
		wait := w.brokenAfter(afterStable)
		if wait != tt.first {
			t.Fatalf("rnd %v: first wait = %v, want %v", tt.rnd, wait, tt.first)
		}
		quick := 1
		for {
			clk.Advance(wait)
			if wait = w.afterDialFailure(errNoRoute); wait != tt.next {
				break
			}
			if quick++; quick > 20 {
				t.Fatalf("rnd %v: the quick tries do not end", tt.rnd)
			}
		}
		// Every try that still fits into 10 s after the loss is quick.
		if end := clk.Now().Sub(start); end > 10*time.Second || end+tt.next <= 10*time.Second {
			t.Errorf("rnd %v: the last of %d quick tries was %v after the loss", tt.rnd, quick, end)
		}
		// Then the ordinary backoff, where the loss left it: at its second step.
		plain := newReconnectBackoff(fixedRand(tt.rnd))
		plain.afterDisconnect(disconnectAbnormal, afterStable)
		for i := range 4 {
			if want := plain.afterDialFailure(errNoRoute); wait != want {
				t.Fatalf("rnd %v: ordinary wait %d = %v, want %v", tt.rnd, i, wait, want)
			}
			clk.Advance(wait)
			wait = w.afterDialFailure(errNoRoute)
		}
	}
}

// What the server said counts for more than a live session: the waits are the
// ordinary ones, also for the dials that fail afterwards.
func TestServerSaysNoKeepsTheOrdinaryWaits(t *testing.T) {
	installFakeWSClock(t)
	const rnd = 0.5
	closes := map[string]struct {
		code    int
		drained bool
	}{
		"credential denied 4001":     {code: 4001},
		"superseded 4002":            {code: 4002},
		"pong timeout 4008":          {code: 4008},
		"quarantined 4041":           {code: 4041},
		"lease superseded 4042":      {code: unlisted4042},
		"policy violation 1008":      {code: websocket.ClosePolicyViolation},
		"try again later 1013":       {code: websocket.CloseTryAgainLater},
		"unknown code 4999":          {code: 4999},
		"drain hint":                 {code: websocket.CloseGoingAway, drained: true},
		"drain hint, no close frame": {code: websocket.CloseAbnormalClosure, drained: true},
	}
	for name, tt := range closes {
		t.Run(name, func(t *testing.T) {
			w, plain := newTestWaits(fixedRand(rnd), always), newReconnectBackoff(fixedRand(rnd))
			kind, code := classifyDisconnect(&websocket.CloseError{Code: tt.code}, false)
			got := w.afterLoss(kind, code, afterStable, 20*time.Second, tt.drained)
			want := time.Duration(0)
			if tt.drained {
				want = plain.afterDrainedDisconnect(kind, afterStable, 20*time.Second)
			} else {
				want = plain.afterDisconnect(kind, afterStable)
			}
			if got != want {
				t.Fatalf("wait after the close = %v, want %v", got, want)
			}
			if got, want := w.afterDialFailure(errNoRoute), plain.afterDialFailure(errNoRoute); got != want {
				t.Fatalf("wait after the next failed dial = %v, want %v", got, want)
			}
		})
	}

	in20 := http.Header{"Retry-After": {"20"}}
	for name, refusal := range map[string]error{
		"401":                  refusedWith(401, nil),
		"403":                  refusedWith(403, nil),
		"429":                  refusedWith(429, nil),
		"503":                  refusedWith(503, nil),
		"500":                  refusedWith(500, nil),
		"429 with Retry-After": refusedWith(429, in20),
		"503 with Retry-After": refusedWith(503, in20),
		"502 with Retry-After": refusedWith(502, in20),
	} {
		t.Run(name, func(t *testing.T) {
			w, plain := newTestWaits(fixedRand(rnd), always), newReconnectBackoff(fixedRand(rnd))
			w.brokenAfter(afterStable)
			plain.afterDisconnect(disconnectAbnormal, afterStable)
			for i, err := range []error{refusal, errNoRoute} {
				if got, want := w.afterDialFailure(err), plain.afterDialFailure(err); got != want {
					t.Fatalf("wait %d = %v, want %v", i, got, want)
				}
			}
		})
	}
}

func TestQuickReturnAfterAnOrdinaryClose(t *testing.T) {
	installFakeWSClock(t)
	for _, code := range []int{1000, 1001, 1006, 1011, 1012, 4040} {
		w := newTestWaits(fixedRand(0), always)
		kind, code := classifyDisconnect(&websocket.CloseError{Code: code}, false)
		if got := w.afterLoss(kind, code, afterStable, 0, false); got != quickFirstWaitMin {
			t.Errorf("close code %d: wait = %v, want %v", code, got, quickFirstWaitMin)
		}
	}
	// A proxy with no server behind it is not the server's refusal.
	for _, status := range []int{502, 504} {
		w := newTestWaits(fixedRand(0), always)
		w.brokenAfter(afterStable)
		if got := w.afterDialFailure(refusedWith(status, nil)); got != quickNextWaitMin {
			t.Errorf("HTTP %d: wait = %v, want %v", status, got, quickNextWaitMin)
		}
	}
}

// The agent's own close has a shorter wait already. It stays; the tries after
// it are quick.
func TestQuickReturnAfterALocalClose(t *testing.T) {
	installFakeWSClock(t)
	w := newTestWaits(fixedRand(1), always)
	if got := w.afterLoss(disconnectLocal, websocket.CloseAbnormalClosure, afterStable, 0, false); got != localCloseSpreadMax {
		t.Fatalf("wait after a local close = %v, want %v", got, localCloseSpreadMax)
	}
	if got := w.afterDialFailure(errNoRoute); got != quickNextWaitMax {
		t.Fatalf("wait after the next failed dial = %v, want %v", got, quickNextWaitMax)
	}
}

// A server that takes connections and drops them gets the quick tries of one
// window, not of one window for each connection.
func TestConnectionsThatDoNotLastShareOneWindow(t *testing.T) {
	clk := installFakeWSClock(t)
	w := newTestWaits(fixedRand(0.5), always)
	start := clk.Now()
	ordinary := 0
	for range 12 {
		wait := w.brokenAfter(time.Second)
		if clk.Now().Add(wait).Sub(start) > quickReturnWindow {
			ordinary++
			if ordinary > 1 && wait < quickNextWaitMax {
				t.Fatalf("wait %v at %v after the first loss", wait, clk.Now().Sub(start))
			}
		}
		clk.Advance(wait + time.Second)
	}
	if ordinary < 5 {
		t.Fatalf("only %d ordinary waits in 12 losses", ordinary)
	}
	if got := w.brokenAfter(afterStable); got != 1125*time.Millisecond {
		t.Fatalf("wait after a connection that lasted = %v, want a quick one", got)
	}
}

// A connection opens a new window only if it lasted longer than the threshold.
func TestWindowOpensAgainAfterTheThreshold(t *testing.T) {
	for _, tt := range []struct {
		lasted time.Duration
		quick  bool
	}{
		{30*time.Second - time.Millisecond, false},
		{30 * time.Second, false},
		{30*time.Second + time.Millisecond, true},
	} {
		clk := installFakeWSClock(t)
		w := newTestWaits(fixedRand(0.5), always)
		clk.Advance(w.brokenAfter(afterStable))
		clk.Advance(tt.lasted)
		plain := *w.backoff
		want := plain.afterDisconnect(disconnectAbnormal, tt.lasted)
		if tt.quick {
			want = 1125 * time.Millisecond // the middle of 250 ms to 2 s
		}
		if got := w.brokenAfter(tt.lasted); got != want {
			t.Errorf("wait after %v = %v, want %v", tt.lasted, got, want)
		}
	}
}

func TestQuickReturnEndsWithTheSession(t *testing.T) {
	installFakeWSClock(t)
	live, asked := true, 0
	w := newTestWaits(fixedRand(0.5), func() bool { asked++; return live })
	w.brokenAfter(afterStable)
	w.afterDialFailure(errNoRoute)
	live = false
	plain := newReconnectBackoff(fixedRand(0.5))
	plain.afterDisconnect(disconnectAbnormal, afterStable)
	if got, want := w.afterDialFailure(errNoRoute), plain.afterDialFailure(errNoRoute); got != want {
		t.Fatalf("wait without the session = %v, want %v", got, want)
	}
	w.afterDialFailure(refusedWith(401, nil))
	w.afterLoss(disconnectLocal, websocket.CloseAbnormalClosure, afterStable, 0, false)
	if asked != 5 {
		t.Fatalf("asked %d times in 5 waits", asked)
	}
}
