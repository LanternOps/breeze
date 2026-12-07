package heartbeat

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/logging"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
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

func expectCredential(t *testing.T, s helperTokenSession) {
	t.Helper()
	frame, ok := awaitPrincipalFrame(t, s.client)
	if !ok || frame.Token == "" {
		t.Fatal("expected a principal credential first")
	}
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
	s := h.addSession(t, "s", 1, "owner")
	for i, revision := range []string{"z", "z", "a", "z"} {
		h.beat(t, revisionFixture{"owner", revision})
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
	a := h.addSession(t, "a", 1, "alice")
	b := h.addSession(t, "b", 2, "bob")
	older := h.addSession(t, "old", 0, "alice")
	h.beat(t, revisionFixture{"alice", "one"})
	expectCredential(t, a)
	expectCredential(t, b)
	expectRevisions(t, a, "one")
	expectRevisions(t, b)
	expectRevisions(t, older)
	h.beat(t, revisionFixture{"bob", "two"})
	expectRevisions(t, b, "two")
	expectRevisions(t, a)
}

func TestAssistRevisions_NothingForOwnersWithoutASession(t *testing.T) {
	h := newRevisionHarness(t)
	a := h.addSession(t, "reused", 1, "alice")
	h.beat(t, revisionFixture{"bob", "offline"})
	expectCredential(t, a)
	expectRevisions(t, a)
	if err := a.session.Close(); err != nil {
		t.Fatal(err)
	}
	h.m.sessionClosed(a.session)
	b := h.addSession(t, "reused", 1, "bob")
	h.m.reconcile()
	expectCredential(t, b)
	expectRevisions(t, b)
	h.beat(t, revisionFixture{"bob", "online"})
	expectRevisions(t, b, "online")

	if err := b.session.Close(); err != nil {
		t.Fatal(err)
	}
	h.m.sessionClosed(b.session)
	h.beat(t, revisionFixture{"bob", "while-away"})
	b = h.addSession(t, "reused", 1, "bob")
	h.advance(principalMintRetryMin)
	expectCredential(t, b)
	expectRevisions(t, b)
	h.beat(t, revisionFixture{"bob", "online"})
	expectRevisions(t, b, "online")
}

func TestAssistRevisions_NewSessionGetsCurrentRevisionOnce(t *testing.T) {
	h := newRevisionHarness(t)
	first := h.addSession(t, "a", 1, "owner")
	h.beat(t, revisionFixture{"owner", "current"})
	expectCredential(t, first)
	expectRevisions(t, first, "current")
	second := h.addSession(t, "b", 1, "owner")
	h.m.reconcile()
	expectCredential(t, second)
	expectRevisions(t, second, "current")
	h.beat(t, revisionFixture{"owner", "current"})
	expectRevisions(t, first)
	expectRevisions(t, second)
}

func TestAssistRevisions_OmittedBlockPreservesLastDelivery(t *testing.T) {
	h := newRevisionHarness(t)
	s := h.addSession(t, "s", 1, "owner")
	h.beat(t, revisionFixture{"owner", "first"})
	expectCredential(t, s)
	expectRevisions(t, s, "first")
	h.beat(t)
	h.beat(t, revisionFixture{"owner", "first"})
	expectRevisions(t, s)
	h.beat(t, revisionFixture{"owner", "second"})
	expectRevisions(t, s, "second")
}

func TestAssistRevisions_NewSessionUsesCurrentOwnerSet(t *testing.T) {
	h := newRevisionHarness(t)
	s := h.addSession(t, "a", 1, "owner")
	h.beat(t, revisionFixture{"owner", "previous"})
	expectCredential(t, s)
	expectRevisions(t, s, "previous")
	h.beat(t, revisionFixture{"other", "current"})
	second := h.addSession(t, "b", 1, "owner")
	h.m.reconcile()
	expectCredential(t, second)
	expectRevisions(t, second)
}

func TestAssistRevisions_BoundsAndRedactedWarning(t *testing.T) {
	var logs syncBuf
	logging.Init("text", "info", &logs)
	t.Cleanup(func() { logging.Init("text", "info", nil) })
	h := newRevisionHarness(t)
	owner := strings.Repeat("O", 128)
	valid := strings.Repeat("R", 128)
	s := h.addSession(t, "s", 1, owner)
	entries := []revisionFixture{}
	for len(entries) < 63 {
		entries = append(entries, revisionFixture{"other", "ok"})
	}
	entries = append(entries, revisionFixture{owner, valid}, revisionFixture{owner, "past-bound"})
	h.beat(t, entries...)
	expectCredential(t, s)
	expectRevisions(t, s, valid)
	h.beat(t, revisionFixture{owner, valid + "x"}, revisionFixture{owner + "x", "sensitive"},
		revisionFixture{owner, "sensitive\n"}, revisionFixture{"sensitive\x7f", "text"},
		revisionFixture{owner, ""}, revisionFixture{"", "text"})
	expectRevisions(t, s)
	output := logs.String()
	if strings.Count(output, "level=WARN") != 2 || strings.Contains(output, "sensitive") || strings.Contains(output, owner) || strings.Contains(output, valid) {
		t.Fatal("expected one value-free warning per clipped or invalid block")
	}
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
	stable := h.addSession(t, "stable", 1, "alice")
	h.beat(t, revisionFixture{"alice", "start"})
	expectCredential(t, stable)
	expectRevisions(t, stable, "start")
	// Keep an issuance live so every short-lived peer exercises delivery.
	bob := h.addSession(t, "anchor", 1, "bob")
	h.m.reconcile()
	expectCredential(t, bob)
	var revisions []string
	var responses []HeartbeatResponse
	for i := range 20 {
		revision := fmt.Sprintf("r%d", i)
		revisions = append(revisions, revision)
		responses = append(responses, revisionResponse(t, revisionFixture{"alice", revision}))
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
		peer := h.addSession(t, "reused", 1, "bob")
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
