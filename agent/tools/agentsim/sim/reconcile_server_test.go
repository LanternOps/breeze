package sim

import (
	"context"
	"net/http"
	"net/http/cookiejar"
	"slices"
	"sync"
	"testing"
	"time"

	agentws "github.com/breeze-rmm/agent/internal/websocket"
)

// believes is the server's side of never_accepted: the four rules of the
// reconcile spec, §4.3, for one command's recorded deliveries. A reference
// written from the spec, for tests only.
func believes(deliveries []caseDelivery, hello agentws.ReconcileHello) bool {
	if len(deliveries) == 0 { // rule 1: the record exists
		return false
	}
	for _, d := range deliveries {
		switch {
		case d.Session == nil: // rule 1: and none is unknown
			return false
		case !slices.Contains(hello.Lineage, *d.Session): // rule 2
			return false
		case *d.Session != hello.SessionID && !d.ConnectionEnded: // rule 3
			return false
		case time.Duration(d.SecondsAgo)*time.Second < agentws.ReconcileInFlightWindow: // rule 4
			return false
		}
	}
	return true
}

// reconciler is the server half of the exchange, on the fake API: delivery
// records, requests, fencing, belief and one re-send per command. A delivery
// older than window counts as a minute old.
type reconciler struct {
	f *fakeAPI
	// Ways to be a broken server.
	silent    bool // never asks
	credulous bool // believes every never_accepted
	hasty     bool // asks about a delivery that may still be in flight
	// failFast ends a command proven never accepted instead of sending it again.
	failFast bool
	window   time.Duration

	mu         sync.Mutex
	deliveries map[string][]delivery
	resent     map[string]bool
}

type delivery struct {
	sock *fakeSocket
	at   time.Time
}

const testWindow = 80 * ms

func newReconciler(f *fakeAPI) *reconciler {
	r := &reconciler{f: f, window: testWindow, deliveries: map[string][]delivery{}, resent: map[string]bool{}}
	f.reconcile = r
	f.setCapabilities(agentws.CommandReconcileCapability)
	return r
}

func (r *reconciler) deliver(id string, sock *fakeSocket) {
	r.mu.Lock()
	r.deliveries[id] = append(r.deliveries[id], delivery{sock, time.Now()})
	r.mu.Unlock()
}

// askWhileOpen asks about the agent's unanswered commands until the socket ends.
func (r *reconciler) askWhileOpen(sock *fakeSocket, hello agentws.ReconcileHello) {
	for ; !r.silent; time.Sleep(testWindow) {
		req := agentws.ReconcileRequest{Type: agentws.ReconcileRequestType, RequestID: newID()}
		r.mu.Lock()
		r.f.mu.Lock()
		closed := sock.closed
		for id, sent := range r.deliveries {
			settled := r.hasty || time.Since(sent[len(sent)-1].at) >= r.window // §5.5
			if sent[0].sock.agentID == sock.agentID && settled && r.f.results[id] == "" && !r.resent[id] && !r.f.notReceived[id] {
				req.Commands = append(req.Commands, agentws.ReconcileRequestItem{ID: id, Type: "refresh_inventory"})
			}
		}
		sock.asked[req.RequestID] = hello.StoreID
		r.f.mu.Unlock()
		r.mu.Unlock()
		if closed || (len(req.Commands) > 0 && sock.write(req) != nil) {
			return
		}
	}
}

func (r *reconciler) answered(sock *fakeSocket, a agentws.ReconcileAnswer) {
	hello := *r.f.lastHello(sock.agentID)
	r.f.mu.Lock()
	store, outstanding := sock.asked[a.RequestID]
	delete(sock.asked, a.RequestID)
	fenced := !outstanding || store != a.StoreID || sock.closed || r.f.sockets[sock.agentID] != sock
	r.f.mu.Unlock()
	if fenced {
		return
	}
	for _, item := range a.Answers {
		believed := r.credulous || believes(r.record(item.ID), hello)
		if item.State != agentws.ReconcileNeverAccepted || !believed {
			continue
		}
		r.mu.Lock()
		again := r.resent[item.ID]
		r.resent[item.ID] = true
		r.mu.Unlock()
		switch {
		case again:
		case r.failFast:
			r.f.mu.Lock()
			r.f.notReceived[item.ID] = true
			r.f.mu.Unlock()
		default:
			r.deliver(item.ID, sock)
			_ = sock.write(agentws.Command{ID: item.ID, Type: "refresh_inventory", RedeliveryOf: a.RequestID})
		}
	}
}

func (r *reconciler) record(id string) []caseDelivery {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.f.mu.Lock()
	defer r.f.mu.Unlock()
	var out []caseDelivery
	for _, d := range r.deliveries[id] {
		c := caseDelivery{Session: &d.sock.session, ConnectionEnded: d.sock.closed}
		if time.Since(d.at) >= r.window {
			c.SecondsAgo = 60
		}
		out = append(out, c)
	}
	return out
}

// joinRows reads the ledger's rows from the fake API as a run does.
func joinRows(t *testing.T, f *fakeAPI, rec *Recorder) {
	t.Helper()
	jar, _ := cookiejar.New(nil)
	c := &Commander{ServerURL: f.srv.URL, Client: &http.Client{Jar: jar}, Rec: rec, Cfg: CommanderConfig{Email: "a", Password: "b"}}
	if err := c.joinRows(context.Background(), rec.Ledger(), 0); err != nil {
		t.Fatal(err)
	}
}
