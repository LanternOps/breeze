package heartbeat

import (
	"encoding/json"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
)

const (
	revisionTestOwner      = "win:S-1-5-1001"
	revisionTestOtherOwner = "win:S-1-5-1002"
)

type revisionFixture struct {
	Owner    string `json:"ownerKey"`
	Revision string `json:"revision"`
}

type revisionHarness struct {
	*principalHarness
	hb *Heartbeat
}

func newRevisionHarness(t *testing.T) *revisionHarness {
	t.Helper()
	p := newPrincipalHarness(t)
	hb := principalTestHeartbeat("https://example.invalid")
	hb.principalTokens = p.m
	return &revisionHarness{p, hb}
}

func revisionResponse(t *testing.T, entries ...revisionFixture) HeartbeatResponse {
	t.Helper()
	body := struct {
		Identity  AssistIdentityDirective `json:"assistIdentity"`
		Revisions []revisionFixture       `json:"assistRevisions,omitempty"`
	}{AssistIdentityDirective{Mint: true}, entries}
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	var response HeartbeatResponse
	if err := json.Unmarshal(raw, &response); err != nil {
		t.Fatal(err)
	}
	return response
}

// A synchronous reconciliation drives the same worker pass as a heartbeat wake.
func (h *revisionHarness) beat(t *testing.T, entries ...revisionFixture) {
	t.Helper()
	response := revisionResponse(t, entries...)
	h.hb.processHeartbeatResponse(&response)
	h.m.reconcile()
}

func expectCredential(t *testing.T, s helperTokenSession) string {
	t.Helper()
	frame, ok := awaitPrincipalFrame(t, s.client)
	if !ok || frame.Token == "" {
		t.Fatal("expected a principal credential first")
	}
	return frame.Token
}

// A trailing ping marks the end of the frames produced by this worker pass.
func expectRevisions(t *testing.T, s helperTokenSession, revisions ...string) {
	t.Helper()
	if err := s.session.SendNotify("", ipc.TypePing, nil); err != nil {
		t.Fatal(err)
	}
	if err := s.client.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	for _, want := range revisions {
		env, err := s.client.Recv()
		if err != nil {
			t.Fatal(err)
		}
		if env.Type != "assist_requests_changed" {
			t.Fatalf("expected revision frame, got %s", env.Type)
		}
		var payload map[string]string
		if err := json.Unmarshal(env.Payload, &payload); err != nil {
			t.Fatal(err)
		}
		if len(payload) != 1 || payload["revision"] != want {
			t.Fatal("expected only the matching revision in the payload")
		}
	}
	env, err := s.client.Recv()
	if err != nil {
		t.Fatal(err)
	}
	if env.Type != ipc.TypePing {
		t.Fatalf("unexpected extra %s frame", env.Type)
	}
}

func TestAssistRevisions_ForwardsOnlyOnChange(t *testing.T) {
	h := newRevisionHarness(t)
	s := h.addSession(t, "s", 1, revisionTestOwner)
	for i, revision := range []string{"ff", "ff", "a", "ff"} {
		h.beat(t, revisionFixture{revisionTestOwner, revision})
		if i == 0 {
			expectCredential(t, s)
		}
		if i == 1 {
			expectRevisions(t, s)
		} else {
			expectRevisions(t, s, revision)
		}
	}
}

func TestAssistRevisions_TargetsOnlyTheOwningSession(t *testing.T) {
	h := newRevisionHarness(t)
	a := h.addSession(t, "a", 1, revisionTestOwner)
	b := h.addSession(t, "b", 2, revisionTestOtherOwner)
	older := h.addSession(t, "old", 0, revisionTestOwner)
	h.beat(t, revisionFixture{revisionTestOwner, "a1"})
	expectCredential(t, a)
	expectCredential(t, b)
	expectRevisions(t, a, "a1")
	expectRevisions(t, b)
	expectRevisions(t, older)
	h.beat(t, revisionFixture{revisionTestOtherOwner, "b2"})
	expectRevisions(t, b, "b2")
	expectRevisions(t, a)
}

func TestAssistRevisions_FirstOwningSessionReceivesStoredRevision(t *testing.T) {
	h := newRevisionHarness(t)
	a := h.addSession(t, "reused", 1, revisionTestOwner)
	h.beat(t, revisionFixture{revisionTestOtherOwner, "0ff"})
	expectCredential(t, a)
	expectRevisions(t, a)
	if err := a.session.Close(); err != nil {
		t.Fatal(err)
	}
	h.m.sessionClosed(a.session)
	b := h.addSession(t, "reused", 1, revisionTestOtherOwner)
	h.m.reconcile()
	expectCredential(t, b)
	expectRevisions(t, b, "0ff")
	h.beat(t, revisionFixture{revisionTestOtherOwner, "0a"})
	expectRevisions(t, b, "0a")

	if err := b.session.Close(); err != nil {
		t.Fatal(err)
	}
	h.m.sessionClosed(b.session)
	h.beat(t, revisionFixture{revisionTestOtherOwner, "abed"})
	b = h.addSession(t, "reused", 1, revisionTestOtherOwner)
	h.advance(principalMintRetryMin)
	expectCredential(t, b)
	expectRevisions(t, b, "abed")
	h.beat(t, revisionFixture{revisionTestOtherOwner, "0a"})
	expectRevisions(t, b, "0a")
}

func TestAssistRevisions_NewSessionGetsCurrentRevisionOnce(t *testing.T) {
	h := newRevisionHarness(t)
	first := h.addSession(t, "a", 1, revisionTestOwner)
	h.beat(t, revisionFixture{revisionTestOwner, "cc"})
	expectCredential(t, first)
	expectRevisions(t, first, "cc")
	second := h.addSession(t, "b", 1, revisionTestOwner)
	h.m.reconcile()
	expectCredential(t, second)
	expectRevisions(t, second, "cc")
	h.beat(t, revisionFixture{revisionTestOwner, "cc"})
	expectRevisions(t, first)
	expectRevisions(t, second)
}

func TestAssistRevisions_OmittedBlockPreservesLastDelivery(t *testing.T) {
	h := newRevisionHarness(t)
	s := h.addSession(t, "s", 1, revisionTestOwner)
	h.beat(t, revisionFixture{revisionTestOwner, "a1"})
	expectCredential(t, s)
	expectRevisions(t, s, "a1")
	h.beat(t)
	h.beat(t, revisionFixture{revisionTestOwner, "a1"})
	expectRevisions(t, s)
	h.beat(t, revisionFixture{revisionTestOwner, "b2"})
	expectRevisions(t, s, "b2")
}

func TestAssistRevisions_PresentBlockPreservesOtherOwners(t *testing.T) {
	h := newRevisionHarness(t)
	s := h.addSession(t, "a", 1, revisionTestOwner)
	h.beat(t, revisionFixture{revisionTestOwner, "ab"})
	expectCredential(t, s)
	expectRevisions(t, s, "ab")
	h.beat(t, revisionFixture{revisionTestOtherOwner, "cc"})
	second := h.addSession(t, "b", 1, revisionTestOwner)
	h.m.reconcile()
	expectCredential(t, second)
	expectRevisions(t, second, "ab")
	expectRevisions(t, s)
	h.beat(t, revisionFixture{revisionTestOwner, "ab"})
	expectRevisions(t, s)
	expectRevisions(t, second)
	h.beat(t, revisionFixture{revisionTestOwner, "ac"})
	expectRevisions(t, s, "ac")
	expectRevisions(t, second, "ac")
}

func TestAssistRevisions_ConcurrentSessionLifecycle(t *testing.T) {
	h := newRevisionHarness(t)
	var mu sync.Mutex
	h.m.sessions = func() []*sessionbroker.Session {
		mu.Lock()
		defer mu.Unlock()
		return append([]*sessionbroker.Session(nil), h.sessions...)
	}
	h.m.owner = func(s *sessionbroker.Session) (principalOwner, bool) {
		mu.Lock()
		defer mu.Unlock()
		o, ok := h.owners[s]
		return o, ok
	}
	stable := h.addSession(t, "stable", 1, revisionTestOwner)
	h.beat(t, revisionFixture{revisionTestOwner, "cafe"})
	expectCredential(t, stable)
	expectRevisions(t, stable, "cafe")
	// Keep an issuance live so every short-lived peer exercises delivery.
	bob := h.addSession(t, "anchor", 1, revisionTestOtherOwner)
	h.m.reconcile()
	expectCredential(t, bob)
	var revisions []string
	var responses []HeartbeatResponse
	for i := range 20 {
		revision := fmt.Sprintf("%x", i)
		revisions = append(revisions, revision)
		responses = append(responses, revisionResponse(t, revisionFixture{revisionTestOwner, revision}))
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		for i := range responses {
			h.hb.processHeartbeatResponse(&responses[i])
			h.m.reconcile()
		}
	}()
	defer func() { <-done }()
	for range 20 {
		mu.Lock()
		peer := h.addSession(t, "reused", 1, revisionTestOtherOwner)
		mu.Unlock()
		h.m.sessionAuthenticated(peer.session)
		h.m.reconcile()
		expectCredential(t, peer)
		expectRevisions(t, peer)
		_ = peer.session.Close()
		h.m.sessionClosed(peer.session)
	}
	<-done
	expectRevisions(t, stable, revisions...)
	expectRevisions(t, bob)
}
