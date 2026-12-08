package heartbeat

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/helper"
	"github.com/breeze-rmm/agent/internal/parked"
)

func TestPrincipalTokensReconnectLimit(t *testing.T) {
	h := newPrincipalHarness(t)
	h.m.setMintAllowed(true)
	for i := range 3 {
		s := h.addSession(t, fmt.Sprint(i), 1, "alice")
		h.m.reconcile()
		h.m.sessionClosed(s.session)
		h.sessions = nil
	}
	if h.api.mintCount() != 1 {
		t.Fatal("reconnect bypassed owner interval")
	}
	h.addSession(t, "new", 1, "alice")
	h.advance(10 * time.Second)
	if h.api.mintCount() != 2 {
		t.Fatal("owner failed to recover")
	}
}

func TestPrincipalTokensDeviceBudgetReservesRefresh(t *testing.T) {
	h := newPrincipalHarness(t)
	h.m.setMintAllowed(true)
	alice := h.addSession(t, "alice", 1, "alice")
	h.m.reconcile()
	awaitPrincipalFrame(t, alice.client)
	for i := range 60 {
		s := h.addSession(t, fmt.Sprint(i), 1, fmt.Sprint(i))
		h.m.reconcile()
		h.sessions = h.sessions[:1]
		h.m.sessionClosed(s.session)
	}
	if n := h.api.mintCount(); n != 24 {
		t.Fatalf("new-owner attempts=%d", n)
	}
	h.advance(48 * time.Minute)
	if _, ok := awaitPrincipalFrame(t, alice.client); !ok || h.api.mintCount() != 25 {
		t.Fatal("refresh capacity exhausted")
	}
}

func TestPrincipalTokensShareIssuanceOnlyWithinOwner(t *testing.T) {
	h := newPrincipalHarness(t)
	a := h.addSession(t, "a", 1, "alice")
	b := h.addSession(t, "b", 1, "alice")
	c := h.addSession(t, "c", 1, "bob")
	h.m.setMintAllowed(true)
	h.m.reconcile()
	ta, _ := awaitPrincipalFrame(t, a.client)
	tb, _ := awaitPrincipalFrame(t, b.client)
	tc, _ := awaitPrincipalFrame(t, c.client)
	if h.api.mintCount() != 2 || ta.Token == "" || ta.Token != tb.Token || tc.Token == "" || tc.Token == ta.Token {
		t.Fatal("wrong number of issuances or recipient")
	}
	h.advance(48 * time.Minute)
	ra, _ := awaitPrincipalFrame(t, a.client)
	rb, _ := awaitPrincipalFrame(t, b.client)
	rc, _ := awaitPrincipalFrame(t, c.client)
	if h.api.mintCount() != 4 || ra.Token == "" || ra.Token == ta.Token || ra.Token != rb.Token || rc.Token == "" || ra.Token == rc.Token {
		t.Fatal("incorrect refresh fan-out")
	}
	h.m.sessionClosed(a.session)
	if len(h.api.revoked()) != 0 {
		t.Fatal("revoked while another connection holds issuance")
	}
	h.m.sessionClosed(b.session)
	if len(h.api.revoked()) != 1 {
		t.Fatal("last close did not revoke once")
	}
}

func TestPrincipalTokensServerClockLifetime(t *testing.T) {
	server := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name, date           string
		skew, serverTTL, ttl time.Duration
	}{
		{"fast", server.Format(http.TimeFormat), 2 * time.Hour, 20 * time.Minute, 20 * time.Minute},
		{"slow", server.Format(http.TimeFormat), -2 * time.Hour, 20 * time.Minute, 20 * time.Minute},
		{"capped", server.Format(http.TimeFormat), 0, 3 * time.Hour, time.Hour},
		{"missing", "", 2 * time.Hour, 20 * time.Minute, time.Hour},
		{"malformed", "bad", 2 * time.Hour, 20 * time.Minute, time.Hour},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newPrincipalHarness(t)
			h.clock = server.Add(tc.skew)
			hb := principalTestHeartbeat("https://example.test")
			calls := 0
			hb.setHTTPClient(&http.Client{Transport: failoverRoundTripper(func(r *http.Request) (*http.Response, error) {
				calls++
				hd := http.Header{}
				if tc.date != "" {
					hd.Set("Date", tc.date)
				}
				body := fmt.Sprintf(`{"issuanceId":"iss-%d","token":"brz_p_test","expiresAt":%q}`, calls, server.Add(tc.serverTTL).Format(time.RFC3339))
				return &http.Response{StatusCode: 201, Header: hd, Body: io.NopCloser(strings.NewReader(body))}, nil
			})})
			h.m.api = heartbeatPrincipalAPI{hb}
			a := h.addSession(t, "a", 1, "alice")
			h.m.setMintAllowed(true)
			h.m.reconcile()
			tok, ok := awaitPrincipalFrame(t, a.client)
			if !ok || tok.ExpiresAt != h.clock.Add(tc.ttl).Format(time.RFC3339) {
				t.Fatal("local expiry does not match server lifetime")
			}
			h.advance(tc.ttl*4/5 - time.Second)
			if calls != 1 {
				t.Fatal("premature refresh")
			}
			h.advance(time.Second)
			if calls != 2 {
				t.Fatal("refresh missed 80%")
			}
		})
	}
}

func TestPrincipalTokensNonFailureRecovery(t *testing.T) {
	for _, reason := range []string{"console", "policy"} {
		t.Run(reason, func(t *testing.T) {
			h := newPrincipalHarness(t)
			s := h.addSession(t, "a", 1, "alice")
			h.m.setMintAllowed(true)
			h.m.reconcile()
			h.api.failMint = errors.New("offline")
			h.advance(48 * time.Minute)
			h.advance(10 * time.Second)
			// The per-owner interval has elapsed, but the failure backoff has not.
			h.clock = h.clock.Add(10 * time.Second)
			owner := h.owners[s.session]
			if reason == "console" {
				delete(h.owners, s.session)
			} else {
				h.m.setMintAllowed(false)
			}
			h.m.reconcile()
			h.owners[s.session] = owner
			h.m.setMintAllowed(true)
			h.api.failMint = nil
			before := h.api.mintCount()
			h.m.reconcile()
			if h.api.mintCount() != before+1 {
				t.Fatal("old failure delayed renewed eligibility")
			}
		})
	}
}

type failingRevokes struct {
	*fakePrincipalAPI
	failures int
}

func (f *failingRevokes) revokePrincipalToken(ctx context.Context, id string) error {
	_ = f.fakePrincipalAPI.revokePrincipalToken(ctx, id)
	if len(f.revoked()) <= f.failures {
		return errors.New("retry")
	}
	return nil
}
func TestPrincipalTokensRetryRevokeAndDrainOnStop(t *testing.T) {
	for _, stop := range []bool{false, true} {
		t.Run(fmt.Sprint(stop), func(t *testing.T) {
			h := newPrincipalHarness(t)
			h.m.api = &failingRevokes{h.api, 2}
			a := h.addSession(t, "a", 1, "alice")
			h.m.setMintAllowed(true)
			h.m.reconcile()
			if stop {
				(&Heartbeat{principalTokens: h.m}).Stop()
			} else {
				h.m.sessionClosed(a.session)
			}
			if got := h.api.revoked(); len(got) != 3 || got[0] != got[1] || got[1] != got[2] {
				t.Fatal("issuance was not drained with bounded retries")
			}
		})
	}
}

func TestPrincipalTokensConcurrentPassAndClose(t *testing.T) {
	h := newPrincipalHarness(t)
	a := h.addSession(t, "a", 1, "alice")
	b := h.addSession(t, "b", 1, "alice")
	entered := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	var work sync.WaitGroup
	h.api.afterMint = func() { once.Do(func() { close(entered) }); <-release }
	h.m.async = work.Go
	h.m.setMintAllowed(true)
	h.m.reconcile()
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("mint never started")
	}
	h.m.reconcile()
	if err := a.session.Close(); err != nil {
		t.Fatal(err)
	}
	h.m.sessionClosed(a.session)
	close(release)
	work.Wait()
	if h.api.mintCount() != 1 || len(h.api.revoked()) != 0 {
		t.Fatal("overlapping pass or close displaced shared mint")
	}
	if tok, ok := awaitPrincipalFrame(t, b.client); !ok || tok.Token == "" {
		t.Fatal("remaining connection missed issuance")
	}
	if _, ok := awaitPrincipalFrame(t, a.client); ok {
		t.Fatal("closed connection received credential")
	}
}

func TestPrincipalAndAssistRevisionsCapabilitiesHeartbeatPayload(t *testing.T) {
	const serverURL = "https://primary.example"
	for _, mode := range []string{"assigned", "parked"} {
		t.Run(mode, func(t *testing.T) {
			hb := principalTestHeartbeat(serverURL)
			hb.parkedState = parked.New()
			hb.observeParkedBeat(mode == "parked")
			hb.principalTokens = hb.newHeartbeatPrincipalTokens()

			var body struct {
				Capabilities map[string]json.RawMessage `json:"securityCapabilities"`
			}
			hb.setHTTPClient(&http.Client{Transport: failoverRoundTripper(func(req *http.Request) (*http.Response, error) {
				body.Capabilities = nil
				if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
					t.Fatal(err)
				}
				return failoverResponse(req, http.StatusOK, `{"commands":[]}`), nil
			})})

			// Backup probes can reuse a payload after the installed build changes.
			payload := &HeartbeatPayload{Status: "ok"}
			for _, tc := range []struct {
				installed, principal, revisions string
			}{
				{"1.9.9", "0", ""},
				{"2.0.0", "1", "1"},
				{"1.9.9", "0", ""},
			} {
				hb.principalTokens.capable = func() bool { return assistPrincipalProtocolFor(tc.installed, "2.0.0") == 1 }
				if _, ok := hb.doHeartbeatPost(serverURL, payload); !ok {
					t.Fatal("heartbeat POST failed")
				}
				if got := string(body.Capabilities["assistPrincipalProtocolVersion"]); got != tc.principal {
					t.Errorf("installed %s: principal claim = %q, want %q", tc.installed, got, tc.principal)
				}
				if got := string(body.Capabilities["assistRevisionsProtocolVersion"]); got != tc.revisions {
					t.Errorf("installed %s: revisions claim = %q, want %q", tc.installed, got, tc.revisions)
				}
			}
		})
	}
}

type stalledPrincipalRevoke struct {
	*fakePrincipalAPI
	entered, canceled chan struct{}
}

func (s *stalledPrincipalRevoke) revokePrincipalToken(ctx context.Context, id string) error {
	close(s.entered)
	<-ctx.Done()
	close(s.canceled)
	return ctx.Err()
}
func TestPrincipalTokensShutdownDeadlineCancelsRevoke(t *testing.T) {
	h := newPrincipalHarness(t)
	s := &stalledPrincipalRevoke{h.api, make(chan struct{}), make(chan struct{})}
	h.m.api = s
	h.addSession(t, "a", 1, "alice")
	h.m.setMintAllowed(true)
	h.m.reconcile()
	h.m.async = func(f func()) { go f() }
	ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer cancel()
	start := time.Now()
	h.m.shutdown(ctx)
	if time.Since(start) > time.Second {
		t.Fatal("shutdown exceeded deadline")
	}
	select {
	case <-s.entered:
	case <-time.After(time.Second):
		t.Fatal("revoke never started")
	}
	select {
	case <-s.canceled:
	case <-time.After(time.Second):
		t.Fatal("revoke remained active")
	}
	h.m.work.Wait()
}

func TestPrincipalTokensReattestAfterCapabilityProbe(t *testing.T) {
	h := newPrincipalHarness(t)
	s := h.addSession(t, "a", 1, "alice")
	h.m.capable = func() bool {
		if h.api.mintCount() > 0 {
			// The active account changed while checking the installation receipt.
			h.owners[s.session] = principalOwner{key: "bob"}
		}
		return true
	}
	h.m.setMintAllowed(true)
	h.m.reconcile()
	if tok, ok := awaitPrincipalFrame(t, s.client); ok && tok.Token != "" {
		t.Fatal("delivered after the receiving account changed")
	}
	if len(h.api.revoked()) != 1 {
		t.Fatal("orphan issuance remained live")
	}
}

func TestPrincipalTokensRetireOnLossOfInstalledCapability(t *testing.T) {
	h := newPrincipalHarness(t)
	a := h.addSession(t, "a", 1, "alice")
	h.m.setMintAllowed(true)
	h.m.reconcile()
	awaitPrincipalFrame(t, a.client)
	h.m.capable = func() bool { return false }
	h.advance(48 * time.Minute)
	if len(h.api.revoked()) != 1 || h.api.mintCount() != 1 {
		t.Fatal("obsolete install retained live issuance")
	}
	if tok, ok := awaitPrincipalFrame(t, a.client); !ok || tok.Token != "" {
		t.Fatal("missing clear")
	}
}

func TestPrincipalTokensRollingDeviceCeiling(t *testing.T) {
	h := newPrincipalHarness(t)
	for i := range 24 {
		key := fmt.Sprint(i)
		h.addSession(t, key, 1, key)
	}
	h.m.setMintAllowed(true)
	h.m.reconcile()
	h.advance(48 * time.Minute)
	if n := h.api.mintCount(); n != 48 {
		t.Fatalf("initial and refresh attempts = %d", n)
	}
	h.addSession(t, "late", 1, "late")
	h.advance(11 * time.Minute)
	if n := h.api.mintCount(); n != 48 {
		t.Fatalf("hourly budget exceeded: %d", n)
	}
	// At 60 minutes the 24 refresh attempts still occupy the new-owner pool.
	h.advance(time.Minute)
	if n := h.api.mintCount(); n != 48 {
		t.Fatalf("refresh pool consumed: %d", n)
	}
	// With just the waiting connection left, the window eventually reopens.
	for _, s := range h.sessions[:24] {
		h.m.sessionClosed(s)
	}
	h.sessions = h.sessions[24:]
	h.advance(48 * time.Minute)
	if n := h.api.mintCount(); n != 49 {
		t.Fatalf("rolling budget did not reopen: %d", n)
	}
}

// The Linux verification also runs this fixture as root so the production file
// ownership check admits the positive cases. Ordinary user runs must claim zero.
func TestPrincipalClaimFromInstalledReceipt(t *testing.T) {
	dir := t.TempDir()
	binary := filepath.Join(dir, "assist")
	content := []byte("installed binary")
	if err := os.WriteFile(binary, content, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "helper_status.yaml"), []byte("version: 99.0.0\n"), 0600); err != nil {
		t.Fatal(err)
	}
	h := &Heartbeat{helperMgr: helper.New(t.Context(), nil, nil, "", helper.WithMachineInstallOwner(true))}
	setUnexportedField(t, h.helperMgr, "baseDir", dir)
	setUnexportedField(t, h.helperMgr, "binaryPath", binary)
	if h.hasPrincipalCapableAssistAt("2.0.0") {
		t.Fatal("status alone enabled claim")
	}
	for _, v := range []string{"1.9.9", "2.0.0", "2.1.0"} {
		receipt := fmt.Sprintf(`{"managed":{"installedBy":"breeze-agent","version":%q,"binarySha256":"%x"}}`, v, sha256.Sum256(content))
		if err := os.WriteFile(filepath.Join(dir, "assist-ownership.json"), []byte(receipt), 0600); err != nil {
			t.Fatal(err)
		}
		want := runtime.GOOS != "windows" && os.Geteuid() == 0 && v != "1.9.9"
		if got := h.hasPrincipalCapableAssistAt("2.0.0"); got != want {
			t.Errorf("claim for receipt %q = %t, want %t", v, got, want)
		}
		if h.hasPrincipalCapableAssist() {
			t.Fatal("production threshold enabled claim")
		}
	}
}

func TestPrincipalTokensNewConnectionJoinsHeldIssuance(t *testing.T) {
	h := newPrincipalHarness(t)
	a := h.addSession(t, "a", 1, "alice")
	h.m.setMintAllowed(true)
	h.m.reconcile()
	original, _ := awaitPrincipalFrame(t, a.client)
	b := h.addSession(t, "b", 1, "alice")
	h.advance(time.Minute)
	joined, ok := awaitPrincipalFrame(t, b.client)
	if !ok || original.Token == "" || joined.Token != original.Token || joined.ExpiresAt != original.ExpiresAt || h.api.mintCount() != 1 {
		t.Fatal("later connection missed the owner's live issuance")
	}
}
