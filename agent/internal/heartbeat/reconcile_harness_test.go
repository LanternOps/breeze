package heartbeat

import (
	"bytes"
	"encoding/json"
	"testing"

	"github.com/google/uuid"

	"github.com/breeze-rmm/agent/internal/websocket"
)

// The server's side of a reconcile exchange, over a real websocket.

// startReconciling is an agent on root that has said hello to a server that
// offers reconcile and acknowledges no result. The replay of the connect is over:
// a result that the test stores from now on is not sent by it.
func startReconciling(t *testing.T, root string) (*intakeAgentProcess, *fakeAPI) {
	t.Helper()
	api := newFakeAPI(t, false, restStatus(403, `{}`))
	api.capabilities = []string{websocket.CommandReconcileCapability}
	p := startIntakeProcess(t, api.URL, root, nil)
	connectWS(t, p.Heartbeat, api.URL)
	api.awaitHello(t, 0)
	awaitCond(t, "the replay of the connect", func() bool { // it starts after the hello
		p.replayMu.Lock()
		defer p.replayMu.Unlock()
		return p.replayCancel != nil
	})
	<-p.replays.Flushed()
	return p, api
}

// framesOf returns what connection n (from 0) sent of this type.
func (f *fakeAPI) framesOf(t *testing.T, n int, typ string) (frames [][]byte) {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	if n >= len(f.conns) {
		return nil
	}
	for _, raw := range f.others[f.conns[n]] {
		var head struct {
			Type string `json:"type"`
		}
		if err := json.Unmarshal(raw, &head); err != nil {
			t.Fatal(err)
		}
		if head.Type == typ {
			frames = append(frames, raw)
		}
	}
	return frames
}

func decodeStrictly(t *testing.T, raw []byte, into any) {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(into); err != nil {
		t.Fatalf("%s: %v", raw, err)
	}
}

func (f *fakeAPI) awaitHello(t *testing.T, conn int) (hello websocket.ReconcileHello) {
	t.Helper()
	awaitCond(t, "the hello", func() bool { return len(f.framesOf(t, conn, websocket.ReconcileHelloType)) > 0 })
	decodeStrictly(t, f.framesOf(t, conn, websocket.ReconcileHelloType)[0], &hello)
	return hello
}

func newRequest(typ string, ids ...string) websocket.ReconcileRequest {
	req := websocket.ReconcileRequest{Type: websocket.ReconcileRequestType, RequestID: uuid.NewString()}
	for _, id := range ids {
		req.Commands = append(req.Commands, websocket.ReconcileRequestItem{ID: id, Type: typ})
	}
	return req
}

// answersTo returns what a connection answered to a request.
func (f *fakeAPI) answersTo(t *testing.T, conn int, requestID string) (answers []websocket.ReconcileAnswer) {
	t.Helper()
	for _, raw := range f.framesOf(t, conn, websocket.ReconcileAnswerType) {
		var answer websocket.ReconcileAnswer
		decodeStrictly(t, raw, &answer)
		if answer.RequestID == requestID {
			answers = append(answers, answer)
		}
	}
	return answers
}

func (f *fakeAPI) awaitAnswer(t *testing.T, conn int, requestID string) websocket.ReconcileAnswer {
	t.Helper()
	awaitCond(t, "the answer", func() bool { return len(f.answersTo(t, conn, requestID)) > 0 })
	return f.answersTo(t, conn, requestID)[0]
}

// ask sends a request on the newest connection and returns the states answered,
// in the order asked.
func (f *fakeAPI) ask(t *testing.T, req websocket.ReconcileRequest) []websocket.ReconcileState {
	t.Helper()
	conn := f.connections() - 1
	f.writeFrame(t, req)
	return statesOf(f.awaitAnswer(t, conn, req.RequestID))
}

func statesOf(answer websocket.ReconcileAnswer) (states []websocket.ReconcileState) {
	for _, item := range answer.Answers {
		states = append(states, item.State)
	}
	return states
}

func (f *fakeAPI) writeFrame(t *testing.T, frame any) {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	if err := f.conns[len(f.conns)-1].WriteJSON(frame); err != nil {
		t.Fatal(err)
	}
}

// resend is the server's re-send of a command it was told was never accepted.
func resend(id, typ, requestID string) websocket.Command {
	return websocket.Command{ID: id, Type: typ, RedeliveryOf: requestID}
}

// deliver hands p a command as the websocket client does, from a server that
// offers reconcile to an agent that named its session.
func (p *intakeAgentProcess) deliver(cmd websocket.Command) websocket.CommandResult {
	cmd.AgentSession, cmd.Reconcile = p.store.Identity().SessionID, websocket.KnownReconcileOffer(true)
	res := p.HandleCommand(cmd)
	p.onWSResultHandedOff(res)
	return res
}

func (p *intakeAgentProcess) wantDisowned(t *testing.T, id string, want bool) {
	t.Helper()
	if e, ok := p.store.Lookup(id); (ok && e.DisownedFor != "") != want {
		t.Fatalf("the store has %+v (%v) for %s; given up: want %v", e, ok, id, want)
	}
}
