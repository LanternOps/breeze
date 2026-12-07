package heartbeat

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
	"github.com/breeze-rmm/agent/internal/workerpool"
)

func TestAssistRevisions_HeartbeatDispatchesCommandsWhileDeliveryIsBusy(t *testing.T) {
	submitted := make(chan string, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		submitted <- r.URL.Path
		_, _ = w.Write([]byte(`{"success":true}`))
	}))
	defer srv.Close()
	h := newRevisionHarness(t)
	h.hb = newResultSubmitHeartbeat(srv.URL)
	h.hb.principalTokens = h.m
	h.hb.pool = workerpool.New(1, 1)
	h.hb.verificationPool = workerpool.New(1, 1)
	h.hb.seenCommands = make(map[string]time.Time)
	h.hb.accepting.Store(true)
	shutdownPoolsOnCleanup(t, h.hb.pool, h.hb.verificationPool)
	s := h.addSession(t, "binding", 1, revisionTestOwner)
	c := &principalConnection{session: s.session}
	h.m.connections[s.session] = c
	var enumerations, lookups int
	h.m.sessions = func() []*sessionbroker.Session { enumerations++; return h.sessions }
	h.m.owner = func(s *sessionbroker.Session) (principalOwner, bool) {
		lookups++
		owner, ok := h.owners[s]
		return owner, ok
	}
	// The worker has claimed this connection and is still binding its lease.
	c.delivery.Lock()
	response := revisionResponse(t, revisionFixture{revisionTestOwner, "aa"})
	response.Commands = []Command{{ID: "alongside-revisions", Type: tools.CmdBackupVerify}}
	done := make(chan struct{})
	go func() { defer close(done); h.hb.processHeartbeatResponse(&response) }()
	defer func() { c.delivery.Unlock(); <-done }()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("heartbeat must return while session delivery is busy")
	}
	if enumerations != 0 || lookups != 0 {
		t.Fatalf("heartbeat performed %d session enumerations and %d owner lookups", enumerations, lookups)
	}
	select {
	case path := <-submitted:
		if !strings.HasSuffix(path, "/commands/alongside-revisions/result") {
			t.Fatalf("unexpected result path %s", path)
		}
	case <-time.After(time.Second):
		t.Fatal("expected the command result while session delivery is busy")
	}
}

func TestAssistRevisions_RequiresCurrentAttestation(t *testing.T) {
	for _, change := range []string{"different account", "lookup unavailable"} {
		t.Run(change, func(t *testing.T) {
			h := newRevisionHarness(t)
			s := h.addSession(t, "live", 1, revisionTestOwner)
			h.beat(t, revisionFixture{revisionTestOwner, "aa"})
			expectCredential(t, s)
			expectRevisions(t, s, "aa")
			c := h.m.connections[s.session]
			if change == "different account" {
				h.owners[s.session] = principalOwner{key: "win:S-1-5-2002"}
			} else {
				delete(h.owners, s.session)
			}
			h.beat(t, revisionFixture{revisionTestOwner, "bb"})
			expectCredentialClear(t, s)
			if c.lease != nil || c.lastRevision != "aa" {
				t.Fatal("expected detachment with only the original revision delivered")
			}
			if change == "different account" {
				if !s.session.IsClosed() {
					t.Fatal("expected the account change to close the connection")
				}
				if env, err := s.client.Recv(); err == nil {
					t.Fatalf("unexpected %s frame after credential clear", env.Type)
				}
			} else {
				expectRevisions(t, s)
			}
		})
	}
}

func expectCredentialClear(t *testing.T, s helperTokenSession) {
	t.Helper()
	frame, ok := awaitPrincipalFrame(t, s.client)
	if !ok || frame.Token != "" {
		t.Fatal("expected a credential clear")
	}
}

func TestAssistRevisions_RefreshDeliversCredentialBeforePendingRevision(t *testing.T) {
	h := newRevisionHarness(t)
	s := h.addSession(t, "live", 1, revisionTestOwner)
	h.beat(t, revisionFixture{revisionTestOwner, "aa"})
	initial := expectCredential(t, s)
	expectRevisions(t, s, "aa")
	h.clock = h.clock.Add(principalTokenTTL * 8 / 10)
	entered, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	unblock := sync.OnceFunc(func() { close(release) })
	h.api.afterMint = func() { close(entered); <-release }
	go func() {
		defer close(done)
		h.m.reconcile()
	}()
	defer func() { unblock(); <-done }()
	select {
	case <-entered:
	case <-done:
		t.Fatal("expected a pending refresh")
	}
	h.beat(t, revisionFixture{revisionTestOwner, "bb"})
	expectRevisions(t, s)
	unblock()
	<-done
	if expectCredential(t, s) == initial {
		t.Fatal("expected the refreshed issuance before the pending revision")
	}
	expectRevisions(t, s, "bb")
	h.m.reconcile()
	expectRevisions(t, s)
}

func TestAssistRevisions_MintDisableClearsStoredHints(t *testing.T) {
	h := newRevisionHarness(t)
	s := h.addSession(t, "live", 1, revisionTestOwner)
	other := "win:S-1-5-2002"
	h.beat(t, revisionFixture{revisionTestOwner, "aa"}, revisionFixture{other, "cc"})
	expectCredential(t, s)
	expectRevisions(t, s, "aa")
	response := revisionResponse(t, revisionFixture{revisionTestOwner, "bb"}, revisionFixture{other, "dd"})
	response.AssistIdentity.Mint = false
	h.hb.processHeartbeatResponse(&response)
	if len(h.m.latestRevisions) != 0 {
		t.Fatal("mint disable must clear the revision cache")
	}
	h.m.reconcile()
	expectCredentialClear(t, s)
	expectRevisions(t, s)
	_ = s.session.Close()
	h.m.sessionClosed(s.session)
	a := h.addSession(t, "new", 1, revisionTestOwner)
	b := h.addSession(t, "other", 1, other)
	h.m.setMintAllowed(true)
	h.advance(principalMintRetryMin)
	expectCredential(t, a)
	expectCredential(t, b)
	expectRevisions(t, a)
	expectRevisions(t, b)
}

func TestAssistRevisions_DeliveryRequiresUnexpiredCredential(t *testing.T) {
	h := newRevisionHarness(t)
	s := h.addSession(t, "live", 1, revisionTestOwner)
	h.beat(t)
	expectCredential(t, s)
	h.clock = h.clock.Add(principalTokenTTL)
	h.api.failMint = errors.New("unavailable")
	h.beat(t, revisionFixture{revisionTestOwner, "bb"})
	expectCredentialClear(t, s)
	expectRevisions(t, s)
	h.api.failMint = nil
	h.advance(principalMintRetryMin)
	expectCredential(t, s)
	expectRevisions(t, s, "bb")
}

func TestAssistRevisions_FailedWriteClosesConnectionBeforeRecordingDelivery(t *testing.T) {
	h := newRevisionHarness(t)
	server, client := createTestSocketPair(t)
	wire := ipc.NewConn(server)
	s := helperTokenSession{sessionbroker.NewSession(wire, 1, "live", "", "", "live", []string{ipc.ScopeAssist}), ipc.NewConn(client)}
	t.Cleanup(func() { _ = s.client.Close(); _ = s.session.Close() })
	s.session.PrincipalTokenProtocolVersion = 1
	h.sessions = append(h.sessions, s.session)
	h.owners[s.session] = principalOwner{key: revisionTestOwner}
	h.beat(t)
	expectCredential(t, s)
	c := h.m.connections[s.session]
	if err := wire.Close(); err != nil {
		t.Fatal(err)
	}
	h.beat(t, revisionFixture{revisionTestOwner, "ff"})
	if !s.session.IsClosed() || h.m.connections[s.session] != nil || c.lastRevision != "" {
		t.Fatal("expected the failed write to close and release the connection with no recorded delivery")
	}
}

func TestAssistRevisions_SameOwnerLeaseRecreatedDuringUpdates(t *testing.T) {
	h := newRevisionHarness(t)
	h.m.setMintAllowed(true)
	// Only the heartbeat writer runs concurrently with the worker lifecycle.
	// All peer fixtures and their attestations are established before it starts.
	peers := make([]helperTokenSession, 16)
	for i := range peers {
		peers[i] = h.addSession(t, "reused", 1, revisionTestOwner)
	}
	var active *sessionbroker.Session
	h.m.sessions = func() []*sessionbroker.Session { return []*sessionbroker.Session{active} }
	updates := make(chan json.RawMessage)
	received := make(chan struct{})
	go func() {
		defer close(received)
		for raw := range updates {
			h.m.applyAssistRevisions(raw)
		}
	}()
	defer func() { close(updates); <-received }()
	for i, peer := range peers {
		active = peer.session
		if i > 0 {
			updates <- revisionResponse(t, revisionFixture{revisionTestOwner, fmt.Sprintf("%02x", i-1)}).AssistRevisions
		}
		h.advance(principalRateWindow)
		expectCredential(t, peer)
		if i > 0 {
			expectRevisions(t, peer, fmt.Sprintf("%02x", i-1))
		}
		block := revisionResponse(t, revisionFixture{revisionTestOwner, fmt.Sprintf("%02x", i)})
		updates <- block.AssistRevisions
		_ = peer.session.Close()
		h.m.sessionClosed(peer.session)
		// Receiving the next send orders the preceding upsert before the next bind.
		updates <- nil
		if len(h.m.leases) != 0 {
			t.Fatal("expected the last connection to release its lease")
		}
	}
}

func TestAssistRevisions_DeliveryRequiresCurrentIssuanceOnConnection(t *testing.T) {
	h := newRevisionHarness(t)
	s := h.addSession(t, "live", 1, revisionTestOwner)
	h.beat(t)
	expectCredential(t, s)

	// A completed refresh has published its issuance to the lease. This
	// connection still holds the previous credential.
	c := h.m.connections[s.session]
	c.delivery.Lock()
	h.m.mu.Lock()
	l := c.lease
	l.token.Replace("refreshed-token")
	l.issuance = "refreshed-issuance"
	l.revision = "bb"
	h.m.mu.Unlock()
	h.m.forwardAssistRevision(c)
	c.delivery.Unlock()
	expectRevisions(t, s)

	h.m.syncConnection(c)
	if expectCredential(t, s) != "refreshed-token" {
		t.Fatal("expected the current lease credential")
	}
	expectRevisions(t, s, "bb")
	h.m.reconcile()
	expectRevisions(t, s)
}

func TestAssistRevisions_EachSessionReceivesItsOwnersRevisionsDuringChurn(t *testing.T) {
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
	h.m.setMintAllowed(true)
	type peer struct {
		helperTokenSession
		prefix string
	}
	var peers []peer
	owners := []string{revisionTestOwner, revisionTestOtherOwner}
	prefixes := []string{"a", "b"}
	for round := range 10 {
		var beats [20]HeartbeatResponse
		for i := range beats {
			n := round*len(beats) + i
			beats[i] = revisionResponse(t, revisionFixture{owners[0], fmt.Sprintf("a%03x", n)}, revisionFixture{owners[1], fmt.Sprintf("b%03x", n)})
		}
		done := make(chan struct{})
		go func() {
			defer close(done)
			for i := range beats {
				h.hb.processHeartbeatResponse(&beats[i])
				h.m.reconcile()
			}
		}()

		mu.Lock()
		s := h.addSession(t, "reused", 1, owners[round%2])
		mu.Unlock()
		peers = append(peers, peer{s, prefixes[round%2]})
		h.m.reconcile()
		if round >= 2 {
			mu.Lock()
			h.owners[peers[round-2].session] = principalOwner{key: owners[(round+1)%2]}
			mu.Unlock()
		}
		if round >= 4 {
			old := peers[round-4].session
			_ = old.Close()
			h.m.sessionClosed(old)
		}
		<-done
	}
	h.m.reconcile()
	for _, p := range peers {
		_ = p.session.Close()
		if err := p.client.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
			t.Fatal(err)
		}
		frames := 0
		for {
			env, err := p.client.Recv()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				t.Fatal(err)
			}
			if env.Type != ipc.TypeAssistRequestsChanged {
				continue
			}
			var hint ipc.AssistRequestsChanged
			if err := json.Unmarshal(env.Payload, &hint); err != nil {
				t.Fatal(err)
			}
			if !strings.HasPrefix(hint.Revision, p.prefix) {
				t.Fatal("expected each revision to belong to the session's original owner")
			}
			frames++
		}
		if frames == 0 {
			t.Fatal("expected a revision for each owning session")
		}
	}
}
