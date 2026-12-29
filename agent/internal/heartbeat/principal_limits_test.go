package heartbeat

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/secmem"
)

func TestPrincipalChurnLeavesFirstMintForAnotherOwner(t *testing.T) {
	h := newPrincipalHarness(t)
	h.m.setMintAllowed(true)
	for i := range 30 {
		s := h.addSession(t, fmt.Sprint(i), 1, "alice")
		h.advance(time.Minute)
		h.m.sessionClosed(s.session)
		h.sessions = nil
	}
	b := h.addSession(t, "last", 1, "bob")
	h.m.reconcile()
	if tok, ok := awaitPrincipalFrame(t, b.client); !ok || tok.Token == "" {
		t.Fatal("Bob's first mint was starved")
	}
}

func TestPrincipalOwnerFourNewAttemptsPerHour(t *testing.T) {
	h := newPrincipalHarness(t)
	h.m.setMintAllowed(true)
	start := h.clock
	for i := range 5 {
		s := h.addSession(t, fmt.Sprint(i), 1, "alice")
		h.m.reconcile()
		if got := h.api.mintCount(); got != min(i+1, 4) {
			t.Fatalf("round %d: HTTP calls=%d", i+1, got)
		}
		h.m.sessionClosed(s.session)
		h.sessions = nil
		h.clock = h.clock.Add(time.Minute)
	}
	if len(h.m.attempts) != 4 {
		t.Fatal("local refusal consumed device budget")
	}
	h.addSession(t, "again", 1, "alice")
	h.clock = start.Add(time.Hour)
	h.m.reconcile()
	if h.api.mintCount() != 5 {
		t.Fatal("first slot failed to reopen")
	}
}

func TestPrincipalFailureSurvivesLastCloseDuringMint(t *testing.T) {
	h := newPrincipalHarness(t)
	h.api.failMint = errors.New("offline")
	a := h.addSession(t, "a", 1, "alice")
	h.m.setMintAllowed(true)
	h.m.reconcile()
	entered, release := make(chan struct{}), make(chan struct{})
	h.api.afterMint = func() { close(entered); <-release }
	h.m.async = func(f func()) { go f() }
	h.advance(10 * time.Second)
	waitPrincipalWorker(t, entered)
	h.m.sessionClosed(a.session)
	close(release)
	h.m.work.Wait()
	h.api.afterMint = nil
	h.m.async = func(f func()) { f() }
	h.sessions = nil
	h.addSession(t, "new", 1, "alice")
	h.advance(10 * time.Second)
	if h.api.mintCount() != 2 {
		t.Fatal("close discarded the in-flight failure backoff")
	}
	h.advance(10 * time.Second)
	if h.api.mintCount() != 3 {
		t.Fatal("owner did not resume after backoff")
	}
}

func principalHTTPFixture(h *principalHarness, rt failoverRoundTripper) {
	hb := principalTestHeartbeat("https://agent.example")
	hb.setHTTPClient(&http.Client{Transport: rt})
	h.m.api = heartbeatPrincipalAPI{hb}
}

func TestPrincipal429IsOwnerScoped(t *testing.T) {
	for _, tc := range []struct {
		name, header string
		delay        time.Duration
	}{
		{"rolling window", "", time.Hour},
		{"invalid header", "later", time.Hour},
		{"server delay", "7200", time.Hour},
		{"server date", "Sun, 06 Dec 2026 10:10:00 GMT", 10 * time.Minute},
		{"explicit zero still uses local interval", "0", principalOwnerInterval},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newPrincipalHarness(t)
			calls := map[string]int{}
			principalHTTPFixture(h, func(req *http.Request) (*http.Response, error) {
				var body principalMintRequest
				if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
					t.Fatal(err)
				}
				calls[body.PrincipalKey]++
				resp := failoverResponse(req, 401, "{}")
				if body.PrincipalKey == "alice" {
					resp.StatusCode = 429
					resp.Header = make(http.Header)
					resp.Header.Set("Retry-After", tc.header)
					resp.Header.Set("Date", "Sun, 06 Dec 2026 10:00:00 GMT")
				}
				return resp, nil
			})
			a := h.addSession(t, "a", 1, "alice")
			h.m.setMintAllowed(true)
			h.m.reconcile()
			h.m.sessionClosed(a.session)
			h.sessions = nil
			h.addSession(t, "b", 1, "bob")
			h.addSession(t, "a2", 1, "alice")
			h.advance(tc.delay - time.Second)
			if calls["bob"] != 1 || calls["alice"] != 1 {
				t.Fatalf("calls before owner deadline: %v", calls)
			}
			h.advance(time.Second)
			if calls["alice"] != 2 {
				t.Fatalf("calls at deadline: %v", calls)
			}
		})
	}
}

func TestPrincipalRefresh429UsesDoublingBackoff(t *testing.T) {
	h := newPrincipalHarness(t)
	h.addSession(t, "a", 1, "alice")
	h.m.setMintAllowed(true)
	h.m.reconcile() // Acquire a full-hour credential before the server starts throttling.
	refreshStart := h.clock.Add(48 * time.Minute)
	var offsets []time.Duration
	principalHTTPFixture(h, func(req *http.Request) (*http.Response, error) {
		offsets = append(offsets, h.clock.Sub(refreshStart))
		resp := failoverResponse(req, http.StatusTooManyRequests, "{}")
		resp.Header.Set("Retry-After", "2")
		return resp, nil
	})
	h.advance(48 * time.Minute)
	for range 120 {
		h.advance(5 * time.Second)
	}
	want := []time.Duration{0, 10 * time.Second, 30 * time.Second, 70 * time.Second, 150 * time.Second, 310 * time.Second}
	if !slices.Equal(offsets, want) {
		t.Errorf("refresh attempts at %v, want %v", offsets, want)
	}
	if got := len(h.m.attempts); got != 1+len(want) {
		t.Errorf("device attempts after ten minutes = %d, want %d", got, 1+len(want))
	}
}

func TestPrincipal429DelayBoundAndIdleEviction(t *testing.T) {
	for _, header := range []string{"99999999", "Sat, 01 Jan 2050 00:00:00 GMT", "18446744073709551615"} {
		t.Run(header, func(t *testing.T) {
			h := newPrincipalHarness(t)
			principalHTTPFixture(h, func(req *http.Request) (*http.Response, error) {
				resp := failoverResponse(req, http.StatusTooManyRequests, "{}")
				resp.Header.Set("Date", h.clock.UTC().Format(http.TimeFormat))
				resp.Header.Set("Retry-After", header)
				return resp, nil
			})
			a := h.addSession(t, "a", 1, "alice")
			h.m.setMintAllowed(true)
			h.m.reconcile()
			if got := h.m.ownerStates["alice"].serverUntil.Sub(h.clock); got != time.Hour {
				t.Errorf("owner delay = %v, want 1h", got)
			}
			h.m.sessionClosed(a.session)
			h.sessions = nil
			h.advance(time.Hour - time.Second)
			if h.m.ownerStates["alice"] == nil {
				t.Fatal("expected to retain idle owner through its rolling window")
			}
			h.advance(time.Second)
			if h.m.ownerStates["alice"] != nil {
				t.Fatal("expected idle owner eviction at one hour")
			}
		})
	}
}

func TestPrincipalIdentityOffFencesConcurrentMint(t *testing.T) {
	h := newPrincipalHarness(t)
	entered, release := make(chan struct{}), make(chan struct{})
	var aliceCalls atomic.Int32
	principalHTTPFixture(h, func(req *http.Request) (*http.Response, error) {
		if strings.HasSuffix(req.URL.Path, "/revoke") {
			return failoverResponse(req, 204, ""), nil
		}
		var body principalMintRequest
		if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
			return nil, err
		}
		if body.PrincipalKey == "alice" {
			if aliceCalls.Add(1) == 1 {
				close(entered)
				<-release
			}
			return failoverResponse(req, 201, `{"issuanceId":"a","token":"brz_p_test","expiresAt":"2030-01-01T00:00:00Z"}`), nil
		}
		return failoverResponse(req, 403, `{"code":"assist_identity_off"}`), nil
	})
	completed := make(chan struct{}, 8)
	h.m.async = func(f func()) { go func() { f(); completed <- struct{}{} }() }
	a := h.addSession(t, "a", 1, "alice")
	h.m.setMintAllowed(true)
	h.m.reconcile()
	waitPrincipalWorker(t, entered)
	b := h.addSession(t, "b", 1, "bob")
	// Run Bob's worker to completion before releasing Alice's HTTP response.
	h.m.reconcile()
	waitPrincipalWorker(t, completed)
	close(release)
	h.m.work.Wait()
	if h.m.mintAllowedNow() {
		t.Fatal("assist_identity_off left device mint enabled")
	}
	if tok, ok := awaitPrincipalFrame(t, a.client); ok && tok.Token != "" {
		t.Fatal("late response delivered after policy change")
	}
	h.advance(time.Minute)
	if aliceCalls.Load() != 1 {
		t.Fatal("minted before next directive")
	}
	hb := &Heartbeat{principalTokens: h.m}
	hb.applyAssistIdentity(&HeartbeatResponse{AssistIdentity: &AssistIdentityDirective{Mint: true}})
	h.sessions = h.sessions[:1]
	// Remove Bob's lease so his fixture response cannot close the new generation.
	h.m.sessionClosed(b.session)
	h.m.reconcile()
	h.m.work.Wait()
	if aliceCalls.Load() != 2 {
		t.Fatal("later heartbeat failed to reopen minting")
	}
	if tok, ok := awaitPrincipalFrame(t, a.client); !ok || tok.Token == "" {
		t.Fatal("missing credential after the later directive")
	}
}

func TestPrincipalMintDisplayNameFitsAPI(t *testing.T) {
	for _, tc := range []struct{ name, input, want string }{
		{"multibyte", strings.Repeat("界", 257), strings.Repeat("界", 256)},
		{"supplementary", strings.Repeat("x", 254) + "🌳a", strings.Repeat("x", 254) + "🌳"},
		{"whole rune", strings.Repeat("x", 255) + "🌳", strings.Repeat("x", 255)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newPrincipalHarness(t)
			a := h.addSession(t, "a", 1, "alice")
			o := h.owners[a.session]
			o.display = tc.input
			h.owners[a.session] = o
			var got principalMintRequest
			principalHTTPFixture(h, func(r *http.Request) (*http.Response, error) {
				err := json.NewDecoder(r.Body).Decode(&got)
				return failoverResponse(r, 401, "{}"), err
			})
			h.m.setMintAllowed(true)
			h.m.reconcile()
			if got.DisplayUsername != tc.want {
				t.Fatal("display name exceeded API limit or split a character")
			}
		})
	}
}

func TestPrincipalOwnerStateBoundAndIdleEviction(t *testing.T) {
	h := newPrincipalHarness(t)
	for i := range principalOwnerStateLimit {
		at := h.clock.Add(time.Duration(i) * time.Second)
		if h.m.stateForAttemptLocked(fmt.Sprint(i), at) == nil {
			t.Fatal("failed to admit within cap")
		}
	}
	now := h.clock.Add(2 * time.Hour)
	h.m.leases["0"] = &principalLease{}
	h.m.ownerStates["1"].serverUntil = now.Add(time.Hour)
	if h.m.stateForAttemptLocked("fresh", h.clock.Add(time.Minute)) != nil {
		t.Fatal("evicted unexpired history")
	}
	if h.m.stateForAttemptLocked("fresh", now) == nil || len(h.m.ownerStates) != principalOwnerStateLimit {
		t.Fatal("owner map exceeded cap or refused expired slot")
	}
	if h.m.ownerStates["2"] != nil || h.m.ownerStates["3"] == nil || h.m.ownerStates["0"] == nil || h.m.ownerStates["1"] == nil {
		t.Fatal("evicted wrong owner")
	}
	h.clock = now
	h.m.reconcile()
	if len(h.m.ownerStates) != 3 {
		t.Fatal("idle entries past rolling window were retained")
	}
}

func TestPrincipalDeferredRoutePreservesBudget(t *testing.T) {
	h := newPrincipalHarness(t)
	h.api.failMint = ErrDeferred
	h.addSession(t, "a", 1, "alice")
	h.m.setMintAllowed(true)
	h.m.reconcile()
	if len(h.m.attempts) != 0 {
		t.Fatal("unsent request charged device")
	}
}

// #14414: an outage longer than the credential used up the hourly budget, so
// Assist stayed without a credential for up to 45 minutes after the server was
// back.
func TestPrincipalOutageKeepsBudgetAndEndsWithTheHeartbeat(t *testing.T) {
	outages := map[string]func(*http.Request) (*http.Response, error){
		"no connection": func(*http.Request) (*http.Response, error) { return nil, errors.New("dial tcp: i/o timeout") },
	}
	// 520 to 524 and 530 are Cloudflare's own.
	for _, status := range []int{502, 503, 504, 520, 521, 522, 523, 524, 530} {
		outages[fmt.Sprintf("proxy answers %d", status)] = func(r *http.Request) (*http.Response, error) {
			return failoverResponse(r, status, "origin is down"), nil
		}
	}
	for name, down := range outages {
		t.Run(name, func(t *testing.T) {
			h := newPrincipalHarness(t)
			calls, up := 0, false
			principalHTTPFixture(h, func(r *http.Request) (*http.Response, error) {
				calls++
				if !up {
					return down(r)
				}
				return failoverResponse(r, 201, fmt.Sprintf(`{"issuanceId":"iss-%d","token":"brz_p_x%d","expiresAt":%q}`,
					calls, calls, time.Now().Add(time.Hour).UTC().Format(time.RFC3339))), nil
			})
			h.addSession(t, "a", 1, "alice")
			h.m.setMintAllowed(true)
			for range 4 * 60 {
				h.advance(30 * time.Second)
			}
			if len(h.m.attempts) != 0 || len(h.m.ownerStates["alice"].attempts) != 0 {
				t.Fatal("unanswered requests used the hourly budget")
			}
			if calls > 30 {
				t.Fatalf("%d requests in two hours: the backoff is gone", calls)
			}

			// Just after a failed try the next one is five minutes away.
			for before := calls; calls == before; {
				h.advance(time.Second)
			}
			up = true
			before := calls
			h.advance(time.Second)
			if calls != before {
				t.Fatal("retried without a sign that the server is back")
			}
			hb := &Heartbeat{principalTokens: h.m, hbConsecutiveFailures: 3}
			hb.resetHeartbeatFailures()
			h.advance(0)
			if calls != before+1 || h.m.leases["alice"].token == nil {
				t.Fatalf("requests after the server came back = %d, want one that succeeds", calls-before)
			}
		})
	}
}

func TestPrincipalRecoveryKeepsOtherWaits(t *testing.T) {
	for name, answer := range map[string]int{"refused": 401, "rate limited": 429} {
		t.Run(name, func(t *testing.T) {
			h := newPrincipalHarness(t)
			calls := 0
			principalHTTPFixture(h, func(r *http.Request) (*http.Response, error) {
				calls++
				return failoverResponse(r, answer, `{}`), nil
			})
			h.addSession(t, "a", 1, "alice")
			h.m.setMintAllowed(true)
			h.m.reconcile()
			hb := &Heartbeat{principalTokens: h.m, hbConsecutiveFailures: 1}
			hb.resetHeartbeatFailures()
			h.advance(time.Second)
			if calls != 1 || len(h.m.attempts) != 1 {
				t.Fatalf("calls=%d attempts=%d, want the answered request to count and its wait to stay", calls, len(h.m.attempts))
			}
		})
	}
}

func TestPrincipalRefreshHeadroomRequiresLiveCredential(t *testing.T) {
	h := newPrincipalHarness(t)
	l := &principalLease{owner: principalOwner{key: "alice"}}
	for range principalOwnerNewBudget {
		if h.m.reserveAttemptLocked(l, h.clock) == nil {
			t.Fatal("missing new-owner slot")
		}
		h.clock = h.clock.Add(principalOwnerInterval)
	}
	l.token = secmem.NewSecureString("fixture")
	defer l.token.Zero()
	l.expiresAt = h.clock.Add(time.Minute)
	if h.m.reserveAttemptLocked(l, h.clock) == nil {
		t.Fatal("owner cap blocked live refresh")
	}
	if h.m.reserveAttemptLocked(l, l.expiresAt) != nil {
		t.Fatal("expired credential consumed reserved refresh capacity")
	}
}

func TestPrincipalAuthAndUnknownDenialsKeepOrdinaryBackoff(t *testing.T) {
	for _, status := range []int{401, 404, 403} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			h := newPrincipalHarness(t)
			calls := 0
			principalHTTPFixture(h, func(r *http.Request) (*http.Response, error) {
				calls++
				return failoverResponse(r, status, `{"code":"other"}`), nil
			})
			h.addSession(t, "a", 1, "alice")
			h.m.setMintAllowed(true)
			h.m.reconcile()
			h.advance(principalMintRetryMin)
			if calls != 2 || !h.m.mintAllowedNow() {
				t.Fatal("ordinary denial changed device policy or retry timing")
			}
		})
	}
}

func waitPrincipalWorker(t *testing.T, signal <-chan struct{}) {
	t.Helper()
	select {
	case <-signal:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for mint worker")
	}
}
